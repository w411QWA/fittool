import { Capacitor, registerPlugin } from "@capacitor/core";
import { callRust } from "./wasm-bridge.js";

const FitToolNative = registerPlugin("FitToolNative");
const IS_NATIVE = Capacitor.isNativePlatform();
const PLATFORM = Capacitor.getPlatform();
const APP_VERSION =
  PLATFORM === "ios"
    ? "3.20.80-ios-rust"
    : PLATFORM === "android"
      ? "3.20.80-android-rust"
      : "3.20.80-pwa-rust";

const KEEP_BASE_URL = "https://api.gotokeep.com";
const KEEP_ENCRYPT_VERSION = "20240725.2";
const CODOON_HOST = "https://api.codoon.com";
const KEEP_TPL_STORE_KEY = "ft_keep_templates_v1";
const CODOON_AUTH_STORE_KEY = "ft_codoon_auth_v2";
const RECENT_FITS_KEY = "ft_recent_generated_fits_v1";

const rawFetch = globalThis.fetch.bind(globalThis);
const UPLOAD_JOBS = new Map();
const SMS_SENT_AT = new Map();
let smsCooldownUntil = 0;

// ---------- Base64 helpers (no Node Buffer polyfill needed) ----------
function bytesToBase64(u8) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < u8.length; i += chunk) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  const clean = String(b64).replace(/^data:[^,]*,/, "").trim();
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function bodyToBase64(body) {
  if (body instanceof Uint8Array) return bytesToBase64(body);
  if (ArrayBuffer.isView(body)) {
    return bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
  }
  if (body instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(body));
  if (typeof URLSearchParams !== "undefined" && body instanceof URLSearchParams) {
    return bytesToBase64(new TextEncoder().encode(body.toString()));
  }
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return bytesToBase64(new Uint8Array(await body.arrayBuffer()));
  }
  if (typeof body === "string") return bytesToBase64(new TextEncoder().encode(body));
  return "";
}

// ---------- External HTTP via NativeBridge (zero CORS, real headers, timeout) ----------
async function externalFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input && input.url ? input.url : String(input);
  const timeoutMs = Number(init.timeoutMs) || 25000;

  if (!IS_NATIVE) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const callerSig = init && init.signal;
    const onCallerAbort = () => ac.abort();
    if (callerSig) {
      if (callerSig.aborted) ac.abort();
      else callerSig.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      return await rawFetch(input, { ...init, signal: ac.signal });
    } finally {
      clearTimeout(timer);
      if (callerSig) callerSig.removeEventListener("abort", onCallerAbort);
    }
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
    bodyBase64 = await bodyToBase64(init.body);
  }

  const res = await FitToolNative.httpRequest({
    url,
    method,
    headers,
    bodyBase64,
    timeoutMs,
  });

  const rawStatus = Number(res.status);
  const status = Number.isFinite(rawStatus) && rawStatus > 0 ? rawStatus : 0;
  const respBytes = base64ToBytes(res.bodyBase64 || "");
  const respHeaders = new Headers(res.headers || {});
  const textDec = new TextDecoder();

  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: res.statusText || "",
    headers: respHeaders,
    url: res.url || url,
    async text() {
      return textDec.decode(respBytes);
    },
    async json() {
      return JSON.parse(textDec.decode(respBytes));
    },
    async arrayBuffer() {
      return respBytes.buffer.slice(respBytes.byteOffset, respBytes.byteOffset + respBytes.byteLength);
    },
    async blob() {
      return new Blob([respBytes], {
        type: respHeaders.get("content-type") || "application/octet-stream",
      });
    },
  };
}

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

function rememberGeneratedFit(fileName, fitBase64) {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT_FITS_KEY) || "[]");
    const next = [
      { name: fileName, data: fitBase64, time: Date.now() },
      ...list.filter((x) => x.name !== fileName),
    ].slice(0, 3);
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

function normalizePhone(raw) {
  const digits = String(raw || "").replace(/[^\d]/g, "");
  if (digits.length === 11 && digits.startsWith("1")) return digits;
  if (digits.length > 11 && digits.startsWith("86")) return digits.slice(2);
  return String(raw || "").trim();
}

function updateUploadJob(jobId, patch) {
  if (!jobId) return;
  const prev = UPLOAD_JOBS.get(jobId) || { total: 0, done: 0, name: "", updatedAt: Date.now() };
  UPLOAD_JOBS.set(jobId, { ...prev, ...patch, updatedAt: Date.now() });
}

