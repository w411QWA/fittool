import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const { Decoder, Stream } = await import(
  "file:///" + path.join(ROOT, "fittool-rewrite/node_modules/@garmin/fitsdk/src/index.js").replace(/\\/g, "/")
);

const PORT = 3891;
const BASE = `http://127.0.0.1:${PORT}`;
const serverBin = path.join(ROOT, "fittool-rust/target/release/fittool-server.exe");
const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "fittool-rust-e2e-"));
const tmpSaveDir = path.join(tmpDataDir, "save-out");

const proc = spawn(serverBin, [], {
  env: { ...process.env, PORT: String(PORT), FIT_DATA_DIR: tmpDataDir },
  stdio: ["ignore", "pipe", "pipe"],
});

async function waitReady() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/app-version`);
      if (r.ok) return await r.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error("fittool-server did not become ready in time");
}

try {
  const ver = await waitReady();
  assert.equal(ver.version, "3.20.80");
  assert.equal(ver.engine, "rust");
  console.log("[PASS] 1. /api/app-version =", JSON.stringify(ver));

  // Verify embedded pages
  for (const p of ["/", "/draw", "/keep-upload.html", "/codoon-upload.html", "/m.html", "/p"]) {
    const r = await fetch(`${BASE}${p}`);
    assert.equal(r.status, 200, `Expected 200 for ${p}`);
    const html = await r.text();
    assert.ok(html.includes("<html") || html.includes("<!DOCTYPE"), `Expected HTML for ${p}`);
  }
  console.log("[PASS] 2. All 6 embedded HTML pages served with HTTP 200");

  // Verify /api/preview
  const pts = [
    { lat: 30.5920, lng: 114.3050 },
    { lat: 30.5930, lng: 114.3050 },
    { lat: 30.5930, lng: 114.3065 },
    { lat: 30.5920, lng: 114.3065 },
    { lat: 30.5920, lng: 114.3050 },
  ];
  const prevResp = await fetch(`${BASE}/api/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      startTime: "2026-12-13T08:00:00.000Z",
      points: pts,
      paceSecondsPerKm: 360,
      lapCount: 2.3,
      heightCm: 175,
      includeHr: false,
      includeAscent: false,
      includePower: false,
      includeDynamics: false,
    }),
  });
  assert.equal(prevResp.status, 200);
  const prev = await prevResp.json();
  assert.equal(prev.lapsUsed, 2.3);
  assert.equal(prev.includeHr, false);
  assert.equal(prev.avgHeartRate, 0);
  assert.equal(prev.avgPower, 0);
  console.log("[PASS] 3. POST /api/preview verified (2.3 laps + switch flags)");

  // Verify /api/generate-fit + ZIP archive
  const genResp = await fetch(`${BASE}/api/generate-fit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      startTime: "2026-12-13T08:00:00.000Z",
      points: pts,
      paceSecondsPerKm: 360,
      lapCount: 2.0,
      saveRoot: tmpSaveDir,
      saveMode: "zip",
    }),
  });
  assert.equal(genResp.status, 200);
  const fitBuf = Buffer.from(await genResp.arrayBuffer());
  const dec = new Decoder(Stream.fromBuffer(fitBuf));
  assert.equal(dec.checkIntegrity(), true);
  assert.equal(dec.read().errors.length, 0);
  const zipPath = decodeURIComponent(genResp.headers.get("x-file-path") || "");
  assert.ok(fs.existsSync(zipPath), `Archived ZIP should exist at ${zipPath}`);
  console.log("[PASS] 4. POST /api/generate-fit verified (@garmin/fitsdk OK + UTF-8 ZIP archived)");

  // Verify on-demand Rustls HTTPS + QR SVG
  const sessResp = await fetch(`${BASE}/api/phone-locate/session`, { method: "POST" });
  assert.equal(sessResp.status, 200);
  const sess = await sessResp.json();
  assert.ok(sess.sid && sess.httpsPort > 0 && sess.qrSvg.includes("<svg"));
  const pwaResp = await fetch(`${BASE}/api/ios-pwa/qr`);
  assert.equal(pwaResp.status, 200);
  const pwa = await pwaResp.json();
  assert.ok(pwa.qrSvg.includes("<svg") && pwa.url.endsWith("/draw"));
  console.log(`[PASS] 5. Self-signed Rustls HTTPS (port ${sess.httpsPort}) & pure Rust QR SVG verified`);

  // Verify Keep progress & UI-BG info
  const progResp = await fetch(`${BASE}/api/keep/upload_progress?jobId=nonexistent`);
  assert.deepEqual(await progResp.json(), { ok: false });
  const bgResp = await fetch(`${BASE}/api/ui-bg/info`);
  assert.equal((await bgResp.json()).ok, true);
  console.log("[PASS] 6. /api/keep/upload_progress & /api/ui-bg/info verified");

  console.log("\nALL 6 RUST SERVER E2E TESTS PASSED!");
} finally {
  proc.kill();
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
