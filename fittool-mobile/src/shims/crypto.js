import { Buffer } from "./buffer-shim.js";
import { sha256 } from "@noble/hashes/sha256";
import { hmac } from "@noble/hashes/hmac";
import { cbc, gcm } from "@noble/ciphers/aes";
import CryptoJS from "crypto-js";

function toUint8(data, encoding) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === "string") return Buffer.from(data, encoding || "utf8");
  return Buffer.from(data);
}

function bytesToWordArray(u8) {
  const words = [];
  for (let i = 0; i < u8.length; i++) {
    words[i >>> 2] |= (u8[i] & 0xff) << (24 - (i % 4) * 8);
  }
  return CryptoJS.lib.WordArray.create(words, u8.length);
}

function wordArrayToBuffer(wa) {
  const len = wa.sigBytes;
  const out = Buffer.alloc(len);
  const words = wa.words;
  for (let i = 0; i < len; i++) {
    out[i] = (words[i >>> 2] >>> (24 - (i % 4) * 8)) & 0xff;
  }
  return out;
}

export function randomBytes(size) {
  const out = Buffer.alloc(size);
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(out);
  } else {
    for (let i = 0; i < size; i++) out[i] = Math.floor(Math.random() * 256);
  }
  return out;
}

export function timingSafeEqual(a, b) {
  const ba = toUint8(a);
  const bb = toUint8(b);
  if (ba.length !== bb.length) {
    throw new RangeError("Input buffers must have the same byte length");
  }
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

export function createHash(algorithm) {
  const alg = String(algorithm || "").toLowerCase();
  const chunks = [];
  return {
    update(data, encoding) {
      chunks.push(toUint8(data, encoding));
      return this;
    },
    digest(encoding) {
      const merged = Buffer.concat(chunks);
      let outBuf;
      if (alg === "md5") {
        outBuf = wordArrayToBuffer(CryptoJS.MD5(bytesToWordArray(merged)));
      } else if (alg === "sha256" || alg === "sha-256") {
        outBuf = Buffer.from(sha256(merged));
      } else if (alg === "sha1" || alg === "sha-1") {
        outBuf = wordArrayToBuffer(CryptoJS.SHA1(bytesToWordArray(merged)));
      } else {
        throw new Error(`Unsupported hash algorithm: ${algorithm}`);
      }
      return encoding ? outBuf.toString(encoding) : outBuf;
    },
  };
}

export function createHmac(algorithm, key) {
  const alg = String(algorithm || "").toLowerCase();
  const keyBytes = toUint8(key);
  const chunks = [];
  return {
    update(data, encoding) {
      chunks.push(toUint8(data, encoding));
      return this;
    },
    digest(encoding) {
      const merged = Buffer.concat(chunks);
      let outBuf;
      if (alg === "sha256" || alg === "sha-256") {
        outBuf = Buffer.from(hmac(sha256, keyBytes, merged));
      } else {
        throw new Error(`Unsupported hmac algorithm: ${algorithm}`);
      }
      return encoding ? outBuf.toString(encoding) : outBuf;
    },
  };
}

export function createCipheriv(algorithm, key, iv) {
  const alg = String(algorithm || "").toLowerCase();
  const keyBytes = toUint8(key);
  const ivBytes = toUint8(iv);
  const chunks = [];
  let authTag = null;

  return {
    update(data, inputEncoding) {
      chunks.push(toUint8(data, inputEncoding));
      return Buffer.alloc(0);
    },
    final() {
      const plain = Buffer.concat(chunks);
      if (alg === "aes-128-cbc" || alg === "aes-256-cbc") {
        return Buffer.from(cbc(keyBytes, ivBytes).encrypt(plain));
      }
      if (alg === "aes-256-gcm" || alg === "aes-128-gcm") {
        const sealed = gcm(keyBytes, ivBytes).encrypt(plain);
        authTag = Buffer.from(sealed.subarray(sealed.length - 16));
        return Buffer.from(sealed.subarray(0, sealed.length - 16));
      }
      if (alg === "des-ede3-cbc") {
        const enc = CryptoJS.TripleDES.encrypt(
          bytesToWordArray(plain),
          bytesToWordArray(keyBytes),
          {
            iv: bytesToWordArray(ivBytes),
            mode: CryptoJS.mode.CBC,
            padding: CryptoJS.pad.Pkcs7,
          }
        );
        return wordArrayToBuffer(enc.ciphertext);
      }
      throw new Error(`Unsupported cipher algorithm: ${algorithm}`);
    },
    getAuthTag() {
      if (!authTag) throw new Error("Auth tag not available before final()");
      return authTag;
    },
  };
}

export function createDecipheriv(algorithm, key, iv) {
  const alg = String(algorithm || "").toLowerCase();
  const keyBytes = toUint8(key);
  const ivBytes = toUint8(iv);
  const chunks = [];
  let authTag = null;

  return {
    setAuthTag(tag) {
      authTag = toUint8(tag);
      return this;
    },
    update(data, inputEncoding) {
      chunks.push(toUint8(data, inputEncoding));
      return Buffer.alloc(0);
    },
    final() {
      const cipherText = Buffer.concat(chunks);
      if (alg === "aes-128-cbc" || alg === "aes-256-cbc") {
        return Buffer.from(cbc(keyBytes, ivBytes).decrypt(cipherText));
      }
      if (alg === "aes-256-gcm" || alg === "aes-128-gcm") {
        if (!authTag) throw new Error("GCM auth tag is required");
        const combined = Buffer.concat([cipherText, authTag]);
        return Buffer.from(gcm(keyBytes, ivBytes).decrypt(combined));
      }
      if (alg === "des-ede3-cbc") {
        const dec = CryptoJS.TripleDES.decrypt(
          { ciphertext: bytesToWordArray(cipherText) },
          bytesToWordArray(keyBytes),
          {
            iv: bytesToWordArray(ivBytes),
            mode: CryptoJS.mode.CBC,
            padding: CryptoJS.pad.Pkcs7,
          }
        );
        return wordArrayToBuffer(dec);
      }
      throw new Error(`Unsupported decipher algorithm: ${algorithm}`);
    },
  };
}

export default {
  randomBytes,
  timingSafeEqual,
  createHash,
  createHmac,
  createCipheriv,
  createDecipheriv,
};
