import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const RUST_ROOT = path.join(ROOT, "fittool-rust");
const DIST_DIR = path.join(RUST_ROOT, "dist");
const VERSION = "3.20.80";

function run(cmd, args, cwd = ROOT) {
  console.log(`[build-rust] > ${cmd} ${args.join(" ")}`);
  execFileSync(cmd, args, { cwd, stdio: "inherit" });
}

const args = new Set(process.argv.slice(2));
const skipWasm = args.has("--no-wasm");

// 1. Sync mobile pages -> fittool-rust/public
run(process.execPath, [path.join(ROOT, "scripts", "sync-pages.mjs")]);

// 2. Build Rust native desktop & server binaries
run("cargo", ["build", "--release", "-p", "fittool-desktop", "-p", "fittool-server"], RUST_ROOT);

fs.mkdirSync(DIST_DIR, { recursive: true });
const ext = process.platform === "win32" ? ".exe" : "";
const desktopSrc = path.join(RUST_ROOT, "target", "release", `fittool-desktop${ext}`);
const serverSrc = path.join(RUST_ROOT, "target", "release", `fittool-server${ext}`);
const desktopDst = path.join(DIST_DIR, `PaceLab-${VERSION}-Rust-Portable${ext}`);
const serverDst = path.join(DIST_DIR, `PaceLab-${VERSION}-Rust-Server${ext}`);

if (fs.existsSync(desktopSrc)) {
  fs.copyFileSync(desktopSrc, desktopDst);
  console.log(`[build-rust] Desktop -> ${desktopDst} (${(fs.statSync(desktopDst).size / 1048576).toFixed(2)} MB)`);
}
if (fs.existsSync(serverSrc)) {
  fs.copyFileSync(serverSrc, serverDst);
  console.log(`[build-rust] Server  -> ${serverDst} (${(fs.statSync(serverDst).size / 1048576).toFixed(2)} MB)`);
}

// 3. Build Rust WASM core for Android/iOS mobile
if (!skipWasm) {
  run(
    "cargo",
    ["build", "-p", "fittool-wasm", "--target", "wasm32-unknown-unknown", "--release"],
    RUST_ROOT
  );
  const wasmSrc = path.join(
    RUST_ROOT,
    "target",
    "wasm32-unknown-unknown",
    "release",
    "fittool_wasm.wasm"
  );
  const wasmDst = path.join(ROOT, "fittool-mobile", "src", "fittool_wasm.wasm");
  fs.copyFileSync(wasmSrc, wasmDst);
  console.log(`[build-rust] WASM    -> ${wasmDst} (${(fs.statSync(wasmDst).size / 1024).toFixed(1)} KB)`);
}