// ---------- Keep Client (Crypto/Payload via Rust WASM, HTTP via NativeBridge) ----------
class WasmKeepClient {
  constructor(identity, token = "", uid = "") {
    this.identity = identity;
    this.token = String(token || "").replace(/^Bearer\s+/i, "").trim();
    this.uid = uid;
    this.deviceId = "";
  }

  async init() {
    const { deviceId } = await callRust("keep_device_id", { identity: this.identity });
    this.deviceId = deviceId;
    if (this.token && !this.uid) {
      const claims = await callRust("keep_token_claims", { token: this.token });
      this.uid = claims.uid;
    }
    return this;
  }

  async request(method, endpoint, { params, body, encrypted = false, authenticated = true } = {}) {
    if (!this.deviceId) await this.init();
    const headers = {
      "User-Agent": "Keep/9.1.80 (RunningHelper Desktop)",
      "x-version-name": "9.1.80",
      "x-version-code": "50178",
      "x-os": "Android",
      "x-app-platform": "keepapp",
      "x-locale": "zh-Hans-CN",
      "x-keep-timezone": "Asia/Shanghai",
      "x-is-guest": "N",
      "x-encrypt-code": KEEP_ENCRYPT_VERSION,
      "x-device-id": this.deviceId,
      "x-timestamp": String(Date.now()),
    };

    if (authenticated) {
      if (!this.token) throw new Error("请先登录 Keep");
      const claims = await callRust("keep_token_claims", { token: this.token });
      const exp = Number(claims.exp || 0);
      if (!exp || exp <= Date.now() / 1000) {
        throw new Error("Keep 会话已过期，请重新登录");
      }
      headers.Authorization = `Bearer ${this.token}`;
    }

    const url = new URL(endpoint, KEEP_BASE_URL);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    const urlStr = url.toString();

    let payloadStr = undefined;
    if (body !== undefined && body !== null) {
      let jsonStr = JSON.stringify(body);
      if (encrypted) {
        const enc = await callRust("keep_enigma_encrypt", {
          token: this.token,
          plaintext: jsonStr,
          url: urlStr,
        });
        jsonStr = enc.bodyJson;
        headers["x-encrypt-code"] = KEEP_ENCRYPT_VERSION;
        headers["x-sign"] = enc.sign;
      } else if (method.toUpperCase() === "POST") {
        const { sign } = await callRust("keep_legacy_sign", { url: urlStr, body: jsonStr });
        headers.sign = sign;
      }
      payloadStr = jsonStr;
      headers["Content-Type"] = "application/json; charset=UTF-8";
    }

    let resp;
    try {
      resp = await externalFetch(urlStr, {
        method,
        headers,
        body: payloadStr,
        timeoutMs: 30000,
      });
    } catch {
      throw new Error("无法连接 Keep，请检查网络");
    }

    const text = await resp.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(`Keep 返回了非 JSON 响应（HTTP ${resp.status}）`);
    }

    const errCode = String(json.errorCode ?? "");
    const msg = String(json.text || json.message || "Keep 未接受本次请求").slice(0, 240);
    if (resp.status === 401 || errCode === "100010" || errCode === "100020") throw new Error(msg);
    if (resp.status === 429) throw new Error("Keep 限制了请求频率，请稍后再试");
    if (resp.status >= 500) throw new Error("Keep 服务暂时异常，请先核验结果；程序不会自动重发");
    if (endpoint === "/account/v3/login/sms" && errCode === "100008") {
      throw new Error(`Keep 拒绝了本次验证码登录（100008）：${msg}`);
    }
    if (resp.status < 200 || resp.status >= 300 || json.ok !== true) {
      throw new Error(msg);
    }

