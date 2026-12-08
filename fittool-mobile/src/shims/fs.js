import { Buffer } from "./buffer-shim.js";

const VFS_PREFIX = "ft_vfs_v1:";
const memStore = new Map();

function normPath(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

function hasLocalStorage() {
  try {
    return typeof globalThis.localStorage !== "undefined" && globalThis.localStorage !== null;
  } catch {
    return false;
  }
}

function storeGet(key) {
  if (hasLocalStorage()) {
    const v = globalThis.localStorage.getItem(VFS_PREFIX + key);
    if (v !== null) return v;
  }
  return memStore.has(key) ? memStore.get(key) : null;
}

function storeSet(key, val) {
  memStore.set(key, val);
  if (hasLocalStorage()) {
    try {
      globalThis.localStorage.setItem(VFS_PREFIX + key, val);
    } catch {
      // ignore quota errors
    }
  }
}

function storeDelete(key) {
  memStore.delete(key);
  if (hasLocalStorage()) {
    try {
      globalThis.localStorage.removeItem(VFS_PREFIX + key);
    } catch {
      // ignore
    }
  }
}

function allKeys() {
  const set = new Set(memStore.keys());
  if (hasLocalStorage()) {
    try {
      for (let i = 0; i < globalThis.localStorage.length; i++) {
        const k = globalThis.localStorage.key(i);
        if (k && k.startsWith(VFS_PREFIX)) {
          set.add(k.slice(VFS_PREFIX.length));
        }
      }
    } catch {
      // ignore
    }
  }
  return Array.from(set);
}

export function mkdirSync() {
  // virtual directories are implicit
}

export function existsSync(p) {
  const np = normPath(p);
  if (storeGet(np) !== null) return true;
  const prefix = np + "/";
  return allKeys().some((k) => k.startsWith(prefix));
}

export function writeFileSync(p, data, encoding) {
  const np = normPath(p);
  if (typeof data === "string") {
    storeSet(np, "str:" + data);
  } else {
    const buf = data instanceof Uint8Array ? Buffer.from(data) : Buffer.from(String(data), encoding || "utf8");
    storeSet(np, "b64:" + buf.toString("base64"));
  }
}

export function readFileSync(p, encoding) {
  const np = normPath(p);
  const raw = storeGet(np);
  if (raw === null) {
    const err = new Error(`ENOENT: no such file: ${np}`);
    err.code = "ENOENT";
    throw err;
  }
  const enc = typeof encoding === "string" ? encoding : encoding && encoding.encoding;
  if (raw.startsWith("str:")) {
    const text = raw.slice(4);
    return enc ? text : Buffer.from(text, "utf8");
  }
  const buf = Buffer.from(raw.slice(4), "base64");
  return enc ? buf.toString(enc) : buf;
}

export function readdirSync(p) {
  const np = normPath(p);
  const prefix = np ? np + "/" : "";
  const names = new Set();
  for (const k of allKeys()) {
    if (k.startsWith(prefix)) {
      const rest = k.slice(prefix.length);
      if (rest) {
        const firstSeg = rest.split("/")[0];
        if (firstSeg) names.add(firstSeg);
      }
    }
  }
  return Array.from(names).sort();
}

export function unlinkSync(p) {
  storeDelete(normPath(p));
}

export function statSync(p) {
  const np = normPath(p);
  const isFile = storeGet(np) !== null;
  const prefix = np + "/";
  const isDir = !isFile && allKeys().some((k) => k.startsWith(prefix));
  if (!isFile && !isDir) {
    const err = new Error(`ENOENT: ${np}`);
    err.code = "ENOENT";
    throw err;
  }
  return {
    isFile: () => isFile,
    isDirectory: () => isDir,
    mtimeMs: Date.now(),
  };
}

export default {
  mkdirSync,
  existsSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  statSync,
};
