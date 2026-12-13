import wasmBytes from "./fittool_wasm.wasm";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let instancePromise = null;

function ensureWasm() {
  if (!instancePromise) {
    let memRef = null;
    const imports = {
      env: {
        fittool_random_bytes(ptr, len) {
          if (!memRef) return;
          const view = new Uint8Array(memRef.buffer, ptr, len);
          if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.getRandomValues) {
            globalThis.crypto.getRandomValues(view);
          } else {
            for (let i = 0; i < len; i++) view[i] = Math.floor(Math.random() * 256);
          }
        },
        fittool_now_ms() {
          return Date.now();
        },
      },
    };
    instancePromise = WebAssembly.instantiate(wasmBytes, imports).then((res) => {
      const inst = res.instance || res;
      memRef = inst.exports.memory;
      return inst.exports;
    });
  }
  return instancePromise;
}

/**
 * Invoke a Rust `fittool-core` operation inside WebAssembly via UTF-8 JSON ABI.
 */
export async function callRust(op, payload = {}) {
  const exp = await ensureWasm();
  const opBytes = encoder.encode(String(op));
  const reqBytes = encoder.encode(JSON.stringify(payload ?? {}));

  const opPtr = exp.fittool_alloc(opBytes.length);
  const reqPtr = exp.fittool_alloc(reqBytes.length);
  try {
    new Uint8Array(exp.memory.buffer, opPtr, opBytes.length).set(opBytes);
    new Uint8Array(exp.memory.buffer, reqPtr, reqBytes.length).set(reqBytes);

    const packed = exp.fittool_invoke(opPtr, opBytes.length, reqPtr, reqBytes.length);
    const outPtr = Number(packed >> 32n);
    const outLen = Number(packed & 0xffffffffn);
    let outStr;
    try {
      const outSlice = new Uint8Array(exp.memory.buffer, outPtr, outLen);
      outStr = decoder.decode(outSlice);
    } finally {
      exp.fittool_dealloc(outPtr, outLen);
    }
    const parsed = JSON.parse(outStr);
    if (!parsed || parsed.ok !== true) {
      throw new Error((parsed && parsed.error) || `Rust WASM 调用失败: ${op}`);
    }
    return parsed.data;
  } finally {
    exp.fittool_dealloc(opPtr, opBytes.length);
    exp.fittool_dealloc(reqPtr, reqBytes.length);
  }
}
