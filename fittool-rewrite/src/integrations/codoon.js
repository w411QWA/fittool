import fs from "fs";
import path from "path";
import crypto from "crypto";
import zlib from "zlib";
import { zipStore } from "../utils/zip.js";

export const KEY = "9774bddd0cc5a1a3283be708f54fff09";
export const HOST = "https://api.codoon.com";

const DID = "24-e3aae01c-af5a-3229-9740-5297639f29c2";
const UA = "CodoonSport(10.82.3 5710;Android 15;vivo V2364A)";
const CLIENT_ID = "099cce28c05f6c39ad5e04e51ed60704";
const CLIENT_SECRET = "c39d3fbea1e85becee41c1997acf0e36";
const CLIENT_BASIC = `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}`;

const md5 = (str) => crypto.createHash("md5").update(str, "utf8").digest("hex");
const hmacSha256 = (str) => crypto.createHmac("sha256", KEY).update(str, "utf8").digest();

function desEncrypt(plaintext) {
  const keyPart = Buffer.from("codoon20");
  const cipher = crypto.createCipheriv(
    "des-ede3-cbc",
    Buffer.concat([keyPart, keyPart, keyPart]),
    keyPart
  );
  return Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
}

function buildHeaders(endpoint, bodyStr, contentType, auth) {
  const ts = String(Math.floor(Date.now() / 1000));
  const token = auth.token || "";
  const authMaterial = `Authorization=Bearer ${token}&Davinci=0&Did=${DID}&Timestamp=${ts}`;
  const gaea = md5(`${HOST}${endpoint}^${bodyStr || "0"}^${token}^${ts}`);
  const hdrs = {
    Authorization: `Bearer ${token}`,
    "User-Agent": UA,
    SignatureV3: Buffer.concat([
      hmacSha256(endpoint),
      hmacSha256(authMaterial),
      hmacSha256(bodyStr || ""),
    ]).toString("base64"),
    Timestamp: ts,
    Did: DID,
    Davinci: "0",
    Gaea: gaea,
    Uranus: Buffer.from(desEncrypt(`${gaea}^${ts}^0`)).toString("base64"),
    "Cache-Control": "max-age=0",
    ChannelId: "xiaomi",
  };
  if (contentType) hdrs["Content-Type"] = contentType;
  return hdrs;
}

async function tokenRequest(queryStr) {
  const ts = String(Math.floor(Date.now() / 1000));
  const pairs = queryStr
    .split("&")
    .map((p) => [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)]);
  const sortedQuery = pairs
    .slice()
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("&");

  const fullUrl = `${HOST}/token?${queryStr}`;
  const authMaterial = `Authorization=${CLIENT_BASIC}&Davinci=0&Did=${DID}&Timestamp=${ts}`;
  const gaea = md5(`${fullUrl}^0^^${ts}`);

  const resp = await fetch(fullUrl, {
    method: "GET",
    headers: {
      Authorization: CLIENT_BASIC,
      "User-Agent": UA,
      SignatureV3: Buffer.concat([
        hmacSha256(`/token?${sortedQuery}`),
        hmacSha256(authMaterial),
        hmacSha256(""),
      ]).toString("base64"),
      Timestamp: ts,
      Did: DID,
      Davinci: "0",
      Gaea: gaea,
      Uranus: Buffer.from(desEncrypt(`${gaea}^${ts}^0`)).toString("base64"),
      "Cache-Control": "max-age=0",
      ChannelId: "xiaomi",
      Tds: "login",
      Tdbb: "",
    },
  });

  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  if (!json || !json.access_token) {
    throw new Error(`咕咚登录取 token 失败 (${resp.status})：${String(text).slice(0, 120)}`);
  }
  return json;
}