    if (json.enkzip) {
      const { plaintext } = await callRust("keep_enigma_decrypt", {
        token: this.token,
        envelope: json.enkzip,
      });
      json.data = JSON.parse(plaintext);
    } else if (typeof json.data === "string" && json.data) {
      const { plaintext } = await callRust("keep_cbc_decrypt", { data: json.data });
      json.data = JSON.parse(plaintext);
    }
    return json;
  }

  async getRecordsRaw() {
    return this.request("GET", "/pd/v3/stats/detail", {
      params: { dateUnit: "all", type: "running", lastDate: 0 },
    });
  }

  async adoptLogin(resp) {
    const token = resp?.data?.token;
    if (!token) throw new Error("Keep 登录未返回 Token");
    const claims = await callRust("keep_token_claims", { token });
    this.token = token;
    this.uid = claims.uid;
    await this.getRecordsRaw();
    const profile = await this.request("GET", `/account/v2/userBriefInfo/${this.uid}`);
    if (!profile.data || profile.data.id !== this.uid) {
      throw new Error("Keep 查询返回的用户身份不一致");
    }
    return { token, uid: this.uid };
  }

  async fetchImportRecords() {
    const resp = await this.getRecordsRaw();
    const out = [];
    for (const g of resp?.data?.records || []) {
      for (const log of g?.logs || []) {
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

  async fetchServerStarts() {
    const resp = await this.getRecordsRaw();
    const list = [];
    for (const g of resp?.data?.records || []) {
      for (const log of g?.logs || []) {
        const st = log?.stats?.startTime;
        if (st) list.push(Number(st));
      }
    }
    return list;
  }

  async convertRecord(logId, shiftSeconds = 30) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(String(logId))) {
      throw new Error("请输入有效的 Keep 记录 ID（logId）");
    }
    const resp = await this.request("GET", `/pd/v3/runninglog/${logId}`);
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
    for (const k of ["user", "id", "shareImg", "region"]) delete data[k];
    return data;
  }

  async uploadPayload(payload) {
    const resp = await this.request("POST", "/pd/v5/sportlog", {
      body: payload,
      encrypted: true,
    });
    return Boolean(resp.ok);
  }
}

async function createKeepClientFromToken(rawToken) {
  const tok = String(rawToken || "").replace(/^Bearer\s+/i, "").trim();
  let claims;
  try {
    claims = await callRust("keep_token_claims", { token: tok });
  } catch {
    throw new Error("Keep 会话无效，请粘贴正确的 JWT Token（可在「账号」页登录获取）");
  }
  return new WasmKeepClient(claims.uid, tok, claims.uid).init();
}

function readAllTemplates() {
  try {
    return JSON.parse(localStorage.getItem(KEEP_TPL_STORE_KEY) || "{}");
  } catch {
    return {};
  }
}
function writeAllTemplates(obj) {
  try {
    localStorage.setItem(KEEP_TPL_STORE_KEY, JSON.stringify(obj));
  } catch {
    // ignore quota
  }
}

