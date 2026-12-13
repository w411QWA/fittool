import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

// Load official @garmin/fitsdk to cross-verify Rust's pure FIT binary encoder!
const { Decoder, Stream } = await import(
  "file:///" + path.join(ROOT, "fittool-mobile/node_modules/@garmin/fitsdk/src/index.js").replace(/\\/g, "/")
);

// Independent pure Node crypto reference for Keep protocol cross-verification
const KEEP_VERSION = "20240725.2";
const KEEP_CBC_KEY = Buffer.from("56fe59;82g:d873c", "utf8");
const KEEP_CBC_IV = Buffer.from("2346892432920300", "utf8");
const KEEP_LEGACY_SALT = "V1QiLCJhbGciOiJIUzI1NiJ9";

function b64urlEncode(buf) {
  return Buffer.from(buf).toString("base64url");
}
function b64urlDecode(str) {
  return Buffer.from(str, "base64url");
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
      const strVal = vals.length === 1 ? vals[0] : JSON.stringify(vals);
      return `${k.toLowerCase()}=${urlEncodeJava(strVal)}`;
    })
    .join("&");
  return bodyStr + sortedQuery + (url.pathname || "/");
}
function refCbcDecrypt(b64) {
  const decipher = crypto.createDecipheriv("aes-128-cbc", KEEP_CBC_KEY, KEEP_CBC_IV);
  return Buffer.concat([decipher.update(Buffer.from(b64, "base64")), decipher.final()]);
}
function refLegacySign(urlStr, bodyStr) {
  const md5Hex = crypto.createHash("md5").update(requestMaterial(urlStr, bodyStr) + KEEP_LEGACY_SALT, "utf8").digest("hex");
  let sum = 0;
  for (let i = 0; i < 32; i += 8) sum += parseInt(md5Hex.slice(i, i + 8), 16);
  return md5Hex + ((sum + 266001641137) >>> 0).toString(16).padStart(8, "0");
}
class RefEnigma {
  constructor(token) {
    const parts = String(token).replace(/^Bearer\s+/, "").split(".");
    const claims = JSON.parse(b64urlDecode(parts[1]).toString("utf8"));
    const uid = claims._id || claims.uid;
    const keyHex = crypto.createHash("md5").update(uid.slice(13) + uid.slice(0, 13), "utf8").digest("hex");
    this._key = Buffer.from(keyHex, "ascii");
    this._jwtSig = parts[2];
  }
  sign(str) {
    const digest = crypto.createHash("sha256").update(Buffer.concat([this._key, Buffer.from(str, "utf8")])).digest();
    return b64urlEncode(digest) + "A";
  }
  encrypt(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this._key, iv);
    const encWithTag = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final(), cipher.getAuthTag()]);
    const ivB64 = b64urlEncode(iv);
    return [ivB64, b64urlEncode(encWithTag), this.sign(`${ivB64}cNARa${this._jwtSig}`)].join(".");
  }
  decrypt(envelope) {
    const [ivB64, dataB64, sig] = String(envelope).split(".");
    assert.equal(sig, this.sign(`${ivB64}cNARa${this._jwtSig}`));
    const raw = b64urlDecode(dataB64);
    const decipher = crypto.createDecipheriv("aes-256-gcm", this._key, b64urlDecode(ivB64));
    decipher.setAuthTag(raw.subarray(raw.length - 16));
    return Buffer.concat([decipher.update(raw.subarray(0, raw.length - 16)), decipher.final()]).toString("utf8");
  }
  requestSignature(urlStr, bodyStr) {
    return this.sign(requestMaterial(urlStr, bodyStr) + KEEP_VERSION);
  }
}
const nodeKeep = { Enigma: RefEnigma, cbcDecrypt: refCbcDecrypt, legacyRequestSignature: refLegacySign };

const wasmPath = path.join(ROOT, "fittool-mobile/src/fittool_wasm.wasm");
const wasmBytes = fs.readFileSync(wasmPath);

let memRef = null;
const { instance } = await WebAssembly.instantiate(wasmBytes, {
  env: {
    fittool_random_bytes(ptr, len) {
      const view = new Uint8Array(memRef.buffer, ptr, len);
      crypto.randomFillSync(view);
    },
    fittool_now_ms() {
      return Date.now();
    },
  },
});
memRef = instance.exports.memory;

