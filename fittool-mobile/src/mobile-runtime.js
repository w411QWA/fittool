import { Buffer } from "./shims/buffer-shim.js";
import { Capacitor, registerPlugin } from "@capacitor/core";
import { simulateRun } from "../../fittool-rewrite/src/fit/simulator.js";
import { encodeFitBuffer } from "../../fittool-rewrite/src/fit/encoder.js";
import {
  KeepTool,
  tokenClaims,
  templateDir,
  saveTemplateFile,
  listTemplates,
  loadTemplate,
  fitToActivity,
  buildPayload,
  unzipBuffer,
} from "../../fittool-rewrite/src/integrations/keep.js";
import {
  login as codoonLogin,
  refreshToken as codoonRefreshToken,
  readAuth as codoonReadAuth,
  writeAuth as codoonWriteAuth,
  uploadOne as codoonUploadOne,
} from "../../fittool-rewrite/src/integrations/codoon.js";

globalThis.Buffer = Buffer;

const FitToolNative = registerPlugin("FitToolNative");
const IS_NATIVE = Capacitor.isNativePlatform();
const PLATFORM = Capacitor.getPlatform();
const APP_VERSION = PLATFORM === "ios" ? "3.20.80-ios" : PLATFORM === "android" ? "3.20.80-android" : "3.20.80-pwa";
const KEEP_LOGIN_NAME = "13800138000";
const KEEP_TEMPLATE_ROOT = "/data/keep-templates";
const CODOON_AUTH_PATH = "/data/codoon-auth.json";
const RECENT_FITS_KEY = "ft_recent_generated_fits_v1";

const rawFetch = globalThis.fetch.bind(globalThis);

function bufferToBase64(data) {
  if (data instanceof Buffer) return data.toString("base64");
  if (data instanceof Uint8Array) return Buffer.from(data).toString("base64");
  if (data instanceof ArrayBuffer) return Buffer.from(new Uint8Array(data)).toString("base64");
  if (typeof data === "string") return Buffer.from(data, "utf8").toString("base64");
  return "";
}

function base64ToUint8(b64) {
  if (!b64) return new Uint8Array(0);
  const buf = Buffer.from(String(b64), "base64");
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

// ---------- External HTTP via Android NativeBridge (zero CORS, real User-Agent/Date/Referer) ----------
async function externalFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input && input.url ? input.url : String(input);
  if (!IS_NATIVE) {
    return rawFetch(input, init);
  }

  const method = String((init && init.method) || "GET").toUpperCase();
  const headers = {};
  if (init && init.headers) {
    if (init.headers instanceof Headers) {
      init.headers.forEach((v, k) => {
        headers[k] = v;
      });
    } else if (Array.isArray(init.headers)) {
      for (const [k, v] of init.headers) headers[k] = String(v);
    } else {
      for (const [k, v] of Object.entries(init.headers)) {
        if (v !== undefined && v !== null) headers[k] = String(v);
      }
    }
  }

  let bodyBase64 = "";
  if (init && init.body !== undefined && init.body !== null) {
    bodyBase64 = bufferToBase64(init.body);
  }

  const res = await FitToolNative.httpRequest({
    url,
    method,
    headers,
    bodyBase64,
    timeoutMs: 25000,
  });

  const status = Number(res.status) || 200;
  const respBytes = base64ToUint8(res.bodyBase64 || "");
  const respHeaders = new Headers(res.headers || {});

  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: res.statusText || "",
    headers: respHeaders,
    url: res.url || url,
    async text() {
      return Buffer.from(respBytes).toString("utf8");
    },
    async json() {
      return JSON.parse(Buffer.from(respBytes).toString("utf8"));
    },
    async arrayBuffer() {
      return respBytes.buffer.slice(respBytes.byteOffset, respBytes.byteOffset + respBytes.byteLength);
    },
    async blob() {
      return new Blob([respBytes], { type: respHeaders.get("content-type") || "application/octet-stream" });
    },
  };
}