async function handleKeepApi(subPath, searchParams, body) {
  try {
    if (subPath === "/upload_progress") {
      const jobId = String(searchParams.get("jobId") || "").trim();
      if (!jobId || !UPLOAD_JOBS.has(jobId)) return jsonResponse({ ok: false });
      const st = UPLOAD_JOBS.get(jobId);
      return jsonResponse({
        ok: true,
        total: st.total,
        done: st.done,
        name: st.name || "",
        phase: st.phase || "",
      });
    }

    if (subPath === "/login_pwd") {
      const phone = String(body.phone || "").trim();
      const password = String(body.password || "");
      if (!phone || !password) return jsonResponse({ ok: false, msg: "请输入手机号和密码" });
      const client = await new WasmKeepClient(phone).init();
      const payload = phone.includes("@")
        ? { email: phone, password }
        : {
            mobile: normalizePhone(phone),
            countryCode: "86",
            password,
            androidId: client.deviceId,
            oaid: "",
          };
      const encBody = await callRust("keep_login_body", payload);
      const resp = await client.request("POST", "/account/v4/login/password", {
        body: encBody,
        authenticated: false,
      });
      const session = await client.adoptLogin(resp);
      return jsonResponse({ ok: true, token: session.token, uid: session.uid });
    }

    if (subPath === "/send_sms") {
      const phone = String(body.phone || "").trim();
      if (!phone) return jsonResponse({ ok: false, msg: "请输入手机号" });
      if (Date.now() < smsCooldownUntil) {
        return jsonResponse({ ok: false, msg: "请等待 60 秒后再请求 Keep 验证码" });
      }
      const normalized = normalizePhone(phone);
      const client = await new WasmKeepClient(normalized).init();
      const encBody = await callRust("keep_login_body", {
        countryCode: "86",
        mobile: normalized,
        countryName: "CHN",
        time: String(Date.now()),
        type: "registerLogin",
      });
      await client.request("POST", "/account/v2/sms", { body: encBody, authenticated: false });
      smsCooldownUntil = Date.now() + 60000;
      SMS_SENT_AT.set(normalized, Date.now());
      return jsonResponse({ ok: true });
    }

    if (subPath === "/login_sms") {
      const phone = String(body.phone || "").trim();
      const code = String(body.code || "").trim();
      if (!phone || !code) return jsonResponse({ ok: false, msg: "请输入手机号和验证码" });
      const normalized = normalizePhone(phone);
      const sentAt = SMS_SENT_AT.get(normalized);
      if (!sentAt || Date.now() - sentAt > 600000) {
        return jsonResponse({ ok: false, msg: "请先获取验证码（该手机号需先在当前窗口点「发送验证码」）" });
      }
      const client = await new WasmKeepClient(normalized).init();
      const resp = await client.request("POST", "/account/v3/login/sms", {
        body: {
          androidId: client.deviceId,
          captcha: code,
          countryCode: "86",
          countryName: "CHN",
          mobile: normalized,
          type: "login",
        },
        authenticated: false,
      });
      SMS_SENT_AT.delete(normalized);
      const session = await client.adoptLogin(resp);
      return jsonResponse({ ok: true, token: session.token, uid: session.uid });
    }

    if (subPath === "/get_records") {
      if (!body.token) return jsonResponse({ ok: false, msg: "缺少 Token" });
      const client = await createKeepClientFromToken(body.token);
      const records = await client.fetchImportRecords();
      return jsonResponse({ ok: true, records });
    }

    if (subPath === "/batch_convert") {
      const { token, log_ids = [], shift_seconds = 30 } = body;
      if (!token) return jsonResponse({ ok: false, msg: "缺少 Token" });
      if (!Array.isArray(log_ids) || !log_ids.length) {
        return jsonResponse({ ok: false, msg: "请先选择要转换的记录" });
      }
      const client = await createKeepClientFromToken(token);
      let success = 0;
      const failedIds = [];
      for (const id of log_ids) {
        try {
          const payload = await client.convertRecord(String(id), Math.max(30, Number(shift_seconds) || 30));
          if (await client.uploadPayload(payload)) success++;
          else failedIds.push(id);
        } catch {
          failedIds.push(id);
        }
      }
      return jsonResponse({ ok: true, success, failed: failedIds.length, failedIds });
    }

    if (subPath === "/delete_records") {
      const { token, log_ids = [] } = body;
      if (!token) return jsonResponse({ ok: false, msg: "缺少 Token" });
      if (!Array.isArray(log_ids) || !log_ids.length) {
        return jsonResponse({ ok: false, msg: "请先选择要删除的记录" });
      }
      const client = await createKeepClientFromToken(token);
      const deleted = [];
      const failed = [];
      for (const id of log_ids) {
        const cleanId = String(id || "").trim();
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanId)) {
          failed.push(cleanId);
          continue;
        }
        try {
          const resp = await client.request("PUT", `/pd/v3/runninglog/${encodeURIComponent(cleanId)}/stage`);
          if (resp && resp.ok === true) deleted.push(cleanId);
          else failed.push(cleanId);
        } catch {
          failed.push(cleanId);
        }
      }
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
      const client = await createKeepClientFromToken(token);
      const store = readAllTemplates();
      store[client.uid] = store[client.uid] || {};
      let count = 0;
      for (const id of log_ids) {
        try {
          store[client.uid][String(id)] = await client.convertRecord(String(id), 0);
          count++;
        } catch {
          // ignore
        }
      }
      writeAllTemplates(store);
      return jsonResponse({ ok: true, count });
    }

    if (subPath === "/upload_template_to_client") {
      const { client_token, src_token } = body;
      if (!client_token) return jsonResponse({ ok: false, msg: "缺少客户 Token" });
      if (!src_token) return jsonResponse({ ok: false, msg: "缺少源账号 Token" });
      const srcClient = await createKeepClientFromToken(src_token);
      const targetClient = await createKeepClientFromToken(client_token);
      const store = readAllTemplates();
      const bucket = store[srcClient.uid] || {};
      const entries = Object.values(bucket);
      let count = 0;
      for (const tpl of entries) {
        try {
          if (await targetClient.uploadPayload(tpl)) count++;
        } catch {
          // ignore
        }
      }
      return jsonResponse({ ok: true, count, total: entries.length });
    }

    if (subPath === "/upload_fit") {
      const { client_token, files = [], jobId = "" } = body;
      const jid = String(jobId || "").trim();
      if (!client_token) return jsonResponse({ ok: false, msg: "缺少客户 Token" });
      if (!Array.isArray(files) || !files.length) {
        return jsonResponse({ ok: false, msg: "请先选择 FIT 或 ZIP 文件" });
      }
      const parsedFiles = [];
      const results = [];
      let totalFits = 0;

      for (const f of files) {
        const name = String(f.name || "unnamed");
        try {
          const dataB64 = String(f.data || "").replace(/^data:[^,]*,/, "").trim();
          if (!dataB64) throw new Error("文件内容为空（0 字节）");
          const lower = name.toLowerCase();
          const fitBufs = [];
          if (lower.endsWith(".zip")) {
            const { entries } = await callRust("zip_unzip", { zipBase64: dataB64 });
            for (const e of entries || []) {
              if (e.name.toLowerCase().endsWith(".fit")) {
                fitBufs.push({ name: e.name, dataBase64: e.dataBase64 });
              }
            }
            if (!fitBufs.length) throw new Error("ZIP 中未找到 .fit 文件");
          } else if (lower.endsWith(".fit")) {
            fitBufs.push({ name, dataBase64: dataB64 });
          } else {
            throw new Error("仅支持 .fit 或 .zip 文件");
          }
          totalFits += fitBufs.length;
          parsedFiles.push({ name, fitBufs });
        } catch (err) {
          results.push({ name, ok: false, msg: (err && err.message) || "解析失败" });
        }
      }

      try {
        updateUploadJob(jid, { total: totalFits, done: 0, name: "解析完成，开始上传", phase: "upload" });
        const client = await createKeepClientFromToken(client_token);
        const uploadedEntries = [];
        let doneFits = 0;

        for (const item of parsedFiles) {
          let uploaded = 0;
          const starts = [];
          let itemErr = null;
          for (const fit of item.fitBufs) {
            updateUploadJob(jid, { total: totalFits, done: doneFits, name: fit.name, phase: "upload" });
            try {
              const { payload, startTime } = await callRust("keep_fit_to_payload", {
                fitBase64: fit.dataBase64,
                uid: client.uid,
              });
              const ok = await client.uploadPayload(payload);
              doneFits++;
              updateUploadJob(jid, { total: totalFits, done: doneFits, name: fit.name, phase: "upload" });
              if (!ok) continue;
              const startNum = Number(startTime);
              uploadedEntries.push({ fit: fit.name, start: startNum, payload });
              starts.push({ fit: fit.name, start: startNum, payload });
              uploaded++;
            } catch (err) {
              doneFits++;
              updateUploadJob(jid, { total: totalFits, done: doneFits, name: fit.name, phase: "upload" });
              itemErr = (err && err.message) || "上传失败";
              break;
            }
          }
          if (itemErr) {
            results.push({
              name: item.name,
              ok: false,
              uploaded,
              fits: item.fitBufs.length,
              starts: starts.map((s) => ({ fit: s.fit, start: s.start })),
              _payloads: starts,
              skipped: [],
              msg: uploaded > 0 ? `已上传 ${uploaded}/${item.fitBufs.length} 条后中断：${itemErr}` : itemErr,
            });
          } else {
            results.push({
              name: item.name,
              ok: uploaded > 0,
              uploaded,
              fits: item.fitBufs.length,
              starts: starts.map((s) => ({ fit: s.fit, start: s.start })),
              _payloads: starts,
              skipped: [],
              msg: uploaded === 0 ? "Keep 未受理（可能限流），可稍后补传" : undefined,
            });
          }
        }

        // 2-second delayed verification + auto-retry (now matching desktop!)
        let autoRetried = 0;
        let verifyUnknown = false;
        if (uploadedEntries.length > 0) {
          updateUploadJob(jid, { total: totalFits, done: totalFits, name: "等待 2 秒回查 Keep 账号记录…", phase: "verify" });
          await new Promise((r) => setTimeout(r, 2000));
          let serverStarts = null;
          try {
            serverStarts = await client.fetchServerStarts();
          } catch {
            verifyUnknown = true;
          }
          if (serverStarts) {
            const missing = [];
            for (const r of results) {
              for (const s of r._payloads || []) {
                if (!serverStarts.some((t) => Math.abs(t - s.start) <= 5000)) missing.push(s);
              }
            }
            if (missing.length > 0) {
              updateUploadJob(jid, {
                total: totalFits,
                done: totalFits,
                name: `自动原样补传 ${missing.length} 条未查到的记录…`,
                phase: "retry",
              });
              for (const m of missing) {
                try {
                  if (await client.uploadPayload(m.payload)) autoRetried++;
                } catch {
                  // ignore
                }
              }
              await new Promise((r) => setTimeout(r, 2000));
              try {
                serverStarts = await client.fetchServerStarts();
              } catch {
                verifyUnknown = true;
              }
            }
            if (!verifyUnknown && serverStarts) {
              for (const r of results) {
                if (!r.starts || !r.starts.length) continue;
                const verified = r.starts.filter((s) =>
                  serverStarts.some((t) => Math.abs(t - s.start) <= 5000)
                ).length;
                r.verified = verified;
                if (verified < r.starts.length) {
                  r.verifyFailed = true;
                  r.msg =
                    verified === 0
                      ? "重复导入后账号里仍查不到，请到 Keep 核对"
                      : `只查到 ${verified}/${r.starts.length} 条，其余请核对后补传`;
                }
              }
            }
          }
        }

        for (const r of results) delete r._payloads;
        const success = results.reduce(
          (acc, r) => acc + (r.ok ? (Array.isArray(r.starts) ? r.starts.length : r.uploaded || 0) : 0),
          0
        );
        const failed = results.filter((r) => !r.ok).length;
        return jsonResponse({
          ok: true,
          received: totalFits,
          success,
          failed,
          autoRetried,
          verifyUnknown,
          results,
        });
      } finally {
        if (jid) setTimeout(() => UPLOAD_JOBS.delete(jid), 30000);
      }
    }

    return jsonResponse({ ok: false, msg: `未知 Keep 接口: ${subPath}` }, 404);
  } catch (err) {
    return jsonResponse({ ok: false, msg: (err && err.message) || "Keep 请求失败" });
  }
}

