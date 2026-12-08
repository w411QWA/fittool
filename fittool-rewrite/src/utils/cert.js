import crypto from "crypto";

function encodeLength(len) {
  if (len < 0x80) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function asn1(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.concat(content);
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf]);
}

const seq = (items) => asn1(0x30, items);
const set = (items) => asn1(0x31, items);
const octets = (buf) => asn1(0x04, buf);
const bitString = (buf, unusedBits = 0) => asn1(0x03, Buffer.concat([Buffer.from([unusedBits]), buf]));
const utf8String = (str) => asn1(0x0c, Buffer.from(str, "utf8"));
const utcTime = (date) => {
  const pad = (n) => String(n).padStart(2, "0");
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return asn1(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"));
};

function encodeOid(oidStr) {
  const parts = oidStr.split(".").map(Number);
  const bytes = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i];
    if (val === 0) {
      bytes.push(0);
      continue;
    }
    const chunk = [];
    while (val > 0) {
      chunk.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < chunk.length - 1; j++) chunk[j] |= 0x80;
    bytes.push(...chunk);
  }
  return asn1(0x06, Buffer.from(bytes));
}

function encodeInteger(bufOrNum) {
  let buf;
  if (typeof bufOrNum === "number") {
    if (bufOrNum === 0) return asn1(0x02, Buffer.from([0]));
    const arr = [];
    let n = bufOrNum;
    while (n > 0) {
      arr.unshift(n & 0xff);
      n >>= 8;
    }
    buf = Buffer.from(arr);
  } else {
    buf = Buffer.from(bufOrNum);
  }
  let start = 0;
  while (start < buf.length - 1 && buf[start] === 0) start++;
  buf = buf.subarray(start);
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return asn1(0x02, buf);
}

function encodeName(cn) {
  const attr = seq([encodeOid("2.5.4.3"), utf8String(cn)]);
  return seq([set([attr])]);
}

function encodeExtension(oidStr, critical, valueDer) {
  const items = [encodeOid(oidStr)];
  if (critical) items.push(asn1(0x01, Buffer.from([0xff])));
  items.push(octets(valueDer));
  return seq(items);
}

function ipv4ToBytes(ip) {
  const parts = String(ip).trim().split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return Buffer.from(parts);
}

function toPem(der, label) {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) || [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

/**
 * Generates an in-memory X.509 v3 self-signed TLS certificate (365-day validity)
 * with Subject Alternative Names for localhost, 127.0.0.1, and all provided LAN IPv4s.
 */
export function generateSelfSignedCert(ipList = []) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
  });

  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 0x01;

  // sha256WithRSAEncryption (1.2.840.113549.1.1.11) + NULL
  const sigAlg = seq([encodeOid("1.2.840.113549.1.1.11"), Buffer.from([0x05, 0x00])]);
  const issuer = encodeName("FitTool Local HTTPS");

  const now = Date.now();
  const notBefore = new Date(now - 24 * 3600 * 1000);
  // Keep <= 365 days to satisfy iOS Safari / Chrome certificate lifetime limits
  const notAfter = new Date(now + 365 * 24 * 3600 * 1000);
  const validity = seq([utcTime(notBefore), utcTime(notAfter)]);

  const sanEntries = [
    asn1(0x82, Buffer.from("localhost", "ascii")), // dNSName [2]
  ];
  const uniqueIps = Array.from(new Set(["127.0.0.1", ...ipList]));
  for (const ip of uniqueIps) {
    const b = ipv4ToBytes(ip);
    if (b) sanEntries.push(asn1(0x87, b)); // iPAddress [7]
  }

  const extensions = seq([
    // basicConstraints: cA=FALSE
    encodeExtension("2.5.29.19", true, seq([])),
    // keyUsage: digitalSignature (bit 0) | keyEncipherment (bit 2) -> 0xA0, 5 unused bits
    encodeExtension("2.5.29.15", true, bitString(Buffer.from([0xa0]), 5)),
    // extKeyUsage: serverAuth (1.3.6.1.5.5.7.3.1)
    encodeExtension("2.5.29.37", false, seq([encodeOid("1.3.6.1.5.5.7.3.1")])),
    // subjectAltName
    encodeExtension("2.5.29.17", false, seq(sanEntries)),
  ]);

  const tbsCert = seq([
    asn1(0xa0, encodeInteger(2)), // version v3
    encodeInteger(serial),
    sigAlg,
    issuer,
    validity,
    issuer,
    spkiDer,
    asn1(0xa3, extensions),
  ]);

  const signature = crypto.sign("sha256", tbsCert, privateKey);
  const certDer = seq([tbsCert, sigAlg, bitString(signature, 0)]);

  return {
    cert: toPem(certDer, "CERTIFICATE"),
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
  };
}