// ---------- Helpers ----------
function jsonResponse(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

async function readJsonBody(init) {
  if (!init || !init.body) return {};
  if (typeof init.body === "string") {
    try {
      return JSON.parse(init.body);
    } catch {
      return {};
    }
  }
  return {};
}

function rememberGeneratedFit(fileName, fitBuffer) {
  try {
    const b64 = Buffer.from(fitBuffer).toString("base64");
    const list = JSON.parse(localStorage.getItem(RECENT_FITS_KEY) || "[]");
    const next = [{ name: fileName, data: b64, time: Date.now() }, ...list.filter((x) => x.name !== fileName)].slice(0, 3);
    localStorage.setItem(RECENT_FITS_KEY, JSON.stringify(next));
  } catch {
    // ignore storage limits
  }
}

export function getRecentGeneratedFits() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_FITS_KEY) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

// ---------- Keep API Handlers ----------
function createKeepClient(rawToken) {
  const token = String(rawToken || "").replace(/^Bearer\s+/, "");
  let uid;
  try {
    uid = tokenClaims(token)._id;
  } catch {
    throw new Error("Keep 会话无效，请粘贴正确的 JWT Token（可在「账号」页登录获取）");
  }
  return new KeepTool(KEEP_LOGIN_NAME, {
    expectedUid: uid,
    sessionData: { provider: "keep", uid, token },
  });
}

