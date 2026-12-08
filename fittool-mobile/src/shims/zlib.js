import { Buffer } from "./buffer-shim.js";
import { gzipSync as fflateGzip, inflateSync as fflateInflateRaw } from "fflate";

export function gzipSync(data, opts = {}) {
  const u8 = data instanceof Uint8Array ? data : Buffer.from(data);
  const level = typeof opts.level === "number" ? opts.level : 6;
  const mtime = opts.mtime !== undefined ? opts.mtime : 0;
  return Buffer.from(fflateGzip(u8, { level, mtime }));
}

export function inflateRawSync(data) {
  const u8 = data instanceof Uint8Array ? data : Buffer.from(data);
  return Buffer.from(fflateInflateRaw(u8));
}

/**
 * RFC 7932 compliant Brotli uncompressed meta-block encoder.
 * Produces standard Brotli streams decodable by any compliant Brotli decoder
 * (Node zlib.brotliDecompressSync, libbrotli, Go/Java/Python brotli).
 */
export function brotliCompressSync(data) {
  const src = data instanceof Uint8Array ? data : Buffer.from(data);
  if (src.length === 0) {
    // WBITS=16 (0), ISLAST=1 (1), ISLASTEMPTY=1 (1) -> 0b00000110 = 0x06
    return Buffer.from([0x06]);
  }

  const out = [];
  let bitBuf = 0;
  let bitCount = 0;

  const writeBits = (val, n) => {
    bitBuf |= (val & ((1 << n) - 1)) << bitCount;
    bitCount += n;
    while (bitCount >= 8) {
      out.push(bitBuf & 0xff);
      bitBuf >>>= 8;
      bitCount -= 8;
    }
  };

  const alignToByte = () => {
    if (bitCount > 0) {
      out.push(bitBuf & 0xff);
      bitBuf = 0;
      bitCount = 0;
    }
  };

  // Stream header: WBITS = 16 -> single '0' bit
  writeBits(0, 1);

  const MAX_CHUNK = 65536;
  let offset = 0;
  while (offset < src.length) {
    const chunkLen = Math.min(MAX_CHUNK, src.length - offset);
    writeBits(0, 1); // ISLAST = 0
    writeBits(0, 2); // MNIBBLES = 4 (encoded as 00)
    writeBits(chunkLen - 1, 16); // MLEN - 1 (16-bit LE)
    writeBits(1, 1); // ISUNCOMPRESSED = 1
    alignToByte();
    for (let i = 0; i < chunkLen; i++) {
      out.push(src[offset + i]);
    }
    offset += chunkLen;
  }

  // Final empty meta-block: ISLAST = 1, ISLASTEMPTY = 1
  writeBits(1, 1);
  writeBits(1, 1);
  alignToByte();

  return Buffer.from(out);
}

export default {
  gzipSync,
  inflateRawSync,
  brotliCompressSync,
};
