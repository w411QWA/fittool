const encoder = new TextEncoder();
const decoder = new TextDecoder();

let instancePromise = null;

async function fetchWasmBytes() {
  const url = "/js/fittool_wasm.wasm";
  const resp = await globalThis.fetch(url);
  if (!resp.ok) {
    throw new Error(`加载 WASM 模块失败 (HTTP ${resp.status})`);
  }
  return resp;
}

function makeImports(getMem) {
  return {
    env: {
      fittool_random_bytes(ptr, len) {
        const mem = getMem();
        if (!mem) return;
        const view = new Uint8Array(mem.buffer, ptr, len);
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
}

function ensureWasm() {
  if (!instancePromise) {
    let memRef = null;
    const imports = makeImports(() => memRef);
    instancePromise = (async () => {
      const resp = await fetchWasmBytes();
      let res;
      const ct = (resp.headers && resp.headers.get("content-type")) || "";
      if (typeof WebAssembly.instantiateStreaming === "function" && ct.includes("application/wasm")) {
        try {
          res = await WebAssembly.instantiateStreaming(resp.clone(), imports);
        } catch {
          res = await WebAssembly.instantiate(await resp.arrayBuffer(), imports);
        }
      } else {
        res = await WebAssembly.instantiate(await resp.arrayBuffer(), imports);
      }
      const inst = res.instance || res;
      memRef = inst.exports.memory;
      return inst.exports;
    })().catch((err) => {
      instancePromise = null;
      throw err;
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

  let opPtr = 0;
  let reqPtr = 0;
  let trapped = false;
  try {
    opPtr = exp.fittool_alloc(opBytes.length);
    if (!opPtr) throw new Error("WASM 内存分配失败 (op)");
    reqPtr = exp.fittool_alloc(reqBytes.length);
    if (!reqPtr) throw new Error("WASM 内存分配失败 (req)");

    new Uint8Array(exp.memory.buffer, opPtr, opBytes.length).set(opBytes);
    new Uint8Array(exp.memory.buffer, reqPtr, reqBytes.length).set(reqBytes);

    let packed;
    try {
      packed = exp.fittool_invoke(opPtr, opBytes.length, reqPtr, reqBytes.length);
    } catch (err) {
      trapped = true;
      instancePromise = null;
      throw err;
    }

    const packedUnsigned = BigInt.asUintN(64, packed);
    const outPtr = Number(packedUnsigned >> 32n);
    const outLen = Number(packedUnsigned & 0xffffffffn);
    if (!outPtr || !outLen) {
      throw new Error(`Rust WASM 返回空响应: ${op}`);
    }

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
    if (!trapped) {
      if (opPtr) {
        try {
          exp.fittool_dealloc(opPtr, opBytes.length);
        } catch {
          // ignore cleanup failure
        }
      }
      if (reqPtr) {
        try {
          exp.fittool_dealloc(reqPtr, reqBytes.length);
        } catch {
          // ignore cleanup failure
        }
      }
    }
  }
}