// ---------- Codoon Handlers (Crypto/Protobuf/Brotli/ZIP via Rust WASM, HTTP via NativeBridge) ----------
function readCodoonAuth() {
  try {
    return JSON.parse(localStorage.getItem(CODOON_AUTH_STORE_KEY) || "{}");
  } catch {
    return {};
  }
}
function writeCodoonAuth(obj) {
  try {
    localStorage.setItem(CODOON_AUTH_STORE_KEY, JSON.stringify(obj));
  } catch {
    // ignore
  }
}

function isCodoonTokenInvalid(status, json) {
  if (status === 401) return true;
  if (!json) return false;
  const str = JSON.stringify(json);
  return json.code === 1002 || json.code === "1002" || /invalid_token|token_expired/i.test(str);
}

async function codoonTokenCall(reqPayload) {
  const { url, headers } = await callRust("codoon_token_request", reqPayload);
  const resp = await externalFetch(url, { method: "GET", headers, timeoutMs: 25000 });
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
  const rawExp = Number(json.expire_in || json.expires_in || 0);
  const expiresIn =
    rawExp > 1e9 ? Math.max(0, rawExp - Math.floor(Date.now() / 1000)) : rawExp || 7200;
  return {
    token: json.access_token,
    refreshToken: json.refresh_token || "",
    uid: String(json.user_id || ""),
    expiresIn,
  };
}