const enc = new TextEncoder();
const dec = new TextDecoder();

function callRust(op, payload = {}) {
  const opBytes = enc.encode(op);
  const reqBytes = enc.encode(JSON.stringify(payload));
  const opPtr = instance.exports.fittool_alloc(opBytes.length);
  const reqPtr = instance.exports.fittool_alloc(reqBytes.length);
  try {
    new Uint8Array(memRef.buffer, opPtr, opBytes.length).set(opBytes);
    new Uint8Array(memRef.buffer, reqPtr, reqBytes.length).set(reqBytes);
    const packed = instance.exports.fittool_invoke(opPtr, opBytes.length, reqPtr, reqBytes.length);
    const outPtr = Number(packed >> 32n);
    const outLen = Number(packed & 0xffffffffn);
    let str;
    try {
      str = dec.decode(new Uint8Array(memRef.buffer, outPtr, outLen));
    } finally {
      instance.exports.fittool_dealloc(outPtr, outLen);
    }
    const parsed = JSON.parse(str);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.data;
  } finally {
    instance.exports.fittool_dealloc(opPtr, opBytes.length);
    instance.exports.fittool_dealloc(reqPtr, reqBytes.length);
  }
}

// 1. Cross-verify Rust FIT binary encoder against official @garmin/fitsdk Decoder
const trackPts = [
  { lat: 30.5920, lng: 114.3050 },
  { lat: 30.5930, lng: 114.3050 },
  { lat: 30.5930, lng: 114.3065 },
  { lat: 30.5920, lng: 114.3065 },
  { lat: 30.5920, lng: 114.3050 },
];

const genOn = callRust("generate_fit", {
  startTime: "2026-12-13T08:00:00.000Z",
  points: trackPts,
  paceSecondsPerKm: 360,
  hrRest: 60,
  hrMax: 180,
  lapCount: 2.3,
  weightKg: 65,
  heightCm: 175,
  ascentMeters: 22,
  avgPowerW: 250,
  paceMode: "step",
  includeHr: true,
  includeAscent: true,
  includePower: true,
  includeDynamics: true,
  randomStart: false,
});
const fitBufOn = Buffer.from(genOn.fitBase64, "base64");
const decoderOn = new Decoder(Stream.fromBuffer(fitBufOn));
assert.equal(decoderOn.checkIntegrity(), true, "Garmin SDK checkIntegrity() must pass on Rust FIT!");
const resOn = decoderOn.read();
assert.equal(resOn.errors.length, 0, "Garmin SDK decoder errors: " + JSON.stringify(resOn.errors));
assert.ok(resOn.messages.recordMesgs.length >= 8, "Should have records");
assert.equal(resOn.messages.sessionMesgs[0].totalAscent, 22);
assert.ok(resOn.messages.recordMesgs[0].heartRate > 0);
assert.ok(resOn.messages.recordMesgs[0].power > 0);
assert.ok(resOn.messages.recordMesgs[0].stanceTime > 0);
assert.equal(genOn.lapsUsed, 2.3);
console.log("[PASS] 1. Rust FIT binary verified by official @garmin/fitsdk (CRC + 0 errors + 2.3 laps + HR/Power/Dynamics/Ascent)");

// 2. Verify all optional switches OFF
const genOff = callRust("generate_fit", {
  startTime: "2026-12-13T08:00:00.000Z",
  points: trackPts,
  paceSecondsPerKm: 360,
  lapCount: 1,
  includeHr: false,
  includeAscent: false,
  includePower: false,
  includeDynamics: false,
  randomStart: false,
});
const fitBufOff = Buffer.from(genOff.fitBase64, "base64");
const decoderOff = new Decoder(Stream.fromBuffer(fitBufOff));
assert.equal(decoderOff.checkIntegrity(), true);
const resOff = decoderOff.read();
assert.equal(resOff.errors.length, 0);
assert.equal(resOff.messages.recordMesgs[0].heartRate, undefined);
assert.equal(resOff.messages.recordMesgs[0].power, undefined);
assert.equal(resOff.messages.recordMesgs[0].stanceTime, undefined);
assert.equal(resOff.messages.sessionMesgs[0].totalAscent, 0);
console.log("[PASS] 2. Rust FIT optional switches OFF verified via @garmin/fitsdk");

