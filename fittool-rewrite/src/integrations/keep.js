import crypto from "crypto";
import fs from "fs";
import path from "path";
import zlib from "zlib";
import { fileURLToPath } from "url";
import { Decoder, Stream } from "@garmin/fitsdk";
import { wgs2gcj } from "../utils/geo.js";
import { unzipBuffer } from "../utils/zip.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BASE_URL = "https://api.gotokeep.com";
const VERSION = "20240725.2";
const MAX_BODY = 16777216;
const CBC_KEY = Buffer.from("56fe59;82g:d873c", "utf8");
const CBC_IV = Buffer.from("2346892432920300", "utf8");
const LEGACY_SIGN_SALT = "V1QiLCJhbGciOiJIUzI1NiJ9";
const SEMICIRCLES = 2147483648;
const SMS_VALID_MS = 600000;

const SMS_SENT_AT = new Map();
let smsCooldownUntil = 0;

export { wgs2gcj, unzipBuffer };

export function compactJson(value) {
  return JSON.stringify(value);
}

export function b64encode(buf) {
  return Buffer.from(buf).toString("base64url");
}

export function b64decode(str) {
  return Buffer.from(str, "base64url");
}

export function cbcEncrypt(data) {
  const cipher = crypto.createCipheriv("aes-128-cbc", CBC_KEY, CBC_IV);
  return Buffer.concat([cipher.update(data), cipher.final()]).toString("base64");
}

export function cbcDecrypt(b64) {
  const raw = Buffer.from(b64, "base64");
  const decipher = crypto.createDecipheriv("aes-128-cbc", CBC_KEY, CBC_IV);
  return Buffer.concat([decipher.update(raw), decipher.final()]);
}

export function loginBody(payload) {
  return {
    body: cbcEncrypt(Buffer.from(compactJson(payload), "utf8")),
  };
}

export function tokenClaims(token) {
  const parts = String(token || "")
    .replace(/^Bearer\s+/, "")
    .split(".");
  if (parts.length !== 3 || !parts[2]) {
    throw new Error("Invalid Keep session");
  }
  const claims = JSON.parse(b64decode(parts[1]).toString("utf8"));
  claims._id = claims._id || claims.uid;
  if (!claims._id || !/^[a-fA-F0-9]{24}$/.test(claims._id)) {
    throw new Error("Invalid Keep user ID");
  }
  return claims;
}