async function codoonUploadZipOnce(zipBytes, token) {
  const applyBody = JSON.stringify({
    bucket: "tmp-sport-data",
    file_ext: "",
    content_type: "application/json",
    business: "sport",
  });
  const { headers: applyHdrs } = await callRust("codoon_api_headers", {
    endpoint: "/v2/cds/apply_upload_oss_signature",
    body: applyBody,
    contentType: "application/json; charset=utf-8",
    token,
  });
  const applyResp = await externalFetch(`${CODOON_HOST}/v2/cds/apply_upload_oss_signature`, {
    method: "POST",
    headers: applyHdrs,
    body: applyBody,
    timeoutMs: 25000,
  });
  const applyText = await applyResp.text();
  let applyJson;
  try {
    applyJson = JSON.parse(applyText);
  } catch {
    throw new Error(`apply 返回非 JSON：${applyText.slice(0, 120)}`);
  }
  if (isCodoonTokenInvalid(applyResp.status, applyJson)) {
    const err = new Error("CODOON_TOKEN_EXPIRED");
    err.tokenExpired = true;
    throw err;
  }
  if (!applyJson.data) {
    throw new Error(`apply 失败：${JSON.stringify(applyJson).slice(0, 160)}`);
  }

  const oss = applyJson.data;
  const ossKey = new URL(oss.upload_url).pathname.slice(1);
  const putResp = await externalFetch(oss.upload_url, {
    method: "PUT",
    headers: {
      "Content-Type": oss.content_type,
      "x-oss-date": oss.date,
      Date: oss.date,
      Authorization: oss.signature,
    },
    body: zipBytes,
    timeoutMs: 30000,
  });
  if (!putResp.ok) {
    throw new Error(`OSS PUT 失败：${putResp.status} ${(await putResp.text()).slice(0, 80)}`);
  }

  const postBody = `oss_key=${encodeURIComponent(ossKey)}`;
  const { headers: postHdrs } = await callRust("codoon_api_headers", {
    endpoint: "/api/post_sport_oss",
    body: postBody,
    contentType: "application/x-www-form-urlencoded",
    token,
  });
  const postResp = await externalFetch(`${CODOON_HOST}/api/post_sport_oss`, {
    method: "POST",
    headers: postHdrs,
    body: postBody,
    timeoutMs: 25000,
  });
  const postText = await postResp.text();
  let postJson;
  try {
    postJson = JSON.parse(postText);
  } catch {
    throw new Error(`post_sport_oss 返回非 JSON：${postText.slice(0, 120)}`);
  }
  if (isCodoonTokenInvalid(postResp.status, postJson)) {
    const err = new Error("CODOON_TOKEN_EXPIRED");
    err.tokenExpired = true;
    throw err;
  }
  return { ossKey, postJson };
}

