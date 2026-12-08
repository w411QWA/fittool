import { Buffer as OrigBuffer } from "buffer";

function toBase64Url(b64) {
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str) {
  let s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4 !== 0) s += "=";
  return s;
}

const origToString = OrigBuffer.prototype.toString;
OrigBuffer.prototype.toString = function patchedToString(encoding, start, end) {
  if (encoding === "base64url") {
    return toBase64Url(origToString.call(this, "base64", start, end));
  }
  return origToString.call(this, encoding, start, end);
};

const origFrom = OrigBuffer.from;
OrigBuffer.from = function patchedFrom(value, encodingOrOffset, length) {
  if (typeof value === "string" && encodingOrOffset === "base64url") {
    return origFrom.call(OrigBuffer, fromBase64Url(value), "base64");
  }
  return origFrom.call(OrigBuffer, value, encodingOrOffset, length);
};

if (typeof globalThis.Buffer === "undefined") {
  globalThis.Buffer = OrigBuffer;
}

export { OrigBuffer as Buffer };
export default OrigBuffer;
