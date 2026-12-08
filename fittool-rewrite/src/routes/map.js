import express from "express";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { execFile } from "child_process";
import { TIANDITU_IMG_KEY, TILE_CACHE_DIR } from "../config.js";

const router = express.Router();

const TILE_LAYERS = { img: "img", cia: "cia", vec: "vec", cva: "cva" };
const TILE_PROXY_HEADERS = {
  "User-Agent": "FitTool-TileCache/1.2",
  Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
};
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const tileGate = { running: 0, queue: [] };

function acquireTileSlot() {
  return new Promise((resolve) => {
    const start = () => {
      tileGate.running++;
      let released = false;
      resolve(() => {
        if (released) return;
        released = true;
        tileGate.running--;
        const next = tileGate.queue.shift();
        if (next) next();
      });
    };
    if (tileGate.running < 6) start();
    else tileGate.queue.push(start);
  });
}

async function fetchTileUpstream(url, headers) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const release = await acquireTileSlot();
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 12000);
      const resp = await fetch(url, {
        signal: ac.signal,
        headers: headers || TILE_PROXY_HEADERS,
      });
      clearTimeout(timer);
      if (resp.ok) return resp;
      lastErr = resp;
      if (resp.status !== 403 && resp.status !== 429 && resp.status < 500) {
        return resp;
      }
    } catch (err) {
      lastErr = err;
    } finally {
      release();
    }
    await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
  }
  if (lastErr && typeof lastErr.ok === "boolean") return lastErr;
  throw lastErr || new Error("tile fetch failed");
}

function tileCachePath(key) {
  const hash = crypto.createHash("sha1").update(key).digest("hex");
  return path.join(TILE_CACHE_DIR, hash.slice(0, 2), `${hash}.bin`);
}

