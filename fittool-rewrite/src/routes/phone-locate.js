import crypto from "crypto";
import express from "express";
import https from "https";
import os from "os";
import path from "path";
import { PUBLIC_DIR } from "../config.js";
import { generateSelfSignedCert } from "../utils/cert.js";
import { gcj02ToWgs84 } from "../utils/geo.js";
import { renderQrSvg } from "../utils/qrcode.js";

const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const VIRTUAL_NIC_RE =
  /vethernet|wsl|hyper-v|vmware|vbox|virtualbox|virtual|tap|tun|tailscale|zerotier|clash|mihomo|sing-box|docker|loopback|npcap/i;
const WIFI_NIC_RE = /wlan|wi-?fi|wireless|无线/i;
const ETH_NIC_RE = /ethernet|以太网|^eth\d|^en\d/i;

function scoreInterface(name, ip) {
  if (/^169\.254\./.test(ip)) return -100;
  let score = 0;
  if (VIRTUAL_NIC_RE.test(name) || /^198\.18\./.test(ip)) {
    score -= 60;
  } else {
    if (WIFI_NIC_RE.test(name)) score += 45;
    else if (ETH_NIC_RE.test(name)) score += 35;
    else score += 10;
  }
  if (/^192\.168\./.test(ip)) score += 25;
  else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) score += 18;
  else if (/^10\./.test(ip)) score += 15;
  return score;
}

