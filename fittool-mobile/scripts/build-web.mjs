import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MOBILE_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(MOBILE_ROOT, "..");
const RUST_ROOT = path.join(REPO_ROOT, "fittool-rust");
const RUST_PUBLIC = path.join(RUST_ROOT, "public");
const PAGES_DIR = path.join(MOBILE_ROOT, "src", "pages");
const WWW_DIR = path.join(MOBILE_ROOT, "www");
const WASM_DST = path.join(MOBILE_ROOT, "src", "fittool_wasm.wasm");
const WASM_TARGET = path.join(
  RUST_ROOT,
  "target",
  "wasm32-unknown-unknown",
  "release",
  "fittool_wasm.wasm"
);

function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

function ensureWasmArtifact() {
  if (fs.existsSync(WASM_TARGET)) {
    fs.copyFileSync(WASM_TARGET, WASM_DST);
    return;
  }
  if (fs.existsSync(WASM_DST)) {
    console.log("[build-web] Using prebuilt fittool_wasm.wasm");
    return;
  }
  if (fs.existsSync(path.join(RUST_ROOT, "Cargo.toml"))) {
    console.log("[build-web] Building fittool-wasm (wasm32-unknown-unknown --release)...");
    execFileSync(
      "cargo",
      ["build", "-p", "fittool-wasm", "--target", "wasm32-unknown-unknown", "--release"],
      { cwd: RUST_ROOT, stdio: "inherit" }
    );
    fs.copyFileSync(WASM_TARGET, WASM_DST);
    return;
  }
  throw new Error(`Missing Rust WASM artifact at ${WASM_DST}`);
}

async function bundleRuntime() {
  ensureWasmArtifact();
  const jsDir = path.join(WWW_DIR, "js");
  fs.mkdirSync(jsDir, { recursive: true });
  fs.copyFileSync(WASM_DST, path.join(jsDir, "fittool_wasm.wasm"));

  await esbuild.build({
    entryPoints: [path.join(MOBILE_ROOT, "src/mobile-runtime.js")],
    outfile: path.join(jsDir, "mobile-runtime.js"),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["chrome90", "safari15"],
    minify: true,
    define: {
      "process.env.NODE_ENV": '"production"',
    },
  });
}

async function main() {
  // Sync mobile pages -> desktop PWA pages if sync script exists
  const syncScript = path.join(REPO_ROOT, "scripts", "sync-pages.mjs");
  if (fs.existsSync(syncScript)) {
    execFileSync(process.execPath, [syncScript], { stdio: "inherit" });
  }

  fs.rmSync(WWW_DIR, { recursive: true, force: true });
  fs.mkdirSync(WWW_DIR, { recursive: true });

  await bundleRuntime();
  copyDirSync(path.join(RUST_PUBLIC, "vendor"), path.join(WWW_DIR, "vendor"));
  copyDirSync(PAGES_DIR, WWW_DIR);

  const wasmKb = (fs.statSync(WASM_DST).size / 1024).toFixed(1);
  const bundleSizeKb = (fs.statSync(path.join(WWW_DIR, "js/mobile-runtime.js")).size / 1024).toFixed(1);
  console.log(
    `[build-web] Done! Rust WASM = ${wasmKb} KB, minified mobile-runtime.js = ${bundleSizeKb} KB -> ${WWW_DIR}`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