async function handleCodoonApi(subPath, body) {
  try {
    if (subPath === "/login") {
      const auth = await codoonTokenCall({
        mode: "login",
        phone: String(body.phone || ""),
        password: String(body.password || ""),
      });
      // Security: store only refresh_token, never plaintext password
      writeCodoonAuth({
        refresh_token: auth.refreshToken,
        user_id: auth.uid,
        expire_at: Date.now() + auth.expiresIn * 1000,
      });
      return jsonResponse({
        ok: true,
        token: auth.token,
        uid: auth.uid,
        expiresIn: auth.expiresIn,
      });
    }

    if (subPath === "/upload") {
      let token = String(body.token || "").trim();
      let uid = String(body.uid || "").trim();
      const files = Array.isArray(body.files) ? body.files : [];
      if (!token) return jsonResponse({ ok: false, msg: "缺少咕咚 Token，请先登录" });
      if (!uid) return jsonResponse({ ok: false, msg: "缺少 uid，请重新登录" });
      if (!files.length) return jsonResponse({ ok: false, msg: "请先选择要上传的文件" });

      const sport = Number(body.sport) || 1;
      const cadence =
        body.cadence === "" || body.cadence == null ? 176 : Math.max(0, Number(body.cadence) || 0);
      const start = body.start ? String(body.start) : null;

      const results = [];
      let success = 0;
      let refreshedToken = null;

      for (const file of files) {
        try {
          if (!file || !file.name || !file.data) throw new Error("文件内容为空");
          if (/\.zip$/i.test(String(file.name))) {
            throw new Error("不支持 ZIP，请直接上传 .fit / .gpx / .tcx / .json");
          }
          const cleanB64 = String(file.data).replace(/^data:[^,]*,/, "").trim();
          const built = await callRust("codoon_build_package", {
            fileName: String(file.name),
            fileBase64: cleanB64,
            uid,
            sport,
            cadence,
            start,
          });
          const zipBytes = base64ToBytes(built.zipBase64);

          let uploadRes;
          try {
            uploadRes = await codoonUploadZipOnce(zipBytes, token);
          } catch (err) {
            if (err && err.tokenExpired) {
              const cached = readCodoonAuth();
              if (cached.refresh_token && cached.user_id && String(cached.user_id) === String(uid)) {
                const refreshed = await codoonTokenCall({
                  mode: "refresh",
                  refreshToken: cached.refresh_token,
                });
                token = refreshed.token;
                refreshedToken = token;
                if (refreshed.uid) uid = refreshed.uid;
                writeCodoonAuth({
                  refresh_token: refreshed.refreshToken || cached.refresh_token,
                  user_id: uid,
                  expire_at: Date.now() + refreshed.expiresIn * 1000,
                });
                uploadRes = await codoonUploadZipOnce(zipBytes, token);
              } else {
                throw new Error("咕咚 Token 已失效，请重新登录");
              }
            } else {
              throw err;
            }
          }

          const postJson = uploadRes.postJson;
          const ok = postJson && (postJson.code === 0 || postJson.status === "OK");
          if (!ok) {
            const reason =
              (postJson && (postJson.description || postJson.msg || postJson.status)) || "未知错误";
            throw new Error(`咕咚入库失败：${String(reason).slice(0, 120)}`);
          }
          const routeId = (postJson.data && postJson.data.route_id) || "";
          success++;
          results.push({
            name: String(file.name),
            ok: true,
            routeId,
            distance: built.summary.distance,
            duration: built.summary.duration,
            pace: built.summary.pace,
            points: built.summary.points,
            startText: built.summary.startText,
          });
        } catch (err) {
          results.push({ name: file && file.name, ok: false, msg: (err && err.message) || "上传失败" });
        }
      }

      const out = {
        ok: true,
        success,
        failed: results.filter((r) => !r.ok).length,
        results,
      };
      if (refreshedToken) {
        out.refreshedToken = refreshedToken;
        out.refreshedUid = uid;
      }
      return jsonResponse(out);
    }

    return jsonResponse({ ok: false, msg: `未知咕咚接口: ${subPath}` }, 404);
  } catch (err) {
    return jsonResponse({ ok: false, msg: (err && err.message) || "咕咚请求失败" });
  }
}