function urlEncodeJava(str) {
  return encodeURIComponent(str)
    .replace(/[!'()~]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");
}

function requestMaterial(urlStr, bodyStr) {
  const url = new URL(urlStr);
  const grouped = {};
  for (const [k, v] of url.searchParams.entries()) {
    (grouped[k] = grouped[k] || []).push(v);
  }
  const sortedQuery = Object.keys(grouped)
    .sort()
    .map((k) => {
      const vals = grouped[k];
      const strVal = vals.length === 1 ? vals[0] : compactJson(vals);
      return `${k.toLowerCase()}=${urlEncodeJava(strVal)}`;
    })
    .join("&");
  return bodyStr + sortedQuery + (url.pathname || "/");
}

export function legacyRequestSignature(urlStr, bodyStr) {
  const material = requestMaterial(urlStr, bodyStr) + LEGACY_SIGN_SALT;
  const md5Hex = crypto.createHash("md5").update(material, "utf8").digest("hex");
  let sum = 0;
  for (let i = 0; i < 32; i += 8) {
    sum += parseInt(md5Hex.slice(i, i + 8), 16);
  }
  const tail = (sum + 266001641137) >>> 0;
  return md5Hex + tail.toString(16).padStart(8, "0");
}

export function normalizePhone(raw) {
  const digits = String(raw || "").replace(/[^\d]/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits;
  if (digits.length > 11 && digits.startsWith("86")) return digits.slice(2);
  return String(raw || "").trim();
}

export class Enigma {
  constructor(token) {
    const claims = tokenClaims(token);
    this.uid = claims._id;
    const keyHex = crypto
      .createHash("md5")
      .update(this.uid.slice(13) + this.uid.slice(0, 13), "utf8")
      .digest("hex");
    this._key = Buffer.from(keyHex, "ascii");
    this._jwtSignature = String(token).replace(/^Bearer\s+/, "").split(".")[2];
  }

  sign(str) {
    const digest = crypto
      .createHash("sha256")
      .update(Buffer.concat([this._key, Buffer.from(str, "utf8")]))
      .digest();
    return b64encode(digest) + "A";
  }

  encrypt(plaintext) {
    const raw = Buffer.from(plaintext, "utf8");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this._key, iv);
    const encWithTag = Buffer.concat([cipher.update(raw), cipher.final(), cipher.getAuthTag()]);
    const ivB64 = b64encode(iv);
    const sig = this.sign(`${ivB64}cNARa${this._jwtSignature}`);
    return [ivB64, b64encode(encWithTag), sig].join(".");
  }

  decrypt(envelope) {
    const [ivB64, dataB64, sig] = String(envelope).split(".");
    const expected = this.sign(`${ivB64}cNARa${this._jwtSignature}`);
    if (!crypto.timingSafeEqual(Buffer.from(sig, "utf8"), Buffer.from(expected, "utf8"))) {
      throw new Error("Keep envelope signature mismatch");
    }
    const iv = b64decode(ivB64);
    const dataWithTag = b64decode(dataB64);
    const decipher = crypto.createDecipheriv("aes-256-gcm", this._key, iv);
    decipher.setAuthTag(dataWithTag.subarray(dataWithTag.length - 16));
    const ciphertext = dataWithTag.subarray(0, dataWithTag.length - 16);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }

  requestSignature(urlStr, bodyStr) {
    return this.sign(requestMaterial(urlStr, bodyStr) + VERSION);
  }
}

export class KeepProtocol {
  constructor(loginName) {
    const accountHash = crypto
      .createHash("sha256")
      .update(String(loginName).toLowerCase(), "utf8")
      .digest("hex");
    this.accountId = accountHash;
    this.deviceId = crypto
      .createHash("sha256")
      .update("keep:" + accountHash, "utf8")
      .digest("hex")
      .slice(0, 16);
    this.loginName = loginName;
    this.token = "";
    this.uid = null;
    this.password = "";
    this._code = "";
    this.lastHttpStatus = null;
    this._lastSmsPhone = null;
  }

  _baseHeaders() {
    return {
      "User-Agent": "Keep/9.1.80 (RunningHelper Desktop)",
      "x-version-name": "9.1.80",
      "x-version-code": "50178",
      "x-os": "Android",
      "x-app-platform": "keepapp",
      "x-locale": "zh-Hans-CN",
      "x-keep-timezone": "Asia/Shanghai",
      "x-is-guest": "N",
      "x-encrypt-code": VERSION,
      "x-device-id": this.deviceId,
      "x-timestamp": String(Date.now()),
    };
  }

  async _request(method, endpoint, { params, body, encrypted = false, authenticated = true } = {}) {
    const headers = this._baseHeaders();
    if (authenticated) {
      if (!this.token) throw new Error("请先登录 Keep");
      const claims = tokenClaims(this.token);
      const exp = Number(claims.exp);
      if (!exp || exp <= Date.now() / 1000) {
        throw new Error("Keep 会话已过期，请重新登录");
      }
      headers.Authorization = `Bearer ${this.token}`;
    }

    const url = new URL(endpoint, BASE_URL);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    const urlStr = url.toString();

    let payloadBuf = null;
    if (body !== undefined && body !== null) {
      let jsonStr = compactJson(body);
      if (encrypted) {
        const enigma = new Enigma(this.token);
        jsonStr = compactJson({ enkzip: enigma.encrypt(jsonStr) });
        headers["x-encrypt-code"] = VERSION;
        headers["x-sign"] = enigma.requestSignature(urlStr, jsonStr);
      } else if (method.toUpperCase() === "POST") {
        headers.sign = legacyRequestSignature(urlStr, jsonStr);
      }
      payloadBuf = Buffer.from(jsonStr, "utf8");
      headers["Content-Type"] = "application/json; charset=UTF-8";
    }

    let resp;
    try {
      resp = await fetch(urlStr, {
        method,
        headers,
        body: payloadBuf,
        redirect: "manual",
      });
    } catch {
      const err = new Error("无法连接 Keep，请检查网络");
      err.code = "NETWORK_ERROR";
      throw err;
    }

    this.lastHttpStatus = resp.status;
    const text = await resp.text();
    if (text.length > MAX_BODY) {
      throw new Error("Keep 响应过大，已停止解析");
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      if (resp.status === 401 || resp.status === 403) this._expire();
      throw new Error(`Keep 返回了非 JSON 响应（HTTP ${resp.status}）`);
    }

    const errCode = String(json.errorCode ?? "");
    if (resp.status === 401 || errCode === "100010" || errCode === "100020") {
      if (authenticated) this._expire();
      throw new Error(this._message(json));
    }
    if (resp.status === 429) {
      const err = new Error("Keep 限制了请求频率，请稍后再试");
      err.code = "RATE_LIMITED";
      throw err;
    }
    if (resp.status >= 500) {
      const err = new Error("Keep 服务暂时异常，请先核验结果；程序不会自动重发");
      err.code = "NETWORK_ERROR";
      throw err;
    }
    if (endpoint === "/account/v3/login/sms" && errCode === "100008") {
      throw new Error(`Keep 拒绝了本次验证码登录（100008）：${this._message(json)}`);
    }
    if (resp.status < 200 || resp.status >= 300 || json.ok === false) {
      const err = new Error(this._message(json));
      err.code = "SERVER_REJECTED";
      throw err;
    }
    if (json.ok !== true) {
      throw new Error("Keep 未返回明确的受理结果");
    }

    try {
      if (json.enkzip) {
        json.data = JSON.parse(new Enigma(this.token).decrypt(json.enkzip));
      } else if (typeof json.data === "string" && json.data) {
        json.data = JSON.parse(cbcDecrypt(json.data).toString("utf8"));
      }
    } catch {
      throw new Error("Keep 加密响应无法验证或解码");
    }

    return json;
  }

  _message(json) {
    return String(json.text || json.message || "Keep 未接受本次请求").slice(0, 240);
  }

  _expire() {
    this.token = "";
    this.uid = null;
  }

  async _adoptLogin(resp) {
    const data = resp.data || {};
    const token = data.token;
    const uid = tokenClaims(token)._id;
    this.token = token;
    this.uid = uid;
    await this.getRecords();
    const profile = await this.getProfile();
    if (!profile.data || profile.data.id !== uid) {
      throw new Error("Keep 查询返回的用户身份不一致");
    }
    return { token, uid };
  }

  async login(password) {
    this.password = password;
    const name = this.loginName || "";
    const payload = name.includes("@")
      ? { email: name, password }
      : {
          mobile: normalizePhone(name),
          countryCode: "86",
          password,
          androidId: this.deviceId,
          oaid: "",
        };

    const resp = await this._request("POST", "/account/v4/login/password", {
      body: loginBody(payload),
      authenticated: false,
    });
    this.password = "";
    return this._adoptLogin(resp);
  }

  async sendSms(phone) {
    const normalized = normalizePhone(phone);
    if (Date.now() < smsCooldownUntil) {
      const err = new Error("请等待 60 秒后再请求 Keep 验证码");
      err.code = "RATE_LIMITED";
      throw err;
    }
    smsCooldownUntil = Date.now() + 60000;
    this._lastSmsPhone = null;

    await this._request("POST", "/account/v2/sms", {
      body: loginBody({
        countryCode: "86",
        mobile: normalized,
        countryName: "CHN",
        time: String(Date.now()),
        type: "registerLogin",
      }),
      authenticated: false,
    });

    SMS_SENT_AT.set(normalized, Date.now());
    this._lastSmsPhone = normalized;
    return { ok: true, wait: 60 };
  }

  async verifySms(phone, code) {
    const normalized = normalizePhone(phone);
    if (!/^[0-9]{4,8}$/.test(String(code))) {
      throw new Error("请输入收到的 Keep 短信验证码");
    }
    const sentAt = SMS_SENT_AT.get(normalized);
    const valid = sentAt && Date.now() - sentAt <= SMS_VALID_MS;
    if (!valid && this._lastSmsPhone !== normalized) {
      throw new Error("请先获取验证码（该手机号需先在当前窗口点「发送验证码」）");
    }

    this._code = code;
    try {
      const resp = await this._request("POST", "/account/v3/login/sms", {
        body: {
          androidId: this.deviceId,
          captcha: code,
          countryCode: "86",
          countryName: "CHN",
          mobile: normalized,
          type: "login",
        },
        authenticated: false,
      });
      return this._adoptLogin(resp);
    } finally {
      this._code = "";
      this._lastSmsPhone = null;
      SMS_SENT_AT.delete(normalized);
    }
  }

  async getProfile() {
    if (!this.uid) throw new Error("请先登录 Keep");
    return this._request("GET", `/account/v2/userBriefInfo/${this.uid}`);
  }

  async getRecords() {
    return this._request("GET", "/pd/v3/stats/detail", {
      params: { dateUnit: "all", type: "running", lastDate: 0 },
    });
  }

  async getRecord(logId) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(logId))) {
      throw new Error("请输入有效的 Keep 记录 ID（logId）");
    }
    return this._request("GET", `/pd/v3/runninglog/${logId}`);
  }

  async uploadRecord(payload) {
    if (!this.token || !this.uid) throw new Error("请先登录 Keep");
    return this._request("POST", "/pd/v5/sportlog", {
      body: payload,
      encrypted: true,
    });
  }

  close() {
    this.password = "";
    this.token = "";
  }
}