async function handleKeepApi(subPath, body) {
  try {
    if (subPath === "/login_pwd") {
      const { phone, password } = body;
      if (!phone || !password) return jsonResponse({ ok: false, msg: "请输入手机号和密码" });
      const client = new KeepTool(String(phone).trim(), {});
      await client.login(String(password));
      const session = client.exportSession;
      client.close();
      return jsonResponse({ ok: true, token: session.token, uid: session.uid });
    }

    if (subPath === "/send_sms") {
      const { phone } = body;
      if (!phone) return jsonResponse({ ok: false, msg: "请输入手机号" });
      const client = new KeepTool(String(phone).trim(), {});
      await client.sendSms(String(phone).trim());
      client.close();
      return jsonResponse({ ok: true });
    }

    if (subPath === "/login_sms") {
      const { phone, code } = body;
      if (!phone || !code) return jsonResponse({ ok: false, msg: "请输入手机号和验证码" });
      const client = new KeepTool(String(phone).trim(), {});
      await client.verifySms(String(phone).trim(), String(code).trim());
      const session = client.exportSession;
      client.close();
      return jsonResponse({ ok: true, token: session.token, uid: session.uid });
    }

    if (subPath === "/get_records") {
      const { token } = body;
      if (!token) return jsonResponse({ ok: false, msg: "缺少 Token" });
      const client = createKeepClient(token);
      const records = await client.fetchRecords();
      client.close();
      return jsonResponse({ ok: true, records });
    }

    if (subPath === "/batch_convert") {
      const { token, log_ids = [], shift_seconds = 30 } = body;
      if (!token) return jsonResponse({ ok: false, msg: "缺少 Token" });
      if (!Array.isArray(log_ids) || !log_ids.length) {
        return jsonResponse({ ok: false, msg: "请先选择要转换的记录" });
      }
      const client = createKeepClient(token);
      let success = 0;
      const failedIds = [];
      for (const logId of log_ids) {
        try {
          const shift = Math.max(30, Number(shift_seconds) || 30);
          const payload = await client.convertRecord(String(logId), shift);
          if (await client.uploadPayload(payload)) success++;
          else failedIds.push(logId);
        } catch {
          failedIds.push(logId);
        }
      }
      client.close();
      return jsonResponse({ ok: true, success, failed: failedIds.length, failedIds });
    }

    if (subPath === "/delete_records") {
      const { token, log_ids = [] } = body;
      if (!token) return jsonResponse({ ok: false, msg: "缺少 Token" });
      if (!Array.isArray(log_ids) || !log_ids.length) {
        return jsonResponse({ ok: false, msg: "请先选择要删除的记录" });
      }
      const client = createKeepClient(token);
      const deleted = [];
      const failed = [];
      for (const logId of log_ids) {
        try {
          const resp = await client.proto._request("PUT", `/pd/v3/runninglog/${String(logId)}/stage`, {
            authenticated: true,
          });
          if (resp && resp.ok === true) deleted.push(String(logId));
          else failed.push(String(logId));
        } catch {
          failed.push(String(logId));
        }
      }
      client.close();
      return jsonResponse({
        ok: true,
        count: deleted.length,
        failedCount: failed.length,
        deleted,
        failed,
      });
    }

    if (subPath === "/save_template") {
      const { token, log_ids = [] } = body;
      if (!token) return jsonResponse({ ok: false, msg: "缺少 Token" });
      if (!Array.isArray(log_ids) || !log_ids.length) {
        return jsonResponse({ ok: false, msg: "请先选择要保存的记录" });
      }
      const client = createKeepClient(token);
      const dir = templateDir(`${KEEP_TEMPLATE_ROOT}/${String(client.uid || "unknown")}`);
      let count = 0;
      for (const logId of log_ids) {
        try {
          const payload = await client.convertRecord(String(logId), 0);
          saveTemplateFile(dir, String(logId), payload);
          count++;
        } catch {
          // ignore individual failure
        }
      }
      client.close();
      return jsonResponse({ ok: true, count });
    }

    if (subPath === "/upload_template_to_client") {
      const { client_token, src_token } = body;
      if (!client_token) return jsonResponse({ ok: false, msg: "缺少客户 Token" });
      if (!src_token) return jsonResponse({ ok: false, msg: "缺少源账号 Token" });
      const srcClient = createKeepClient(src_token);
      const srcUid = String(srcClient.uid || "unknown");
      srcClient.close();
      const targetClient = createKeepClient(client_token);
      const dir = templateDir(`${KEEP_TEMPLATE_ROOT}/${srcUid}`);
      const files = listTemplates(dir).filter((f) => f.endsWith(".json"));
      let count = 0;
      for (const f of files) {
        try {
          const tpl = loadTemplate(dir, f);
          if (await targetClient.uploadPayload(tpl)) count++;
        } catch {
          // ignore individual failure
        }
      }
      targetClient.close();
      return jsonResponse({ ok: true, count, total: files.length });
    }

    if (subPath === "/upload_fit") {
      const { client_token, files = [] } = body;
      if (!client_token) return jsonResponse({ ok: false, msg: "缺少客户 Token" });
      if (!Array.isArray(files) || !files.length) {
        return jsonResponse({ ok: false, msg: "请先选择 FIT 或 ZIP 文件" });
      }
      const parsedFiles = [];
      const results = [];
      for (const f of files) {
        const name = String(f.name || "unnamed");
        try {
          const rawBuf = Buffer.from(String(f.data || ""), "base64");
          if (!rawBuf.length) throw new Error("文件内容为空（0 字节）");
          const lower = name.toLowerCase();
          const fitBufs = [];
          if (lower.endsWith(".zip")) {
            for (const e of unzipBuffer(rawBuf)) {
              if (e.name.toLowerCase().endsWith(".fit")) fitBufs.push({ name: e.name, data: e.data });
            }
            if (!fitBufs.length) throw new Error("ZIP 中未找到 .fit 文件");
          } else if (lower.endsWith(".fit")) {
            fitBufs.push({ name, data: rawBuf });
          } else {
            throw new Error("仅支持 .fit 或 .zip 文件");
          }
          parsedFiles.push({ name, fitBufs });
        } catch (err) {
          results.push({ name, ok: false, msg: (err && err.message) || "解析失败" });
        }
      }

      const client = createKeepClient(client_token);
      const uid = tokenClaims(client_token)._id;
      const uploadedStarts = [];
      for (const item of parsedFiles) {
        let uploaded = 0;
        const starts = [];
        try {
          for (const fit of item.fitBufs) {
            const activity = fitToActivity(fit.data);
            const payload = buildPayload(activity, uid);
            if (!(await client.uploadPayload(payload))) continue;
            const startNum = Number(payload.startTime);
            uploadedStarts.push({ name: fit.name, start: startNum });
            starts.push({ fit: fit.name, start: startNum });
            uploaded++;
          }
          results.push({ name: item.name, ok: true, uploaded, fits: item.fitBufs.length, starts, skipped: [] });
        } catch (err) {
          results.push({ name: item.name, ok: false, msg: (err && err.message) || "上传失败" });
        }
      }
      if (uploadedStarts.length > 0) {
        try {
          const recResp = await client.proto.getRecords();
          const serverStarts = [];
          for (const g of (recResp && recResp.data && recResp.data.records) || []) {
            for (const log of (g && g.logs) || []) {
              const st = log && log.stats && log.stats.startTime;
              if (st) serverStarts.push(Number(st));
            }
          }
          if (serverStarts.length) {
            for (const r of results) {
              if (!r.starts || !r.starts.length) continue;
              const verified = r.starts.filter((s) =>
                serverStarts.some((t) => Math.abs(t - s.start) <= 5000)
              ).length;
              r.verified = verified;
              if (verified === 0) {
                r.msg = "已上传（Keep 已受理）；账号记录里暂时还没看到，Keep 写入有延迟，稍后刷新确认";
              }
            }
          }
        } catch {
          // ignore verification failure
        }
      }
      client.close();
      const success = results.reduce(
        (acc, r) => acc + (r.ok ? (Array.isArray(r.starts) ? r.starts.length : r.uploaded || 0) : 0),
        0
      );
      const failed = results.filter((r) => !r.ok).length;
      return jsonResponse({ ok: true, success, failed, results });
    }

    return jsonResponse({ ok: false, msg: `未知 Keep 接口: ${subPath}` }, 404);
  } catch (err) {
    return jsonResponse({ ok: false, msg: (err && err.message) || "Keep 请求失败" });
  }
}