// ---------- In-App Local API Router ----------
export async function handleLocalApi(pathname, searchParams, method, init) {
  if (pathname === "/api/app-version") {
    return jsonResponse({ version: APP_VERSION, engine: "rust-wasm" });
  }

  if (pathname === "/api/preview" && method === "POST") {
    try {
      const body = await readJsonBody(init);
      const data = await callRust("simulate_run", body);
      return jsonResponse(data);
    } catch (err) {
      return jsonResponse({ error: (err && err.message) || "生成预览失败" }, 400);
    }
  }

  if (pathname === "/api/generate-fit" && method === "POST") {
    try {
      const body = await readJsonBody(init);
      const data = await callRust("generate_fit", body);
      const fitBytes = base64ToBytes(data.fitBase64);
      rememberGeneratedFit(data.fileName, data.fitBase64);

      return new Response(fitBytes, {
        status: 200,
        headers: {
          "Content-Type": "application/vnd.ant.fit",
          "X-Real-Distance": String(Math.round(data.totalDistanceMeters)),
          "X-Used-Laps": String(data.lapsUsed),
          "X-Duration": String(Math.round(data.totalDurationSec)),
          "X-Avg-Hr": String(data.avgHeartRate),
          "X-Avg-Cadence": String(data.avgCadence),
          "X-Ascent": String(data.totalAscent),
          "X-Avg-Power": String(data.avgPower),
          "X-Calories": String(data.calories),
          "X-File-Name": encodeURIComponent(data.fileName),
        },
      });
    } catch (err) {
      return jsonResponse({ error: (err && err.message) || "生成 FIT 失败" }, 400);
    }
  }

  if (pathname === "/api/geocode") {
    const q = String(searchParams.get("q") || "").trim();
    if (!q) return jsonResponse({ features: [] });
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
      const resp = await externalFetch(
        `https://photon.komoot.io/api/?q=${encodeURIComponent(q)}&limit=5`,
        { headers: { "User-Agent": "FitTool-Mobile/3.20.80" }, timeoutMs: 10000 }
      );
      if (!resp.ok) return jsonResponse({ features: [] });
      return jsonResponse(await resp.json());
    } catch {
      return jsonResponse({ features: [] });
    }
  }

  if (pathname.startsWith("/api/keep/")) {
    const sub = pathname.slice("/api/keep".length);
    const body = method === "GET" ? {} : await readJsonBody(init);
    return handleKeepApi(sub, searchParams, body);
  }

  if (pathname.startsWith("/api/codoon/")) {
    return handleCodoonApi(pathname.slice("/api/codoon".length), await readJsonBody(init));
  }

  return jsonResponse({ error: `未实现的本地接口: ${pathname}` }, 404);
}

// ---------- Patch globalThis.fetch ----------
globalThis.fetch = async function patchedFetch(input, init) {
  const isReqObj = typeof Request !== "undefined" && input instanceof Request;
  const urlStr = typeof input === "string" ? input : input && input.url ? input.url : String(input);
  const effectiveMethod = String((init && init.method) || (isReqObj && input.method) || "GET").toUpperCase();
  let effectiveInit = init;
  if (isReqObj && (!init || init.body === undefined) && effectiveMethod !== "GET" && effectiveMethod !== "HEAD") {
    try {
      const txt = await input.clone().text();
      effectiveInit = { ...(init || {}), method: effectiveMethod, body: txt };
    } catch {
      effectiveInit = { ...(init || {}), method: effectiveMethod };
    }
  }

  if (urlStr.startsWith("/api/")) {
    const u = new URL(urlStr, "https://localhost");
    return handleLocalApi(u.pathname, u.searchParams, effectiveMethod, effectiveInit);
  }
  if (typeof location !== "undefined" && urlStr.startsWith(location.origin + "/api/")) {
    const u = new URL(urlStr);
    return handleLocalApi(u.pathname, u.searchParams, effectiveMethod, effectiveInit);
  }
  if (/^https?:\/\//i.test(urlStr)) {
    const isSameOrigin = typeof location !== "undefined" && urlStr.startsWith(location.origin + "/");
    if (!isSameOrigin) {
      return externalFetch(urlStr, effectiveInit);
    }
  }
  return rawFetch(input, init);
};

// ---------- Native Hardware GPS Bridge ----------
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
    Object.defineProperty(navigator, "geolocation", { value: nativeGeo, configurable: true });
  } catch {
    // fallback if read-only
  }
}

// ---------- Native Blob Download + Toast/Share Bar ----------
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
          const base64 = bytesToBase64(new Uint8Array(ab));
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
  engine: "rust-wasm",
  getRecentGeneratedFits,
  showSavedToast,
};
