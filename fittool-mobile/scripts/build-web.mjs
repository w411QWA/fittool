import esbuild from "esbuild";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MOBILE_ROOT = path.resolve(__dirname, "..");
const REWRITE_ROOT = path.resolve(MOBILE_ROOT, "..", "fittool-rewrite");
const PAGES_DIR = path.join(MOBILE_ROOT, "src", "pages");
const WWW_DIR = path.join(MOBILE_ROOT, "www");

function copyDirSync(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirSync(s, d);
    else fs.copyFileSync(s, d);
  }
}

async function bundleRuntime() {
  fs.mkdirSync(path.join(WWW_DIR, "js"), { recursive: true });

  const aliasMap = {
    crypto: path.join(MOBILE_ROOT, "src/shims/crypto.js"),
    zlib: path.join(MOBILE_ROOT, "src/shims/zlib.js"),
    fs: path.join(MOBILE_ROOT, "src/shims/fs.js"),
    url: path.join(MOBILE_ROOT, "src/shims/url.js"),
    path: path.join(MOBILE_ROOT, "node_modules/path-browserify/index.js"),
  };

  const nodeShimPlugin = {
    name: "node-shims",
    setup(build) {
      build.onResolve({ filter: /^(node:)?(crypto|zlib|fs|path|url)$/ }, (args) => {
        const clean = args.path.replace(/^node:/, "");
        if (aliasMap[clean]) return { path: aliasMap[clean] };
        return null;
      });
    },
  };

  await esbuild.build({
    entryPoints: [path.join(MOBILE_ROOT, "src/mobile-runtime.js")],
    outfile: path.join(WWW_DIR, "js/mobile-runtime.js"),
    bundle: true,
    format: "iife",
    platform: "browser",
    target: ["chrome90"],
    minify: false,
    define: {
      "process.env.NODE_ENV": '"production"',
      global: "globalThis",
      "import.meta.url": '"file:///app/src/index.js"',
    },
    inject: [path.join(MOBILE_ROOT, "src/shims/buffer-shim.js")],
    plugins: [nodeShimPlugin],
  });
}

async function main() {
  fs.rmSync(WWW_DIR, { recursive: true, force: true });
  fs.mkdirSync(WWW_DIR, { recursive: true });

  await bundleRuntime();
  copyDirSync(path.join(REWRITE_ROOT, "public/vendor"), path.join(WWW_DIR, "vendor"));
  copyDirSync(PAGES_DIR, WWW_DIR);

  const bundleSizeKb = (fs.statSync(path.join(WWW_DIR, "js/mobile-runtime.js")).size / 1024).toFixed(1);
  console.log(`[build-web] Done! mobile-runtime.js = ${bundleSizeKb} KB, output -> ${WWW_DIR}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