// ---------- Codoon API Handlers ----------
async function handleCodoonApi(subPath, body) {
  try {
    if (subPath === "/login") {
      const { phone, password } = body;
      const auth = await codoonLogin(phone, password);
      codoonWriteAuth(CODOON_AUTH_PATH, {
        phone: String(phone || ""),
        password: String(password || ""),
        refresh_token: auth.refreshToken,
        user_id: auth.uid,
        expire_at: Date.now() + (Number(auth.expiresIn) || 7200) * 1000,
      });
      return jsonResponse({
        ok: true,
        token: auth.token,
        uid: auth.uid,
        expiresIn: auth.expiresIn || 7200,
      });
    }

    if (subPath === "/upload") {
      const token = String(body.token || "").trim();
      const uid = String(body.uid || "").trim();
      const files = Array.isArray(body.files) ? body.files : [];
      if (!token) return jsonResponse({ ok: false, msg: "缺少咕咚 Token，请先登录" });
      if (!uid) return jsonResponse({ ok: false, msg: "缺少 uid，请重新登录" });
      if (!files.length) return jsonResponse({ ok: false, msg: "请先选择要上传的文件" });

      const opts = {
        token,
        uid,
        sport: Number(body.sport) || 1,
        cadence:
          body.cadence === "" || body.cadence == null ? 176 : Math.max(0, Number(body.cadence) || 0),
        start: body.start ? String(body.start) : "",
        refreshAuth: async () => {
          const cached = codoonReadAuth(CODOON_AUTH_PATH) || {};
          if (cached.refresh_token) {
            try {
              const refreshed = await codoonRefreshToken(cached.refresh_token);
              codoonWriteAuth(CODOON_AUTH_PATH, {
                ...cached,
                refresh_token: refreshed.refreshToken,
                user_id: refreshed.uid || cached.user_id,
              });
              return { token: refreshed.token, uid: refreshed.uid || cached.user_id };
            } catch {
              // fallback to password re-login
            }
          }
          if (cached.phone && cached.password) {
            const relogin = await codoonLogin(cached.phone, cached.password);
            return { token: relogin.token, uid: relogin.uid };
          }
          return null;
        },
      };

      const results = [];
      let success = 0;
      for (const file of files) {
        try {
          if (!file || !file.name || !file.data) throw new Error("文件内容为空");
          if (/\.zip$/i.test(String(file.name))) {
            throw new Error("不支持 ZIP，请直接上传 .fit / .gpx / .tcx / .json");
          }
          const buf = Buffer.from(String(file.data).replace(/^data:[^,]*,/, ""), "base64");
          if (buf.length < 20) throw new Error("文件内容为空");
          const uploaded = await codoonUploadOne(String(file.name), buf, opts);
          success++;
          results.push({
            name: String(file.name),
            ok: true,
            routeId: uploaded.routeId,
            distance: uploaded.distance,
            duration: uploaded.duration,
            pace: uploaded.pace,
            points: uploaded.points,
            startText: uploaded.startText,
          });
        } catch (err) {
          results.push({ name: file && file.name, ok: false, msg: (err && err.message) || "上传失败" });
        }
      }
      return jsonResponse({
        ok: true,
        success,
        failed: results.filter((r) => !r.ok).length,
        results,
      });
    }

    return jsonResponse({ ok: false, msg: `未知咕咚接口: ${subPath}` }, 404);
  } catch (err) {
    return jsonResponse({ ok: false, msg: (err && err.message) || "咕咚请求失败" });
  }
}