export async function login(phone, password) {
  const cleanPhone = String(phone || "").trim();
  const cleanPass = String(password || "");
  if (!/^\d{6,}$/.test(cleanPhone)) throw new Error("手机号格式不对");
  if (!cleanPass) throw new Error("请填写咕咚账号密码");

  const data = await tokenRequest(
    `email=${encodeURIComponent(cleanPhone)}&password=${encodeURIComponent(cleanPass)}&grant_type=password&client_id=${CLIENT_ID}&scope=user`
  );
  const rawExp = Number(data.expire_in || data.expires_in || 0);
  const expiresIn =
    rawExp > 1e9 ? Math.max(0, rawExp - Math.floor(Date.now() / 1000)) : rawExp || 7200;

  return {
    token: data.access_token,
    refreshToken: data.refresh_token || "",
    uid: data.user_id || "",
    expiresIn,
  };
}

export async function refreshToken(refreshTok) {
  const data = await tokenRequest(
    `refresh_token=${encodeURIComponent(String(refreshTok || ""))}&grant_type=refresh_token&client_id=${CLIENT_ID}&scope=user`
  );
  const rawExp = Number(data.expire_in || data.expires_in || 0);
  const expiresIn =
    rawExp > 1e9 ? Math.max(0, rawExp - Math.floor(Date.now() / 1000)) : rawExp || 7200;

  return {
    token: data.access_token,
    refreshToken: data.refresh_token || refreshTok || "",
    uid: data.user_id || "",
    expiresIn,
  };
}

export function readAuth(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
}

export function writeAuth(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
  } catch {
    // ignore write failure
  }
}

function subSignature(buf, uid) {
  return Buffer.concat([
    crypto.createHmac("sha256", KEY).update(Buffer.from(String(uid || ""), "utf8")).digest(),
    crypto
      .createHmac("sha256", KEY)
      .update(crypto.createHash("sha256").update(buf).digest())
      .digest(),
    crypto.createHmac("sha256", KEY).update(Buffer.alloc(0)).digest(),
  ]).toString("base64");
}

// Protobuf wire encoders
function varint(val) {
  const bytes = [];
  let v = val;
  while (v > 127) {
    bytes.push((v & 127) | 128);
    v >>>= 7;
  }
  bytes.push(v & 127);
  return Buffer.from(bytes);
}

const pbTag = (field, wire) => varint(field * 8 + wire);
const pbStr = (field, str) =>
  str == null
    ? Buffer.alloc(0)
    : Buffer.concat([pbTag(field, 2), varint(Buffer.byteLength(str)), Buffer.from(str, "utf8")]);
const pbInt = (field, num) => (!num ? Buffer.alloc(0) : Buffer.concat([pbTag(field, 0), varint(num)]));
const pbBool = (field, flag) =>
  !flag ? Buffer.alloc(0) : Buffer.concat([pbTag(field, 0), varint(1)]);
const pbDouble = (field, num) => {
  if (!num) return Buffer.alloc(0);
  const b = Buffer.alloc(8);
  b.writeDoubleLE(num);
  return Buffer.concat([pbTag(field, 1), b]);
};
const pbMsg = (field, buf) => Buffer.concat([pbTag(field, 2), varint(buf.length), buf]);
const pbCat = (parts) => Buffer.concat(parts.filter((p) => p && p.length));