function readTileCache(key) {
  try {
    const file = tileCachePath(key);
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > CACHE_TTL_MS) return null;
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function writeTileCache(key, buf) {
  try {
    const file = tileCachePath(key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, buf);
  } catch {
    // ignore cache write failure
  }
}

function isValidImageBuffer(buf) {
  if (!buf || buf.length < 16) return false;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50;
  const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
  const isWebp = buf.length > 11 && buf[8] === 0x57 && buf[9] === 0x45;
  const isGif = buf[0] === 0x47 && buf[1] === 0x49;
  return isPng || isJpg || isWebp || isGif;
}

function detectImageContentType(buf) {
  if (buf && buf.length > 3 && buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf && buf.length > 2 && buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf && buf.length > 11 && buf[8] === 0x57 && buf[9] === 0x45) return "image/webp";
  if (buf && buf.length > 5 && buf[0] === 0x47 && buf[1] === 0x49) return "image/gif";
  return "image/jpeg";
}

function isPrivateHost(host) {
  const h = host.toLowerCase();
  return (
    h === "localhost" ||
    h === "0.0.0.0" ||
    h === "[::1]" ||
    h === "::1" ||
    h.endsWith(".local") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^169\.254\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

router.get("/api/tile-proxy", async (req, res) => {
  const x = parseInt(req.query.x, 10);
  const y = parseInt(req.query.y, 10);
  const z = parseInt(req.query.z, 10);
  if (!Number.isInteger(x) || !Number.isInteger(y) || !Number.isInteger(z)) {
    return res.status(400).json({ error: "bad tile coords" });
  }

  const layer = TILE_LAYERS[String(req.query.layer || "img")] || "img";
  const cacheKey = `tdt:${layer}:${z}:${x}:${y}`;
  const cached = readTileCache(cacheKey);
  if (cached) {
    res.set("Content-Type", detectImageContentType(cached));
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "public, max-age=604800");
    res.set("X-Tile-Cache", "hit");
    return res.send(cached);
  }

  const sub = Math.floor(Math.random() * 7);
  const url =
    `http://t${sub}.tianditu.gov.cn/${layer}_w/wmts` +
    `?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layer}&STYLE=default` +
    `&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX=${z}&TILEROW=${y}&TILECOL=${x}&tk=${TIANDITU_IMG_KEY}`;

  try {
    const resp = await fetchTileUpstream(url, TILE_PROXY_HEADERS);
    if (!resp.ok) {
      return res.status(502).json({ error: "tile fetch failed", upstream: resp.status });
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (!isValidImageBuffer(buf)) {
      return res.status(502).json({ error: "tile fetch failed", upstream: 200 });
    }
    writeTileCache(cacheKey, buf);
    res.set("Content-Type", detectImageContentType(buf));
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "public, max-age=604800");
    res.set("X-Tile-Cache", "miss");
    return res.send(buf);
  } catch {
    return res.status(502).json({ error: "tile fetch failed" });
  }
});

router.get("/api/tile", async (req, res) => {
  const rawUrl = String((req.query && req.query.u) || "");
  if (!/^https?:\/\//i.test(rawUrl)) {
    return res.status(400).send("bad tile url");
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return res.status(400).send("bad tile url");
  }

  if (isPrivateHost(parsedUrl.hostname)) {
    return res.status(403).send("forbidden host");
  }

  const cacheKey = `url:${parsedUrl.toString()}`;
  const cached = readTileCache(cacheKey);
  if (cached) {
    res.set("Content-Type", detectImageContentType(cached));
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "public, max-age=604800");
    res.set("X-Tile-Cache", "hit");
    return res.send(cached);
  }

  const host = parsedUrl.hostname.toLowerCase();
  const headers = host.includes("tianditu")
    ? TILE_PROXY_HEADERS
    : {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        Referer:
          host.includes("autonavi") || host.includes("amap")
            ? "https://www.amap.com/"
            : `${parsedUrl.origin}/`,
      };

  try {
    const resp = await fetchTileUpstream(parsedUrl.toString(), headers);
    if (!resp.ok) return res.status(502).send("tile fetch failed");
    const buf = Buffer.from(await resp.arrayBuffer());
    if (!isValidImageBuffer(buf)) return res.status(502).send("tile fetch failed");
    const contentType = detectImageContentType(buf);
    if (!/^image\//i.test(contentType)) return res.status(502).send("not an image");
    writeTileCache(cacheKey, buf);
    res.set("Content-Type", contentType);
    res.set("Access-Control-Allow-Origin", "*");
    res.set("Cache-Control", "public, max-age=604800");
    res.set("X-Tile-Cache", "miss");
    return res.send(buf);
  } catch {
    return res.status(502).send("tile fetch failed");
  }
});

const WIN_LOCATE_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskOp = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' })[0]
$asTaskAct = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]

function AwaitOp($WinRtTask, $ResultType, $TimeoutMs = 14000) {
    $asTask = $asTaskOp.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    if (-not $netTask.Wait($TimeoutMs)) { throw "WinRT operation timed out" }
    return $netTask.Result
}
function AwaitAct($WinRtAction, $TimeoutMs = 5000) {
    $netTask = $asTaskAct.Invoke($null, @($WinRtAction))
    $netTask.Wait($TimeoutMs) | Out-Null
}

$wifiAdapters = 0
$wifiScanned = 0
try {
    $null = [Windows.Devices.WiFi.WiFiAdapter, Windows.Devices.WiFi, ContentType=WindowsRuntime]
    $listType = [System.Collections.Generic.IReadOnlyList[Windows.Devices.WiFi.WiFiAdapter]]
    $adapters = AwaitOp ([Windows.Devices.WiFi.WiFiAdapter]::FindAllAdaptersAsync()) $listType 4000
    if ($adapters -and $adapters.Count -gt 0) {
        $wifiAdapters = $adapters.Count
        foreach ($ad in $adapters) {
            try {
                AwaitAct ($ad.ScanAsync()) 5000
                $wifiScanned++
            } catch {}
        }
    }
} catch {}

Write-Output ("WIFI_ADAPTERS=" + $wifiAdapters)
Write-Output ("WIFI_SCANNED=" + $wifiScanned)

$null = [Windows.Devices.Geolocation.Geolocator, Windows.Devices.Geolocation, ContentType=WindowsRuntime]
$null = [Windows.Devices.Geolocation.Geoposition, Windows.Devices.Geolocation, ContentType=WindowsRuntime]
$null = [Windows.Devices.Geolocation.GeolocationAccessStatus, Windows.Devices.Geolocation, ContentType=WindowsRuntime]

$access = 'Unknown'
try {
    $accessVal = AwaitOp ([Windows.Devices.Geolocation.Geolocator]::RequestAccessAsync()) ([Windows.Devices.Geolocation.GeolocationAccessStatus]) 4000
    $access = $accessVal.ToString()
} catch {}
Write-Output ("ACCESS=" + $access)

$geolocator = New-Object Windows.Devices.Geolocation.Geolocator
$geolocator.DesiredAccuracy = [Windows.Devices.Geolocation.PositionAccuracy]::High
$geolocator.DesiredAccuracyInMeters = [uint32]10
Write-Output ("STATUS_INIT=" + $geolocator.LocationStatus.ToString())

$geoposition = $null
try {
    $geoposition = AwaitOp ($geolocator.GetGeopositionAsync([TimeSpan]::FromSeconds(1), [TimeSpan]::FromSeconds(12))) ([Windows.Devices.Geolocation.Geoposition]) 14000
} catch {
    try {
        $geoposition = AwaitOp ($geolocator.GetGeopositionAsync()) ([Windows.Devices.Geolocation.Geoposition]) 6000
    } catch {
        Write-Output ("ERR=" + $_.Exception.Message)
    }
}

Write-Output ("STATUS=" + $geolocator.LocationStatus.ToString())
if ($geoposition -ne $null) {
    $pos = $geoposition.Coordinate.Point.Position
    Write-Output ("LAT=" + $pos.Latitude)
    Write-Output ("LON=" + $pos.Longitude)
    Write-Output ("ACC=" + $geoposition.Coordinate.Accuracy)
    Write-Output ("SRC=" + $geoposition.Coordinate.PositionSource.ToString())
}
`;

router.get("/api/locate-windows", async (_req, res) => {
  if (process.platform !== "win32") {
    return res.status(501).json({ error: "windows location only available on win32" });
  }
  let scriptPath = null;
  try {
    scriptPath = path.join(os.tmpdir(), `fittool-locate-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.ps1`);
    fs.writeFileSync(scriptPath, WIN_LOCATE_SCRIPT, "utf8");
    const stdout = await new Promise((resolve, reject) => {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
        { timeout: 25000, windowsHide: true, maxBuffer: 1048576 },
        (err, out) => {
          if (out && /LAT=|ACCESS=|STATUS=/.test(out)) return resolve(out);
          return err ? reject(err) : resolve(out || "");
        }
      );
    });
    const pick = (key) => (stdout.match(new RegExp(`${key}=([^\\r\\n]+)`)) || [])[1]?.trim() || "";
    const lat = parseFloat(pick("LAT"));
    const lon = parseFloat(pick("LON"));
    const acc = parseFloat(pick("ACC"));
    const positionSource = pick("SRC") || "Unknown";
    const access = pick("ACCESS") || "Unknown";
    const status = pick("STATUS") || pick("STATUS_INIT") || "Unknown";
    const wifiAdapters = parseInt(pick("WIFI_ADAPTERS"), 10) || 0;
    const wifiScanned = parseInt(pick("WIFI_SCANNED"), 10) || 0;
    const errMsg = pick("ERR");

    if (Number.isNaN(lat) || Number.isNaN(lon)) {
      const denied = access === "Denied" || status === "Disabled";
      return res.status(502).json({
        error: denied ? "Windows 位置服务未开启或权限被拒绝" : errMsg || "Windows 系统定位未获取到结果",
        reason: denied ? "permission_denied" : wifiAdapters === 0 ? "no_wifi_adapter" : "unavailable",
        access,
        status,
        wifiAdapters,
        wifiScanned,
      });
    }
    return res.json({
      lat,
      lon,
      acc: Number.isNaN(acc) ? null : acc,
      source: "windows",
      positionSource,
      access,
      status,
      wifiAdapters,
      wifiScanned,
    });
  } catch (err) {
    return res.status(502).json({
      error: `windows location failed: ${err.message || ""}`,
      reason: "exec_error",
    });
  } finally {
    if (scriptPath) {
      try {
        fs.unlinkSync(scriptPath);
      } catch {
        // ignore cleanup error
      }
    }
  }
});

const WIN_SETTINGS_URIS = {
  location: "ms-settings:privacy-location",
  wifi: "ms-settings:network-wifi",
};

router.post("/api/locate-windows/open-settings", (req, res) => {
  if (process.platform !== "win32") {
    return res.status(501).json({ error: "仅支持 Windows 系统" });
  }
  const target = String(req.body?.target || "");
  const uri = WIN_SETTINGS_URIS[target];
  if (!uri) {
    return res.status(400).json({ error: "不支持的设置项" });
  }
  execFile(
    "cmd.exe",
    ["/c", "start", "", uri],
    { windowsHide: true, timeout: 5000 },
    (err) => {
      if (err) {
        return res.status(500).json({ error: "无法打开系统设置页面" });
      }
      return res.json({ ok: true, uri });
    }
  );
});

const IP_LOCATE_PROVIDERS = [
  {
    name: "ip-api",
    url: "http://ip-api.com/json/?lang=zh-CN&fields=status,lat,lon,city,regionName",
    parse: (d) =>
      d && d.status === "success" && typeof d.lat === "number"
        ? { lat: d.lat, lon: d.lon, city: d.city || d.regionName || "", source: "ip-api" }
        : null,
  },
  {
    name: "ipapi.co",
    url: "https://ipapi.co/json/",
    parse: (d) =>
      d && typeof d.latitude === "number" && typeof d.longitude === "number"
        ? { lat: d.latitude, lon: d.longitude, city: d.city || "", source: "ipapi.co" }
        : null,
  },
  {
    name: "ipinfo",
    url: "https://ipinfo.io/json/",
    parse: (d) => {
      if (d && typeof d.loc === "string" && d.loc.includes(",")) {
        const [lat, lon] = d.loc.split(",").map(Number);
        if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
          return { lat, lon, city: d.city || "", source: "ipinfo" };
        }
      }
      return null;
    },
  },
];

router.get("/api/locate-ip", async (_req, res) => {
  for (const provider of IP_LOCATE_PROVIDERS) {
    try {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 8000);
      const resp = await fetch(provider.url, {
        signal: ac.signal,
        headers: { "User-Agent": "FitTool/1.2 (desktop ip-locate proxy)" },
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const data = await resp.json();
      const parsed = provider.parse(data);
      if (parsed) return res.json(parsed);
    } catch {
      // try next provider
    }
  }
  return res.status(502).json({ error: "all ip location sources failed" });
});

router.get("/api/geocode", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return res.json({ features: [] });

  try {
    const url = `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 10000);
    const resp = await fetch(url, {
      signal: ac.signal,
      headers: { "User-Agent": "FitTool/1.2 (desktop geocode proxy)" },
    });
    clearTimeout(timer);
    if (!resp.ok) {
      return res.status(502).json({ error: `upstream ${resp.status}` });
    }
    return res.json(await resp.json());
  } catch (err) {
    return res.status(502).json({ error: String(err.message || err) });
  }
});

export default router;