// ---------- In-App Local API Router ----------
export async function handleLocalApi(pathname, searchParams, method, init) {
  if (pathname === "/api/app-version") {
    return jsonResponse({ version: APP_VERSION });
  }

  if (pathname === "/api/preview" && method === "POST") {
    try {
      const body = await readJsonBody(init);
      const sim = simulateRun(body);
      return jsonResponse({
        totalDistanceMeters: sim.totalDistanceMeters,
        totalDurationSec: sim.totalDurationSec,
        samples: sim.samples,
        calories: sim.calories,
        avgHeartRate: sim.avgHeartRate,
        avgCadence: sim.avgCadence,
        totalAscent: sim.totalAscent,
        avgPower: sim.avgPower,
        lapsUsed: sim.lapsUsed,
        lapMeters: sim.lapMeters,
      });
    } catch (err) {
      return jsonResponse({ error: (err && err.message) || "生成预览失败" }, err && err.statusCode === 400 ? 400 : 500);
    }
  }

  if (pathname === "/api/generate-fit" && method === "POST") {
    try {
      const body = await readJsonBody(init);
      const rawVariant = Number(body.variantIndex);
      const variantIndex = Number.isFinite(rawVariant) && rawVariant > 0 ? Math.floor(rawVariant) : 1;
      const sim = simulateRun(body);
      const fitBuffer = encodeFitBuffer(sim);

      const kmLabel = Math.max(1, Math.round(sim.totalDistanceMeters / 1000));
      const datePrefix = `${sim.startDate.getMonth() + 1}月${sim.startDate.getDate()}号`;
      const fileName = `${datePrefix} ${kmLabel}km${variantIndex > 1 ? `(${variantIndex})` : ""}.fit`;

      rememberGeneratedFit(fileName, fitBuffer);

      return new Response(new Uint8Array(fitBuffer), {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.ant.fit",
          "X-Real-Distance": String(Math.round(sim.totalDistanceMeters)),
          "X-Used-Laps": String(sim.lapsUsed),
          "X-Duration": String(Math.round(sim.totalDurationSec)),
          "X-Avg-Hr": String(sim.avgHeartRate),
          "X-Avg-Cadence": String(sim.avgCadence),
          "X-Ascent": String(sim.totalAscent),
          "X-Avg-Power": String(sim.avgPower),
          "X-Calories": String(sim.calories),
          "X-File-Name": encodeURIComponent(fileName),
        },
      });
    } catch (err) {
      return jsonResponse({ error: (err && err.message) || "生成 FIT 失败" }, err && err.statusCode === 400 ? 400 : 500);
    }
  }

  if (pathname === "/api/geocode") {
    const q = String(searchParams.get("q") || "").trim();
    if (!q) return jsonResponse({ features: [] });

    // Direct lat,lng or lng,lat coordinate input support
    const coordMatch = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,，\s]+\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (coordMatch) {
      let a = Number(coordMatch[1]);
      let b = Number(coordMatch[2]);
      let lat = a;
      let lng = b;
      if (Math.abs(a) > 65 && Math.abs(b) <= 65) {
        lat = b;
        lng = a;
      }
      if (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
        return jsonResponse({
          features: [
            {
              geometry: { coordinates: [lng, lat] },
              properties: { name: `自定义坐标 (${lat.toFixed(5)}, ${lng.toFixed(5)})`, city: "WGS-84" },
            },
          ],
        });
      }
    }

    try {
      const resp = await externalFetch(`https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5`, {
        headers: { "User-Agent": "FitTool-Android/3.20.80" },
      });
      if (!resp.ok) return jsonResponse({ features: [] });
      return jsonResponse(await resp.json());
    } catch {
      return jsonResponse({ features: [] });
    }
  }

  if (pathname.startsWith("/api/keep/")) {
    return handleKeepApi(pathname.slice("/api/keep".length), await readJsonBody(init));
  }

  if (pathname.startsWith("/api/codoon/")) {
    return handleCodoonApi(pathname.slice("/api/codoon".length), await readJsonBody(init));
  }

  return jsonResponse({ error: `未实现的本地接口: ${pathname}` }, 404);
}

