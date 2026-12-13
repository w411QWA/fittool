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

function findMakensis() {
  if (process.platform !== "win32") return null;
  const candidates = [];
  if (process.env.MAKENSIS && fs.existsSync(process.env.MAKENSIS)) {
    candidates.push(process.env.MAKENSIS);
  }
  candidates.push(
    "C:\\Program Files (x86)\\NSIS\\makensis.exe",
    "C:\\Program Files\\NSIS\\makensis.exe"
  );
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const cacheDir = path.join(localAppData, "electron-builder", "Cache", "nsis");
    if (fs.existsSync(cacheDir)) {
      for (const entry of fs.readdirSync(cacheDir)) {
        candidates.push(path.join(cacheDir, entry, "Bin", "makensis.exe"));
        candidates.push(path.join(cacheDir, entry, "makensis.exe"));
      }
    }
  }
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const out = execFileSync("where", ["makensis"], { encoding: "utf8" }).trim().split(/\r?\n/)[0];
    if (out && fs.existsSync(out)) return out;
  } catch {
    // not in PATH
  }
  return null;
}

const args = new Set(process.argv.slice(2));
const skipWasm = args.has("--no-wasm");
const skipInstaller = args.has("--no-installer");

// 1. Sync desktop Codoon tool page
run(process.execPath, [path.join(ROOT, "scripts", "sync-pages.mjs")]);

// 2. Build Windows Rust Desktop (Portable)
run("cargo", ["build", "--release", "-p", "fittool-desktop"], RUST_ROOT);

fs.mkdirSync(DIST_DIR, { recursive: true });
const ext = process.platform === "win32" ? ".exe" : "";
const desktopSrc = path.join(RUST_ROOT, "target", "release", `fittool-desktop${ext}`);
const portableDst = path.join(DIST_DIR, `PaceLab-${VERSION}-Windows-Portable${ext}`);

if (fs.existsSync(desktopSrc)) {
  fs.copyFileSync(desktopSrc, portableDst);
  console.log(
    `[build-rust] Windows Portable -> ${portableDst} (${(fs.statSync(portableDst).size / 1048576).toFixed(2)} MB)`
  );
}

// 3. Build Windows NSIS Setup Installer
if (process.platform === "win32" && !skipInstaller) {
  const makensis = findMakensis();
  const nsiPath = path.join(RUST_ROOT, "installer", "pacelab.nsi");
  const setupDst = path.join(DIST_DIR, `PaceLab-${VERSION}-Windows-Setup.exe`);
  if (makensis && fs.existsSync(nsiPath)) {
    run(
      makensis,
      [
        `/DAPP_VERSION=${VERSION}`,
        `/DEXE_SOURCE=${desktopSrc}`,
        `/DICON_PATH=${path.join(RUST_ROOT, "public", "icon.ico")}`,
        `/DCONFIG_SOURCE=${path.join(RUST_ROOT, "config.json")}`,
        `/DOUT_FILE=${setupDst}`,
        nsiPath,
      ],
      RUST_ROOT
    );
    console.log(
      `[build-rust] Windows Setup    -> ${setupDst} (${(fs.statSync(setupDst).size / 1048576).toFixed(2)} MB)`
    );
  } else {
    console.warn("[build-rust] makensis not found; skipped Windows Setup installer");
  }
}

// 4. Build Rust WASM core for Android & iOS mobile apps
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
  console.log(`[build-rust] Mobile WASM      -> ${wasmDst} (${(fs.statSync(wasmDst).size / 1024).toFixed(1)} KB)`);
}