export function fmtTime(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function haversinePts(a, b) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

function normalizeSamples(rawSamples) {
  const pts = [];
  const startMs = rawSamples[0].ms;
  let cumDist = 0;
  let prevTime = null;

  for (let i = 0; i < rawSamples.length; i++) {
    const s = rawSamples[i];
    const t = (s.ms - startMs) / 1000;
    let dist;
    if (s.dist != null && isFinite(s.dist)) {
      dist = s.dist;
    } else if (i === 0) {
      dist = 0;
    } else {
      dist = cumDist + haversinePts(rawSamples[i - 1], s);
    }
    const dt = prevTime == null ? 0 : Math.max(0, t - prevTime);
    const prevDist = pts[i - 1] ? pts[i - 1].dist : 0;
    pts.push({
      lat: s.lat,
      lng: s.lng,
      elev: s.ele || 0,
      dist,
      time: t,
      dt,
      speed: dt > 0 ? (dist - prevDist) / dt : 0,
      hr: s.hr || 0,
    });
    cumDist = dist;
    prevTime = t;
  }

  return {
    pts,
    D: pts[pts.length - 1].dist,
    T: pts[pts.length - 1].time,
    startMs,
  };
}

function parseGpx(xml) {
  const pts = [];
  const re = /<trkpt[^>]*lat="([^"]+)"[^>]*lon="([^"]+)"[^>]*>([\s\S]*?)<\/trkpt>/g;
  let m;
  while ((m = re.exec(xml))) {
    const body = m[3];
    const timeM = /<time>([^<]+)<\/time>/.exec(body);
    const eleM = /<ele>([^<]+)<\/ele>/.exec(body);
    const hrM = /<hr>([^<]+)<\/hr>/.exec(body) || /(?:gpxtpx|ns3):hr>([^<]+)</.exec(body);
    pts.push({
      lat: parseFloat(m[1]),
      lng: parseFloat(m[2]),
      ele: eleM ? parseFloat(eleM[1]) : 0,
      ms: timeM ? new Date(timeM[1]).getTime() : null,
      hr: hrM ? parseInt(hrM[1], 10) : 0,
    });
  }
  if (pts.length && pts[0].ms == null) {
    let t = 0;
    pts.forEach((pt, idx) => {
      if (idx > 0) t += haversinePts(pts[idx - 1], pt) / (10 / 3.6);
      pt.ms = t * 1000;
    });
  }
  return pts;
}

function parseTcx(xml) {
  const pts = [];
  const re = /<Trackpoint>([\s\S]*?)<\/Trackpoint>/g;
  let m;
  while ((m = re.exec(xml))) {
    const body = m[1];
    const timeM = /<Time>([^<]+)<\/Time>/.exec(body);
    const latM = /<LatitudeDegrees>([^<]+)</.exec(body);
    const lngM = /<LongitudeDegrees>([^<]+)</.exec(body);
    const distM = /<DistanceMeters>([^<]+)</.exec(body);
    const hrM = /<HeartRateBpm>[\s\S]*?<Value>([^<]+)</.exec(body);
    const eleM = /<AltitudeMeters>([^<]+)</.exec(body);
    if (!latM || !lngM) continue;
    pts.push({
      lat: parseFloat(latM[1]),
      lng: parseFloat(lngM[1]),
      ele: eleM ? parseFloat(eleM[1]) : 0,
      ms: timeM ? new Date(timeM[1]).getTime() : null,
      dist: distM ? parseFloat(distM[1]) : null,
      hr: hrM ? parseInt(hrM[1], 10) : 0,
    });
  }
  if (pts.length && pts[0].ms == null) {
    let t = 0;
    pts.forEach((pt, idx) => {
      if (idx > 0) t += haversinePts(pts[idx - 1], pt) / (10 / 3.6);
      pt.ms = t * 1000;
    });
  }
  return pts;
}

function parseFit(buf) {
  const pts = [];
  const headerLen = buf.readUInt8(0);
  const dataLen = buf.readUInt32LE(4);
  let pos = headerLen;
  const end = headerLen + dataLen;
  const defs = {};
  const fitEpochMs = Date.UTC(1989, 11, 31);

  const readUint = (offset, size, arch) => {
    if (size === 1) return buf.readUInt8(offset);
    if (size === 2) return arch === 0 ? buf.readUInt16LE(offset) : buf.readUInt16BE(offset);
    if (size === 4) return arch === 0 ? buf.readUInt32LE(offset) : buf.readUInt32BE(offset);
    return 0;
  };

  while (pos < end) {
    const hdr = buf.readUInt8(pos);
    const localNum = hdr & 0x0f;
    const isDef = (hdr & 0x40) !== 0;

    if (isDef) {
      const hasDevFields = (hdr & 0x20) !== 0;
      const arch = buf.readUInt8(pos + 2);
      const mesgNum = arch === 0 ? buf.readUInt16LE(pos + 3) : buf.readUInt16BE(pos + 3);
      const fieldCount = buf.readUInt8(pos + 5);
      let cursor = pos + 6;
      const fields = [];
      for (let i = 0; i < fieldCount; i++) {
        fields.push({
          fdef: buf.readUInt8(cursor),
          size: buf.readUInt8(cursor + 1),
          base: buf.readUInt8(cursor + 2),
        });
        cursor += 3;
      }
      if (hasDevFields) {
        const devCount = buf.readUInt8(cursor);
        cursor += 1 + devCount * 3;
      }
      defs[localNum] = { arch, fields, mesgNum };
      pos = cursor;
      continue;
    }

    const def = defs[localNum];
    if (!def) {
      pos += 1;
      continue;
    }

    let cursor = pos + 1;
    const vals = {};
    for (const f of def.fields) {
      if ((hdr & 0x80) && f.fdef === 253) {
        cursor += f.size;
        continue;
      }
      vals[f.fdef] = readUint(cursor, f.size, def.arch);
      cursor += f.size;
    }

    if (def.mesgNum === 20) {
      const rawLat = vals[0];
      const rawLng = vals[1];
      const lat =
        rawLat != null && rawLat !== 0x7fffffff ? rawLat * (180 / 2147483648) : null;
      const lng =
        rawLng != null && rawLng !== 0x7fffffff ? rawLng * (180 / 2147483648) : null;
      if (lat != null && lng != null && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) {
        pts.push({
          lat,
          lng,
          ele: vals[2] != null ? vals[2] / 2 - 500 : 0,
          ms: vals[253] != null ? fitEpochMs + vals[253] * 1000 : null,
          dist: vals[5] != null ? vals[5] / 100 : null,
          hr: vals[3] || 0,
        });
      }
    }
    pos = cursor;
  }

  if (!pts.length) throw new Error("FIT 里没解析到 GPS 记录");
  return pts;
}

export function loadBuffer(fileName, buf, opts = {}) {
  const ext = path.extname(String(fileName || "")).toLowerCase();
  let samples = [];

  if (ext === ".gpx") {
    samples = parseGpx(buf.toString("utf8"));
  } else if (ext === ".tcx") {
    samples = parseTcx(buf.toString("utf8"));
  } else if (ext === ".fit") {
    samples = parseFit(buf);
  } else if (ext === ".json" || ext === ".txt") {
    const parsed = JSON.parse(buf.toString("utf8"));
    if (Array.isArray(parsed)) {
      samples = parsed.map((item) =>
        Array.isArray(item)
          ? { lat: item[0], lng: item[1], ms: null, ele: 0 }
          : {
              lat: item.lat,
              lng: item.lng,
              ms: item.ms || item.t || null,
              ele: item.ele || item.elevation || 0,
              dist: item.dist,
              hr: item.hr,
            }
      );
    } else if (parsed.points && Array.isArray(parsed.points) && parsed.StartDateTime) {
      return { routeData: parsed };
    } else if (parsed.samples) {
      samples = parsed.samples.map((item) => ({
        lat: item.lat,
        lng: item.lng,
        ms: item.ms || null,
        ele: item.ele || 0,
        dist: item.dist,
        hr: item.hr,
      }));
    }
  } else {
    throw new Error(`不支持的文件类型：${ext || "无扩展名"}（支持 .fit / .gpx / .tcx / .json）`);
  }

  if (!samples.length) throw new Error(`文件里没有解析到轨迹点：${fileName}`);

  if (samples[0].ms == null) {
    const baseMs = opts.start ? new Date(opts.start).getTime() : Date.now();
    let t = 0;
    samples.forEach((pt, idx) => {
      if (idx > 0) t += haversinePts(samples[idx - 1], pt) / (10 / 3.6);
      pt.ms = baseMs + t * 1000;
    });
  }
  return normalizeSamples(samples);
}

function buildRouteData(norm, opts) {
  const start = opts.start
    ? new Date(opts.start).getTime()
    : norm.startMs || Math.floor((Date.now() - 3600000) / 60000) * 60000;
  const end = start + norm.T * 1000;
  const hrs = (norm.pts || []).map((p) => p.hr || 0);

  const points = norm.pts.map((p) => ({
    elevation: +p.elev.toFixed(1),
    hAccuracy: 5,
    latitude: +p.lat.toFixed(6),
    longitude: +p.lng.toFixed(6),
    topreviouscostTime: +p.dt.toFixed(2),
    distance: +p.dist.toFixed(1),
    topreviousenergy: 0,
    topreviousspeed: +p.speed.toFixed(3),
    tostartcostTime: +p.time.toFixed(2),
    tostartdistance: +p.dist.toFixed(1),
    type: 0,
  }));

  const cadence = Number(opts.cadence);
  const calories = Math.round((norm.D / 1000) * 62);
  const totalStep = cadence > 0 ? Math.round((norm.T * cadence) / 60) : 0;
  const avgStride = totalStep > 0 ? +((norm.D / totalStep) * 100).toFixed(1) : 0;

  let climb = 0;
  let maxElev = 0;
  for (let i = 1; i < norm.pts.length; i++) {
    const diff = (norm.pts[i].elev || 0) - (norm.pts[i - 1].elev || 0);
    if (diff > 0) climb += diff;
    maxElev = Math.max(maxElev, norm.pts[i].elev || 0);
  }
  climb = Math.round(climb);

  const maxSpeed = Math.max(...points.map((p) => p.topreviousspeed));
  const obj = {
    AverageSpeed: +(norm.D / norm.T).toFixed(4),
    ClimbingAltitude: climb,
    EndDateTime: end,
    locationcount: points.length,
    MaxAltitude: maxElev,
    MaxToPreviousSpeed: maxSpeed,
    StartDateTime: start,
    total_calories: calories,
    total_length: norm.D,
    TotalTime: norm.T,
    activity_type: Number(opts.sport) || 1,
    ad_disabled: 0,
    average_step_cadence: cadence > 0 ? cadence : 0,
    average_step_stride: avgStride,
    total_step: totalStep,
    average_temperature: 18,
    end_version: "10.82.3",
    goal_type: 0,
    goal_value: 0,
    half_marathon: 0,
    highest_speed_perkm: Math.round(maxSpeed * 3600),
    IncreasedAltitude: climb,
    activity_result: 0,
    is_baidu: 0,
    is_crash_restore: 0,
    is_in_room: 0,
    is_live: 0,
    is_open: 0,
    is_real: 0,
    is_root: 0,
    is_user_stopsports_abnormal: 0,
    last_of_program: 0,
    marathon: 0,
    max_step_cadence: cadence > 0 ? Math.round(cadence * 1.1) : 0,
    points,
    heartrates: hrs.some((v) => v > 0)
      ? norm.pts.map((p) => ({ t: +p.time.toFixed(2), bpm: p.hr || 0 }))
      : [],
  };
  return { obj, start, end };
}

function buildPb(routeObj, opts) {
  const cadence = Number(opts.cadence);
  const summaryMsg = pbCat([
    pbInt(1, Number(opts.sport) || 1),
    pbBool(2, routeObj.is_in_room || 0),
    pbStr(3, fmtTime(routeObj.StartDateTime)),
    pbStr(4, fmtTime(routeObj.StartDateTime)),
    pbStr(5, fmtTime(routeObj.EndDateTime)),
    pbDouble(6, routeObj.TotalTime),
    pbDouble(7, routeObj.total_length),
    pbDouble(8, routeObj.total_calories),
    pbDouble(9, routeObj.MaxToPreviousSpeed),
    pbDouble(10, routeObj.AverageSpeed),
    pbDouble(12, routeObj.IncreasedAltitude),
    pbDouble(13, routeObj.MaxAltitude),
    pbDouble(15, routeObj.ClimbingAltitude),
    pbDouble(20, routeObj.half_marathon),
    pbDouble(21, routeObj.marathon),
    pbInt(18, routeObj.average_step_cadence),
    pbDouble(19, routeObj.average_step_stride),
    pbInt(22, routeObj.total_step),
    pbInt(23, routeObj.max_step_cadence),
    pbDouble(24, routeObj.average_temperature),
  ]);

  const bodyParts = [pbMsg(1, summaryMsg)];
  for (const pt of routeObj.points) {
    const ptMs = routeObj.StartDateTime + Math.round(pt.tostartcostTime * 1000);
    bodyParts.push(
      pbMsg(
        2,
        pbCat([
          pbStr(1, fmtTime(ptMs)),
          pbDouble(2, pt.latitude),
          pbDouble(3, pt.longitude),
          pbDouble(4, pt.elevation),
          pbDouble(5, pt.hAccuracy),
          pbInt(7, pt.type),
          pbDouble(8, pt.tostartdistance),
          pbDouble(9, pt.tostartcostTime),
        ])
      )
    );
  }

  if (cadence > 0) {
    for (let i = 0; i < routeObj.points.length; i++) {
      const pt = routeObj.points[i];
      const dt =
        i === 0 ? 0 : Math.max(0, pt.tostartcostTime - routeObj.points[i - 1].tostartcostTime);
      const steps = Math.round((cadence / 60) * dt);
      bodyParts.push(
        pbMsg(5, pbCat([pbDouble(1, pt.tostartcostTime), pbInt(2, steps), pbDouble(3, pt.tostartdistance)]))
      );
    }
  }

  if (routeObj.heartrates && routeObj.heartrates.length) {
    for (const h of routeObj.heartrates) {
      bodyParts.push(pbMsg(4, pbCat([pbDouble(1, h.t), pbInt(2, h.bpm)])));
    }
  }

  const clientInfo = pbCat([
    pbStr(1, "10.82.3"),
    pbStr(2, "10.82.3"),
    pbStr(3, "10.82.3"),
    pbStr(4, "5710"),
    pbStr(5, ""),
    pbStr(6, ""),
    pbStr(7, "武汉"),
    pbMsg(8, pbCat([pbStr(1, String(opts.uid || ""))])),
    pbMsg(
      9,
      pbCat([pbStr(1, "vivo"), pbStr(2, "V2364A"), pbStr(3, "V2364A"), pbStr(4, "Android 15")])
    ),
    pbStr(10, fmtTime(Date.now())),
  ]);

  return pbCat([pbStr(1, ""), pbMsg(2, pbCat(bodyParts)), pbMsg(5, clientInfo)]);
}

function buildRaw(routeObj) {
  const summary = {
    data_version: 2,
    end_time: Math.floor(routeObj.EndDateTime / 1000),
    sport_type: 0,
    start_time: Math.floor(routeObj.StartDateTime / 1000),
    user_age: 25,
    user_gender: 1,
    user_height: 170,
    user_weight: 60,
  };
  return zipStore([{ name: "raw_summary.json", data: Buffer.from(JSON.stringify(summary)) }]);
}

function buildPackage(routeObj, opts) {
  const pbRaw = buildPb(routeObj, opts);
  const pbEntry = zlib.brotliCompressSync(pbRaw);
  const rdEntry = zlib.brotliCompressSync(Buffer.from(JSON.stringify(routeObj)));
  const rawEntry = buildRaw(routeObj);

  const meta = {
    raw_compress_method: "zip",
    raw_data_key: subSignature(rawEntry, opts.uid),
    raw_data_version: "0.0.1",
    route_compress_method: "brotli",
    route_data_key: subSignature(rdEntry, opts.uid),
    route_data_version: "0.0.1",
    route_pb_data_key: subSignature(pbEntry, opts.uid),
  };

  const zip = zipStore([
    { name: "route_pb_data", data: pbEntry },
    { name: "route_data", data: rdEntry },
    { name: "raw_data", data: rawEntry },
    { name: "meta.json", data: Buffer.from(JSON.stringify(meta)) },
  ]);

  return { zip, pbRaw, pbEntry, rdEntry, rawEntry, meta };
}

async function uploadZip(zipBuf, opts) {
  const applyBody = JSON.stringify({
    bucket: "tmp-sport-data",
    file_ext: "",
    content_type: "application/json",
    business: "sport",
  });
  const applyResp = await fetch(`${HOST}/v2/cds/apply_upload_oss_signature`, {
    method: "POST",
    headers: buildHeaders(
      "/v2/cds/apply_upload_oss_signature",
      applyBody,
      "application/json; charset=utf-8",
      opts
    ),
    body: applyBody,
  });
  const applyText = await applyResp.text();
  let applyJson;
  try {
    applyJson = JSON.parse(applyText);
  } catch {
    throw new Error(`apply 返回非 JSON：${String(applyText).slice(0, 120)}`);
  }
  if (!applyJson.data) {
    throw new Error(`apply 失败：${JSON.stringify(applyJson).slice(0, 160)}`);
  }

  const oss = applyJson.data;
  const ossKey = new URL(oss.upload_url).pathname.slice(1);
  const putResp = await fetch(oss.upload_url, {
    method: "PUT",
    headers: {
      "Content-Type": oss.content_type,
      "x-oss-date": oss.date,
      Date: oss.date,
      Authorization: oss.signature,
    },
    body: zipBuf,
  });
  if (!putResp.ok) {
    throw new Error(`OSS PUT 失败：${putResp.status} ${(await putResp.text()).slice(0, 80)}`);
  }

  const postBody = `oss_key=${encodeURIComponent(ossKey)}`;
  const postResp = await fetch(`${HOST}/api/post_sport_oss`, {
    method: "POST",
    headers: buildHeaders("/api/post_sport_oss", postBody, "application/x-www-form-urlencoded", opts),
    body: postBody,
  });
  const postText = await postResp.text();
  let postJson;
  try {
    postJson = JSON.parse(postText);
  } catch {
    throw new Error(`post_sport_oss 返回非 JSON：${String(postText).slice(0, 120)}`);
  }
  return { ossKey, postJson };
}

function isTokenInvalid(json) {
  const str = JSON.stringify(json || {});
  return (
    (json && (json.code === 1002 || json.code === "1002")) || /invalid_token/i.test(str)
  );
}

export async function uploadOne(fileName, fileBuf, opts) {
  const loaded = loadBuffer(fileName, fileBuf, opts);
  let routeObj;
  let startMs;
  let pointCount;

  if (loaded.routeData) {
    routeObj = loaded.routeData;
    startMs = routeObj.StartDateTime;
    pointCount = Array.isArray(routeObj.points) ? routeObj.points.length : 0;
  } else {
    if (opts.start) loaded.startMs = new Date(opts.start).getTime();
    const built = buildRouteData(loaded, opts);
    routeObj = built.obj;
    startMs = built.start;
    pointCount = routeObj.points.length;
  }

  if (!routeObj || !Array.isArray(routeObj.points) || routeObj.points.length < 2) {
    throw new Error("轨迹点太少，咕咚不会入库");
  }

  const pkg = buildPackage(routeObj, opts);
  let res = await uploadZip(pkg.zip, opts);

  if (isTokenInvalid(res.postJson) && typeof opts.refreshAuth === "function") {
    const refreshed = await opts.refreshAuth();
    if (refreshed) {
      opts.token = refreshed.token || refreshed;
      if (refreshed.uid) opts.uid = refreshed.uid;
      res = await uploadZip(pkg.zip, opts);
    }
  }

  const ok = res.postJson && (res.postJson.code === 0 || res.postJson.status === "OK");
  if (!ok) {
    const reason =
      (res.postJson && (res.postJson.description || res.postJson.msg || res.postJson.status)) ||
      "未知错误";
    throw new Error(`咕咚入库失败：${String(reason).slice(0, 120)}`);
  }

  const routeId = (res.postJson.data && res.postJson.data.route_id) || "";
  const paceSec = Math.round(routeObj.TotalTime / (routeObj.total_length / 1000));
  const paceText = `${Math.floor(paceSec / 60)}'${String(paceSec % 60).padStart(2, "0")}"`;

  return {
    ok: true,
    routeId,
    ossKey: res.ossKey,
    distance: +(routeObj.total_length / 1000).toFixed(2),
    duration: Math.round(routeObj.TotalTime),
    pace: paceText,
    points: pointCount,
    startText: fmtTime(startMs),
    startMs: Number(startMs) || 0,
    pbSize: pkg.pbRaw.length,
  };
}