// ---------- Patch globalThis.fetch ----------
globalThis.fetch = async function patchedFetch(input, init) {
  const urlStr = typeof input === "string" ? input : input && input.url ? input.url : String(input);

  // Local /api/* requests -> execute in-app on phone
  if (urlStr.startsWith("/api/")) {
    const u = new URL(urlStr, "https://localhost");
    const method = String((init && init.method) || "GET").toUpperCase();
    return handleLocalApi(u.pathname, u.searchParams, method, init);
  }
  if (
    typeof location !== "undefined" &&
    urlStr.startsWith(location.origin + "/api/")
  ) {
    const u = new URL(urlStr);
    const method = String((init && init.method) || "GET").toUpperCase();
    return handleLocalApi(u.pathname, u.searchParams, method, init);
  }

  // External HTTPS requests (Keep, Codoon, OSS, Photon) -> NativeBridge when inside APK
  if (/^https?:\/\//i.test(urlStr)) {
    const isSameOrigin = typeof location !== "undefined" && urlStr.startsWith(location.origin + "/");
    if (!isSameOrigin) {
      return externalFetch(urlStr, init);
    }
  }

  return rawFetch(input, init);
};

// ---------- Android Native Hardware GPS Bridge ----------
if (IS_NATIVE && typeof navigator !== "undefined") {
  const nativeGeo = {
    getCurrentPosition(success, error, opts = {}) {
      FitToolNative.getLocation({
        timeoutMs: Math.min(25000, Math.max(5000, Number(opts.timeout) || 12000)),
      })
        .then((loc) => {
          if (typeof success === "function") {
            success({
              coords: {
                latitude: Number(loc.latitude),
                longitude: Number(loc.longitude),
                accuracy: Number(loc.accuracy) || 10,
                altitude: loc.altitude != null ? Number(loc.altitude) : null,
                altitudeAccuracy: null,
                heading: null,
                speed: null,
              },
              timestamp: Number(loc.timestamp) || Date.now(),
            });
          }
        })
        .catch((err) => {
          if (typeof error === "function") {
            error({
              code: err && err.code === "PERMISSION_DENIED" ? 1 : 2,
              message: (err && err.message) || "手机 GPS 定位失败",
            });
          }
        });
    },
    watchPosition(success, error, opts) {
      this.getCurrentPosition(success, error, opts);
      return 1;
    },
    clearWatch() {},
  };

  try {
    Object.defineProperty(navigator, "geolocation", {
      value: nativeGeo,
      configurable: true,
    });
  } catch {
    // fallback if read-only
  }
}