// 3. Cross-verify Keep Enigma encrypt/decrypt & legacy signature against Node keep.js
const fakeUid = "65a1b2c3d4e5f6a7b8c9d0e1";
const fakeToken = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ _id: fakeUid, exp: 4102444800 })).toString("base64url")}.sigXYZ987`;
const rustEnc = callRust("keep_enigma_encrypt", {
  token: fakeToken,
  plaintext: '{"hello":"keep-rust"}',
  url: "https://api.gotokeep.com/pd/v5/sportlog",
});
const nodeEnigma = new nodeKeep.Enigma(fakeToken);
assert.equal(nodeEnigma.decrypt(rustEnc.enkzip), '{"hello":"keep-rust"}', "Node Enigma must decrypt Rust Enigma!");
assert.equal(
  rustEnc.sign,
  nodeEnigma.requestSignature("https://api.gotokeep.com/pd/v5/sportlog", rustEnc.bodyJson),
  "Rust x-sign must match Node x-sign bit-for-bit!"
);
const nodeEnv = nodeEnigma.encrypt('{"from":"node"}');
assert.equal(
  callRust("keep_enigma_decrypt", { token: fakeToken, envelope: nodeEnv }).plaintext,
  '{"from":"node"}',
  "Rust Enigma must decrypt Node Enigma!"
);
const rustLegacy = callRust("keep_legacy_sign", {
  url: "https://api.gotokeep.com/account/v4/login/password?b=2&a=1",
  body: '{"body":"abc"}',
});
assert.equal(
  rustLegacy.sign,
  nodeKeep.legacyRequestSignature("https://api.gotokeep.com/account/v4/login/password?b=2&a=1", '{"body":"abc"}'),
  "Rust legacy signature must match Node bit-for-bit!"
);
console.log("[PASS] 3. Keep Enigma AES-256-GCM + x-sign + legacy MD5 signature 100% bit-compatible with Node");

// 4. Verify Keep fit_to_payload speed unit bug is FIXED (~10 km/h, not ~0.77 km/h)
const keepPayloadRes = callRust("keep_fit_to_payload", {
  fitBase64: genOn.fitBase64,
  uid: fakeUid,
});
const geoGz = nodeKeep.cbcDecrypt(keepPayloadRes.payload.geoPoints);
const geoPts = JSON.parse(zlib.gunzipSync(geoGz).toString("utf8"));
const avgGeoSpd = geoPts.reduce((a, p) => a + p.speed, 0) / geoPts.length;
assert.ok(avgGeoSpd > 7.5 && avgGeoSpd < 13.5, `Expected ~10 km/h, got ${avgGeoSpd}`);
console.log(`[PASS] 4. Keep fit_to_payload verified (speed=${avgGeoSpd.toFixed(2)} km/h, 12.96x bug FIXED!)`);

// 5. Verify Codoon package (Brotli + Protobuf + negative hemisphere FIT coords FIXED!)
const genSouthWest = callRust("generate_fit", {
  startTime: "2026-12-13T08:00:00.000Z",
  points: [
    { lat: -33.8688, lng: -151.2093 },
    { lat: -33.8650, lng: -151.2050 },
    { lat: -33.8600, lng: -151.2010 },
  ],
  paceSecondsPerKm: 360,
  lapCount: 1,
  randomStart: false,
});
const codoonPkg = callRust("codoon_build_package", {
  fileName: "sydney.fit",
  fileBase64: genSouthWest.fitBase64,
  uid: "888888",
  sport: 1,
  cadence: 176,
});
const unzipped = callRust("zip_unzip", { zipBase64: codoonPkg.zipBase64 });
assert.deepEqual(
  unzipped.entries.map((e) => e.name),
  ["route_pb_data", "route_data", "raw_data", "meta.json"]
);
const rdEntry = unzipped.entries.find((e) => e.name === "route_data");
const rdJson = JSON.parse(zlib.brotliDecompressSync(Buffer.from(rdEntry.dataBase64, "base64")).toString("utf8"));
assert.equal(rdJson.points.length, 3);
assert.ok(rdJson.points[0].latitude < -33.8 && rdJson.points[0].longitude < -151.2, "Negative coords preserved!");
console.log("[PASS] 5. Codoon Brotli+Protobuf+ZIP & negative hemisphere FIT decoding verified!");

console.log("\nALL 5 CROSS-VERIFICATION SUITES PASSED!");