export function listLanIps() {
  const nets = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(nets)) {
    for (const addr of addrs || []) {
      const isV4 = addr.family === "IPv4" || addr.family === 4;
      if (!isV4 || addr.internal) continue;
      if (/^169\.254\./.test(addr.address)) continue;
      candidates.push({
        ip: addr.address,
        name,
        score: scoreInterface(name, addr.address),
        label: `${addr.address} (${name})`,
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  if (!candidates.length) {
    return [{ ip: "127.0.0.1", name: "本机", score: 0, label: "127.0.0.1 (未检测到局域网网卡)" }];
  }
  return candidates;
}

export function createPhoneLocateRouter(getApp) {
  const router = express.Router();
  const sessions = new Map();

  let httpsServer = null;
  let httpsPort = null;
  let certIpSet = new Set();
  let startingPromise = null;

  function pruneSessions() {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [sid, s] of sessions.entries()) {
      if (s.createdAt < cutoff) sessions.delete(sid);
    }
  }

  function tryListenHttps(server, port) {
    return new Promise((resolve, reject) => {
      const onError = (err) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve(server.address().port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, "0.0.0.0");
    });
  }

  async function ensureHttpsServer() {
    const ips = listLanIps();
    const ipStrings = ips.map((x) => x.ip);

    if (httpsServer && httpsPort) {
      const missingIp = ipStrings.some((ip) => !certIpSet.has(ip));
      if (missingIp && typeof httpsServer.setSecureContext === "function") {
        const nextCreds = generateSelfSignedCert(ipStrings);
        httpsServer.setSecureContext(nextCreds);
        certIpSet = new Set(["127.0.0.1", ...ipStrings]);
      }
      return { httpsPort, ips };
    }

    if (startingPromise) {
      await startingPromise;
      return { httpsPort, ips };
    }

    startingPromise = (async () => {
      const creds = generateSelfSignedCert(ipStrings);
      certIpSet = new Set(["127.0.0.1", ...ipStrings]);
      const appInstance = getApp();
      const srv = https.createServer(creds, appInstance);

      let boundPort = null;
      for (let p = 3443; p <= 3460; p++) {
        try {
          boundPort = await tryListenHttps(srv, p);
          break;
        } catch {
          // try next port
        }
      }
      if (!boundPort) {
        boundPort = await tryListenHttps(srv, 0);
      }
      httpsServer = srv;
      httpsPort = boundPort;
      console.log(`[FitTool] 手机扫码 HTTPS 定位通道已就绪: https://${ipStrings[0]}:${httpsPort}`);
    })();

    try {
      await startingPromise;
    } finally {
      startingPromise = null;
    }
    return { httpsPort, ips };
  }

  // Short alias for cleaner, lower-density QR codes
  router.get("/p", (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, "phone-locate.html"));
  });

  router.get("/api/phone-locate/https-info", async (_req, res) => {
    try {
      const { httpsPort: port, ips } = await ensureHttpsServer();
      return res.json({ httpsPort: port, ips });
    } catch (err) {
      return res.status(500).json({ error: String(err.message || err) });
    }
  });

  router.get("/api/ios-pwa/qr", async (_req, res) => {
    try {
      const { httpsPort: port, ips } = await ensureHttpsServer();
      const primaryIp = ips[0].ip;
      const url = `https://${primaryIp}:${port}/draw`;
      const qrSvg = renderQrSvg(url);
      return res.json({ ips, httpsPort: port, url, qrSvg });
    } catch (err) {
      return res.status(500).json({ error: `启动 iOS PWA 扫码服务失败: ${err.message || err}` });
    }
  });

  router.post("/api/phone-locate/session", async (req, res) => {
    pruneSessions();
    try {
      const { httpsPort: port, ips } = await ensureHttpsServer();
      const sid = crypto.randomBytes(4).toString("hex");
      sessions.set(sid, {
        sid,
        createdAt: Date.now(),
        connected: false,
        ready: false,
        seq: 0,
        lat: null,
        lon: null,
        acc: null,
        source: null,
        updatedAt: null,
      });

      const primaryIp = ips[0].ip;
      const url = `https://${primaryIp}:${port}/p?s=${sid}`;
      const qrSvg = renderQrSvg(url);
      const httpPort = Number(process.env.PORT) || req.socket.localPort || 3000;

      return res.json({
        sid,
        ips,
        httpsPort: port,
        httpPort,
        url,
        qrSvg,
      });
    } catch (err) {
      return res.status(500).json({ error: `启动 HTTPS 定位服务失败: ${err.message || err}` });
    }
  });

  router.get("/api/phone-locate/qr", (req, res) => {
    const u = String(req.query.u || "").trim();
    if (!u || u.length > 200) {
      return res.status(400).json({ error: "二维码链接无效或过长" });
    }
    try {
      return res.json({ qrSvg: renderQrSvg(u) });
    } catch (err) {
      return res.status(400).json({ error: String(err.message || err) });
    }
  });

  router.post("/api/phone-locate/ping", (req, res) => {
    const sid = String(req.body?.sid || "").trim();
    const session = sessions.get(sid);
    if (!session) return res.status(404).json({ error: "会话不存在或已过期" });
    session.connected = true;
    session.updatedAt = Date.now();
    return res.json({ ok: true });
  });

  router.post("/api/phone-locate/report", (req, res) => {
    const sid = String(req.body?.sid || "").trim();
    const session = sessions.get(sid);
    if (!session) {
      return res.status(404).json({ error: "定位会话已过期，请在电脑端重新打开扫码窗口" });
    }

    const rawLat = Number(req.body?.lat);
    const rawLon = Number(req.body?.lon);
    const rawAcc = req.body?.acc != null ? Number(req.body.acc) : null;
    if (
      !Number.isFinite(rawLat) ||
      !Number.isFinite(rawLon) ||
      rawLat < -90 ||
      rawLat > 90 ||
      rawLon < -180 ||
      rawLon > 180
    ) {
      return res.status(400).json({ error: "经纬度无效" });
    }

    const coordType = req.body?.coordType === "gcj02" ? "gcj02" : "wgs84";
    const wgs = coordType === "gcj02" ? gcj02ToWgs84(rawLat, rawLon) : { lat: rawLat, lng: rawLon };

    session.connected = true;
    session.ready = true;
    session.seq += 1;
    session.lat = wgs.lat;
    session.lon = wgs.lng;
    session.acc = Number.isFinite(rawAcc) && rawAcc > 0 ? rawAcc : null;
    session.source = req.body?.source === "manual" ? "manual" : "gps";
    session.updatedAt = Date.now();

    return res.json({ ok: true, seq: session.seq });
  });

  router.get("/api/phone-locate/session/:sid", (req, res) => {
    const sid = String(req.params.sid || "").trim();
    const session = sessions.get(sid);
    if (!session) {
      return res.status(404).json({ error: "会话不存在" });
    }
    return res.json(session);
  });

  return {
    router,
    getHttpsServer: () => httpsServer,
  };
}