// ---------- Android Native Blob Download + Toast/Share Bar ----------
function showSavedToast(fileName, savedPath, shareUri) {
  if (typeof document === "undefined") return;
  let bar = document.getElementById("ftNativeToast");
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "ftNativeToast";
    bar.style.cssText =
      "position:fixed;left:10px;right:10px;bottom:calc(72px + env(safe-area-inset-bottom));z-index:99999;background:#0f172a;color:#f8fafc;" +
      "border:1px solid rgba(56,189,248,.45);border-radius:14px;padding:12px 14px;box-shadow:0 12px 32px rgba(0,0,0,.45);" +
      "font-size:13px;line-height:1.5;font-family:-apple-system,sans-serif;";
    document.body.appendChild(bar);
  }
  const safeName = String(fileName).replace(/[<>&"]/g, "");
  const fallbackDir = PLATFORM === "ios" ? "文件 App / 我的 iPhone / FitTool" : "Download/FitTool";
  const safePath = String(savedPath || fallbackDir).replace(/[<>&"]/g, "");
  bar.innerHTML =
    `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px">` +
    `<div><b style="color:#34d399">✅ 已保存：${safeName}</b><div style="font-size:11px;color:#94a3b8">${safePath}</div></div>` +
    `<button type="button" id="ftToastClose" style="background:none;border:none;color:#94a3b8;font-size:18px;padding:2px 6px">✕</button>` +
    `</div>` +
    `<div style="display:flex;gap:6px;flex-wrap:wrap">` +
    (shareUri
      ? `<button type="button" id="ftToastShare" style="flex:1;padding:8px;border:none;border-radius:8px;background:#2563eb;color:#fff;font-size:12px;font-weight:700">📤 分享文件</button>`
      : "") +
    `<button type="button" id="ftToastKeep" style="flex:1;padding:8px;border:none;border-radius:8px;background:#059669;color:#fff;font-size:12px;font-weight:700">去 Keep 上传</button>` +
    `<button type="button" id="ftToastCodoon" style="flex:1;padding:8px;border:none;border-radius:8px;background:#0284c7;color:#fff;font-size:12px;font-weight:700">去咕咚上传</button>` +
    `</div>`;

  bar.style.display = "block";
  const closeBtn = document.getElementById("ftToastClose");
  if (closeBtn) closeBtn.onclick = () => (bar.style.display = "none");
  const shareBtn = document.getElementById("ftToastShare");
  if (shareBtn && shareUri) {
    shareBtn.onclick = () => {
      FitToolNative.shareFile({ uri: shareUri, fileName }).catch(() => {});
    };
  }
  const keepBtn = document.getElementById("ftToastKeep");
  if (keepBtn) keepBtn.onclick = () => (location.href = "/m.html?autoload=1");
  const codoonBtn = document.getElementById("ftToastCodoon");
  if (codoonBtn) codoonBtn.onclick = () => (location.href = "/codoon-upload.html?autoload=1");
}

if (IS_NATIVE && typeof HTMLAnchorElement !== "undefined") {
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function patchedAnchorClick() {
    const href = this.getAttribute("href") || "";
    const fileName = this.getAttribute("download") || "";
    if (fileName && href.startsWith("blob:")) {
      rawFetch(href)
        .then((r) => r.arrayBuffer())
        .then((ab) => {
          const base64 = bufferToBase64(ab);
          const lower = fileName.toLowerCase();
          const mimeType = lower.endsWith(".fit")
            ? "application/octet-stream"
            : lower.endsWith(".gpx") || lower.endsWith(".tcx")
              ? "application/xml"
              : "application/octet-stream";
          return FitToolNative.saveDownload({ fileName, base64, mimeType });
        })
        .then((saved) => {
          showSavedToast(fileName, saved && saved.displayPath, saved && saved.uri);
        })
        .catch((err) => {
          alert("保存文件失败：" + ((err && err.message) || err));
        });
      return;
    }
    return origAnchorClick.call(this);
  };
}

globalThis.FitToolMobile = {
  isNative: IS_NATIVE,
  platform: PLATFORM,
  version: APP_VERSION,
  getRecentGeneratedFits,
  showSavedToast,
};