export class KeepTool {
  constructor(loginName, { expectedUid = null, sessionData = null } = {}) {
    this.proto = new KeepProtocol(loginName);
    this.proto.loginName = loginName;
    if (sessionData && sessionData.token) {
      const claims = tokenClaims(sessionData.token);
      if (expectedUid && claims._id !== expectedUid) {
        throw new Error("Keep 返回的用户身份与当前账号绑定不一致");
      }
      this.proto.token = sessionData.token;
      this.proto.uid = claims._id;
      this.uid = claims._id;
    } else {
      this.uid = null;
    }
  }

  async login(password) {
    const res = await this.proto.login(password);
    this.uid = res.uid;
    return res;
  }

  async sendSms(phone) {
    return this.proto.sendSms(phone);
  }

  async verifySms(phone, code) {
    const res = await this.proto.verifySms(phone, code);
    this.uid = res.uid;
    return res;
  }

  get exportSession() {
    return { provider: "keep", uid: this.uid, token: this.proto.token };
  }

  async fetchRecords() {
    const resp = await this.proto.getRecords();
    const out = [];
    const groups = (resp.data && resp.data.records) || [];
    for (const group of groups) {
      if (!group) continue;
      for (const log of group.logs || []) {
        if (!log || log.type !== "stats" || !log.stats) continue;
        const stats = log.stats;
        if (!("startTime" in stats) || !("distance" in stats)) continue;
        const d = new Date(stats.startTime);
        const dateStr =
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
          `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
        const vendor = stats.vendor || {};
        const model = vendor.deviceModel || "";
        const source = vendor.source || "";
        if (source === "thirdParty" || model.includes("DataImport") || model.includes("文件导入")) {
          out.push({
            id: stats.id,
            date: dateStr,
            distance: `${(stats.distance / 1000).toFixed(2)}公里`,
            nameSuffix: stats.nameSuffix || "",
            vendor: model,
          });
        }
      }
    }
    return out;
  }

  async convertRecord(logId, shiftSeconds = 30) {
    const resp = await this.proto.getRecord(logId);
    const data = resp.data;
    const shiftMs = shiftSeconds * 1000;
    data.startTime -= shiftMs;
    data.endTime -= shiftMs;
    data.vendor = {
      source: "keep",
      manufacturer: "keep",
      genre: "App",
      deviceModel: "Keep App",
      vendorRecordId: null,
    };
    for (const key of ["user", "id", "shareImg", "region"]) {
      delete data[key];
    }
    return data;
  }

  async uploadPayload(payload) {
    const resp = await this.proto.uploadRecord(payload);
    return Boolean(resp.ok);
  }

  close() {
    this.proto.close();
  }
}

export function templateDir(customDir) {
  const dir = customDir || path.join(__dirname, "keep-templates");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function templateFile(dir, logId) {
  return path.join(dir, `${String(logId).replace(/[\\/]/g, "_")}.json`);
}

export function saveTemplateFile(dir, logId, data) {
  const file = templateFile(dir, logId);
  fs.writeFileSync(file, JSON.stringify(data), "utf8");
  return file;
}

export function listTemplates(dir) {
  const resolved = templateDir(dir);
  try {
    return fs.readdirSync(resolved).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

export function loadTemplate(dir, fileName) {
  const resolved = templateDir(dir);
  return JSON.parse(fs.readFileSync(path.join(resolved, fileName), "utf8"));
}

export function compressed(obj, encrypt = false) {
  const gz = zlib.gzipSync(Buffer.from(compactJson(obj), "utf8"), { level: 6, mtime: 0 });
  gz[9] = 0;
  return encrypt ? cbcEncrypt(gz) : gz.toString("base64");
}

export function buildPayload(activity, userId) {
  const startMs = Date.parse(activity.started_at);
  if (!Number.isFinite(startMs)) {
    throw new Error("started_at 必须是带时区的 ISO8601 时间");
  }
  const durationSec = Number(activity.duration_s);
  const distanceM = Number(activity.distance_m);
  const totalSteps = Number(activity.total_steps);
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new Error("duration_s 无效");
  if (!Number.isFinite(distanceM) || distanceM <= 0) throw new Error("distance_m 无效");
  if (!Number.isInteger(totalSteps) || totalSteps < 1) throw new Error("total_steps 无效");

  const coordSys = activity.coordinate_system;
  if (coordSys !== "WGS84" && coordSys !== "GCJ02") {
    throw new Error("coordinate_system 必须为 WGS84 或 GCJ02");
  }

  const timezone = activity.display_timezone || "Asia/Shanghai";
  const totalDurationSec = Number(activity.total_duration_s || durationSec);
  const endMs = startMs + Math.round(totalDurationSec * 1000);

  let calorie = activity.calorie_kcal;
  if (calorie === undefined || calorie === null || !Number.isFinite(calorie)) {
    calorie = Math.round(durationSec * 0.168);
  }

  const samples = activity.samples;
  if (!Array.isArray(samples) || samples.length < 2) {
    throw new Error("samples 至少需要起点和终点两个样点");
  }

  const geoPoints = [];
  const stepPoints = [];
  let prevElapsed = -1;
  let prevMs = -1;
  let prevDist = -1;
  let prevSteps = -1;

  for (const s of samples) {
    const elapsed = Number(s.elapsed_s);
    const dist = Number(s.cumulative_distance_m);
    const steps = Number(s.cumulative_steps);
    const rawLat = Number(s.lat);
    const rawLon = Number(s.lon);
    if (
      !Number.isFinite(elapsed) ||
      !Number.isFinite(dist) ||
      !Number.isFinite(steps) ||
      !Number.isFinite(rawLat) ||
      !Number.isFinite(rawLon)
    ) {
      throw new Error("样点字段无效（elapsed_s/cumulative_distance_m/cumulative_steps/lat/lon）");
    }
    if (elapsed <= prevElapsed || dist < prevDist || steps < prevSteps) {
      throw new Error("样点时间必须严格递增，累计距离和步数不能倒退");
    }
    const offsetMs = Math.round(elapsed * 1000);
    if (offsetMs <= prevMs) {
      throw new Error("相邻样点转换为毫秒后必须仍然递增");
    }

    prevElapsed = elapsed;
    prevMs = offsetMs;
    prevDist = dist;
    prevSteps = steps;

    const basePt = {
      timestamp: Math.round(elapsed * 10),
      unixTimestamp: startMs + offsetMs,
      currentTotalDuration: elapsed,
      currentTotalDistance: dist,
      currentTotalSteps: steps,
      currentTotalCalories:
        calorie !== undefined && calorie !== null && Number.isFinite(calorie)
          ? Math.round((calorie * dist) / distanceM)
          : 0,
      isPause: false,
    };
    stepPoints.push(basePt);

    let lat = rawLat;
    let lon = rawLon;
    if (coordSys === "WGS84") {
      const gcj = wgs2gcj(rawLat, rawLon);
      lat = gcj.lat;
      lon = gcj.lng;
    }

    const cadenceSpm = Number(s.cadence_spm);
    const stanceMs = Number(s.stance_time_ms);
    const hasStance = Number.isFinite(stanceMs) && stanceMs > 0;
    const hasCadence = Number.isFinite(cadenceSpm) && cadenceSpm > 0;
    const stepPeriodMs = hasCadence ? 60000 / cadenceSpm : 0;
    const flightTimeMs =
      hasStance && stepPeriodMs > 0 ? Math.max(0, Math.round(stepPeriodMs - stanceMs)) : null;
    const avgSpeedMs = elapsed > 0 ? dist / elapsed : 0;
    const strideLen =
      hasCadence && avgSpeedMs > 0 ? Number((avgSpeedMs / (cadenceSpm / 60)).toFixed(2)) : null;
    const roundedStance = hasStance ? Math.round(stanceMs) : null;

    geoPoints.push({
      ...basePt,
      latitude: lat,
      longitude: lon,
      altitude:
        s.altitude_m !== undefined && Number.isFinite(Number(s.altitude_m))
          ? Number(s.altitude_m)
          : 0,
      pressure: 0,
      accuracyRadius: 0,
      crossKmMark: 0,
      currentPace: dist > 0 ? Math.round(elapsed / (dist / 1000)) : 0,
      locationType: 1,
      speed: elapsed > 0 ? Number(((dist * 3.6) / elapsed).toFixed(4)) : 0,
      flags: null,
      isStepPoint: false,
      verticalAccuracy: 0,
      processLabel: 0,
      bearing: 0,
      ctuh: roundedStance,
      ctud: roundedStance,
      ctdh: roundedStance,
      ctdd: roundedStance,
      sr: hasCadence ? Math.round(cadenceSpm) : null,
      sa: strideLen,
      hs: null,
      gctd: roundedStance,
      gctt: flightTimeMs,
      ss: null,
      stepPoint: false,
      pause: false,
    });
  }

  for (let i = 1; i < geoPoints.length; i++) {
    const a = geoPoints[i - 1];
    const b = geoPoints[i];
    const dt = b.currentTotalDuration - a.currentTotalDuration;
    const dd = b.currentTotalDistance - a.currentTotalDistance;
    if (dt > 0 && dd > 0) {
      b.currentPace = Math.round(dt / (dd / 1000));
      b.speed = Number((dd / 3.6 / dt).toFixed(4));
    }
  }
  if (geoPoints.length > 1) {
    geoPoints[0].currentPace = geoPoints[1].currentPace;
    geoPoints[0].speed = geoPoints[1].speed;
  }

  const crossKmPoints = [];
  let lastKm = 0;
  let prevKmT = 0;
  let prevKmD = 0;
  let lastKmIdx = 0;
  let prevKmSteps = 0;
  for (let k = 0; k < geoPoints.length; k++) {
    const kp = geoPoints[k];
    const km = Math.floor(kp.currentTotalDistance / 1000);
    if (km > lastKm) {
      const segT = kp.currentTotalDuration - prevKmT;
      const segD = kp.currentTotalDistance - prevKmD;
      kp.crossKmMark = km;
      kp.kmNO = km;
      kp.kmPace = segD > 0 ? Math.round(segT / (segD / 1000)) : 0;
      kp.totalDistance = Math.round(kp.currentTotalDistance);
      kp.totalDuration = Math.round(kp.currentTotalDuration);
      kp.totalSteps = Math.round(kp.currentTotalSteps);
      kp.totalCalories = Math.round(kp.currentTotalCalories);
      kp.averagePointsNum = k - lastKmIdx;
      lastKmIdx = k;
      kp.stepFrequency = segT > 0 ? Math.round((kp.currentTotalSteps - prevKmSteps) / (segT / 60)) : 0;

      let hrSum = 0;
      let hrN = 0;
      for (const s of samples) {
        if (
          typeof s.elapsed_s === "number" &&
          s.elapsed_s > prevKmT &&
          s.elapsed_s <= kp.currentTotalDuration &&
          typeof s.heart_rate === "number" &&
          s.heart_rate > 0
        ) {
          hrSum += s.heart_rate;
          hrN++;
        }
      }
      kp.averageHeartRate = hrN > 0 ? Math.round(hrSum / hrN) : 0;
      prevKmSteps = kp.currentTotalSteps;
      crossKmPoints.push(kp);
      lastKm = km;
      prevKmT = kp.currentTotalDuration;
      prevKmD = kp.currentTotalDistance;
    }
  }

  const lastSample = samples[samples.length - 1];
  if (
    Math.abs(lastSample.elapsed_s - durationSec) > 1e-6 ||
    Math.abs(lastSample.cumulative_distance_m - distanceM) > 1e-6 ||
    lastSample.cumulative_steps !== totalSteps
  ) {
    throw new Error("终点累计时间、距离和步数必须等于活动总量");
  }

  if (endMs > geoPoints[geoPoints.length - 1].unixTimestamp) {
    for (const list of [geoPoints, stepPoints]) {
      const tail = list[list.length - 1];
      const pausePt = {
        ...tail,
        timestamp: tail.timestamp + 1,
        unixTimestamp: tail.unixTimestamp + 1,
        isPause: true,
      };
      list.push(pausePt);
      if (pausePt.unixTimestamp < endMs) {
        list.push({
          ...pausePt,
          timestamp: endMs - startMs,
          unixTimestamp: endMs,
        });
      }
    }
  }

  const payload = {
    userID: userId,
    startTime: startMs,
    endTime: endMs,
    distance: distanceM,
    duration: durationSec,
    totalSteps,
    averageStepFrequency: (totalSteps * 60) / durationSec,
    trainType: "run",
    type: "run",
    subtype: "normal",
    dataType: "outdoorRunning",
    timezone,
    clientVersion: "9.1.80",
    trainingSource: "RunningHelper",
    privacy: false,
    geoPoints: compressed(geoPoints, true),
    stepPoints: compressed(stepPoints),
    crossKmPoints,
    specialDistancePoints: [],
    flags: [421, 95043, 90, 90, 90],
    constantVersion: "130.40",
    vendor: {
      source: "keep",
      manufacturer: "keep",
      genre: "App",
      deviceModel: "Keep App",
      vendorRecordId: null,
    },
    distanceSample: compressed([]),
    calorieSample: compressed([]),
    actionSample: compressed([]),
    stepLengthAndFrequency: compressed([]),
  };

  if (calorie !== undefined && calorie !== null && Number.isFinite(calorie)) {
    payload.calorie = calorie;
  }

  if (
    activity.ascent_m !== undefined &&
    activity.ascent_m !== null &&
    Number.isFinite(Number(activity.ascent_m))
  ) {
    payload.accumulativeUpliftedHeight = Number(activity.ascent_m);
  } else if (distanceM > 0) {
    let seed = 7;
    for (const pt of samples.slice(0, 5)) {
      seed =
        (seed * 31 + Math.round(Number(pt.lat) * 10000) + Math.round(Number(pt.lon) * 10000)) %
        2147483647;
    }
    seed = (seed * 31 + Math.round(distanceM)) % 2147483647;
    const frac = (seed % 10000) / 10000;
    payload.accumulativeUpliftedHeight = Math.max(
      1,
      Math.round((distanceM / 1000) * 10 * (0.5 + frac * 1.5))
    );
  }

  const hrList = [];
  for (const s of samples) {
    const hr = Number(s.heart_rate);
    if (!Number.isFinite(hr) || hr <= 0) continue;
    const tAxis = Math.round(Number(s.elapsed_s) * 10);
    if (hrList.length === 0) {
      hrList.push({ beatsPerMinute: Math.round(hr) });
    } else {
      const prev = hrList[hrList.length - 1];
      const prevAxis = prev.timeAxis !== undefined ? prev.timeAxis : 0;
      if (tAxis !== prevAxis) {
        hrList.push({
          timestamp: tAxis,
          timeAxis: tAxis,
          beatsPerMinute: Math.round(hr),
        });
      }
    }
  }
  if (hrList.length > 0) {
    payload.heartRate = { heartRates: compressed(hrList) };
  }

  return payload;
}

export function fitToActivity(fitBuffer) {
  const decoder = new Decoder(Stream.fromBuffer(fitBuffer));
  const { messages, errors } = decoder.read({ mergeHeartRates: true });
  if (errors && errors.length > 0 && (!messages.recordMesgs || messages.recordMesgs.length === 0)) {
    const firstErr = errors[0];
    throw new Error(`FIT 解码失败：${(firstErr && firstErr.message) || "未知错误"}`);
  }

  const records = messages.recordMesgs || [];
  if (records.length < 2) {
    throw new Error("FIT 文件轨迹点不足（至少需要起点和终点）");
  }

  const startMs = new Date(records[0].timestamp).getTime();
  const samples = [];
  let accSteps = 0;
  let cadenceIntegral = 0;

  for (const rec of records) {
    const tsMs = new Date(rec.timestamp).getTime();
    if (!Number.isFinite(tsMs)) throw new Error("FIT 记录时间戳无效");
    const elapsed = (tsMs - startMs) / 1000;
    if (elapsed < 0) continue;
    if (rec.positionLat === undefined || rec.positionLong === undefined) continue;
    if (samples.length > 0 && elapsed <= samples[samples.length - 1].elapsed_s) continue;

    const lat = (rec.positionLat * 180) / SEMICIRCLES;
    const lon = (rec.positionLong * 180) / SEMICIRCLES;
    const dist = rec.distance !== undefined ? Number(rec.distance) : 0;

    let cumSteps = rec.totalCycles;
    if (cumSteps === undefined) {
      const cad =
        rec.cadence !== undefined ? Number(rec.cadence) * 2 : Number(rec.runningCadence || 0);
      const dt = samples.length > 0 ? elapsed - samples[samples.length - 1].elapsed_s : 0;
      accSteps += dt * (cad / 60);
      cumSteps = Math.round(accSteps);
    }

    const cadenceSpm =
      rec.cadence !== undefined
        ? Number(rec.cadence) * 2
        : rec.runningCadence !== undefined
          ? Number(rec.runningCadence)
          : undefined;

    samples.push({
      elapsed_s: elapsed,
      lat,
      lon,
      cumulative_distance_m: dist,
      cumulative_steps: cumSteps,
      altitude_m:
        rec.enhancedAltitude !== undefined
          ? Number(rec.enhancedAltitude)
          : rec.altitude !== undefined
            ? Number(rec.altitude)
            : undefined,
      heart_rate: rec.heartRate !== undefined ? Number(rec.heartRate) : undefined,
      power_w: rec.power !== undefined ? Number(rec.power) : undefined,
      stance_time_ms: rec.stanceTime !== undefined ? Number(rec.stanceTime) : undefined,
      vertical_oscillation_mm:
        rec.verticalOscillation !== undefined ? Number(rec.verticalOscillation) : undefined,
      cadence_spm: cadenceSpm,
    });

    const cur = samples[samples.length - 1];
    const prev = samples.length > 1 ? samples[samples.length - 2] : null;
    if (prev && Number.isFinite(cur.cadence_spm) && cur.cadence_spm > 0) {
      cadenceIntegral += (cur.cadence_spm / 60) * (cur.elapsed_s - prev.elapsed_s);
    }
  }

  if (samples.length < 2) {
    throw new Error("FIT 文件缺少有效 GPS 坐标点");
  }

  // Auto-correct double-counted cadence when FIT already stored full SPM
  let cadSum = 0;
  let strideSum = 0;
  let cadCount = 0;
  for (let i = 1; i < samples.length; i++) {
    const cad = Number(samples[i].cadence_spm);
    if (!Number.isFinite(cad) || cad <= 0) continue;
    const dt = samples[i].elapsed_s - samples[i - 1].elapsed_s;
    const dd = samples[i].cumulative_distance_m - samples[i - 1].cumulative_distance_m;
    if (dt <= 0 || dd <= 0) continue;
    cadSum += cad;
    strideSum += dd / dt / (cad / 60);
    cadCount++;
  }
  if (cadCount > 0) {
    const avgCad = cadSum / cadCount;
    const avgStride = strideSum / cadCount;
    if (avgCad > 220 && avgStride < 0.62) {
      for (const s of samples) {
        if (Number.isFinite(s.cadence_spm)) s.cadence_spm /= 2;
      }
      cadenceIntegral /= 2;
    }
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  if (first.elapsed_s !== 0) throw new Error("FIT 起点时间应为 0");
  if (first.cumulative_distance_m !== 0) {
    const d0 = first.cumulative_distance_m;
    for (const s of samples) s.cumulative_distance_m = Math.max(0, s.cumulative_distance_m - d0);
  }
  if (first.cumulative_steps !== 0) {
    const s0 = first.cumulative_steps;
    for (const s of samples) s.cumulative_steps = Math.max(0, s.cumulative_steps - s0);
  }

  if (cadenceIntegral > 0) {
    const reportedSteps = last.cumulative_steps;
    const ratio = reportedSteps > 0 ? reportedSteps / cadenceIntegral : 0;
    if (!(ratio >= 0.85 && ratio <= 1.18)) {
      const targetSteps = Math.round(cadenceIntegral);
      const weights = [];
      let totalWeight = 0;
      for (let i = 0; i < samples.length; i++) {
        const dt = i > 0 ? samples[i].elapsed_s - samples[i - 1].elapsed_s : 0;
        const cad = Number(samples[i].cadence_spm);
        const w = Number.isFinite(cad) && cad > 0 && dt > 0 ? cad * dt : 0;
        weights.push(w);
        totalWeight += w;
      }
      if (totalWeight > 0) {
        let accW = 0;
        samples[0].cumulative_steps = 0;
        for (let i = 1; i < samples.length; i++) {
          accW += weights[i];
          samples[i].cumulative_steps = Math.round((accW / totalWeight) * targetSteps);
        }
        samples[samples.length - 1].cumulative_steps = targetSteps;
      }
    }
  }

  if (last.elapsed_s <= 0 || last.cumulative_distance_m <= 0) {
    throw new Error("FIT 距离或时长无效");
  }

  const session = (messages.sessionMesgs && messages.sessionMesgs[0]) || null;
  const rawAscent =
    session && session.totalAscent !== undefined ? Number(session.totalAscent) : undefined;
  const ascentM = Number.isFinite(rawAscent) && rawAscent > 0 ? rawAscent : undefined;

  return {
    started_at: new Date(startMs).toISOString(),
    duration_s: last.elapsed_s,
    distance_m: last.cumulative_distance_m,
    total_steps: last.cumulative_steps,
    coordinate_system: "WGS84",
    display_timezone: "Asia/Shanghai",
    samples,
    ascent_m: ascentM,
  };
}
