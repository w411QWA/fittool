import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const mobilePages = path.join(ROOT, "fittool-mobile", "src", "pages");
const rustPublic = path.join(ROOT, "fittool-rust", "public");

const runtimeTag = '<script src="/js/mobile-runtime.js"></script>';
const desktopShim = `<script>
(function(){
  var K='ft_recent_generated_fits_v1';
  window.FitToolMobile={
    isNative:false,platform:'desktop',version:'3.20.80-desktop',
    getRecentGeneratedFits:function(){try{var a=JSON.parse(localStorage.getItem(K)||'[]');return Array.isArray(a)?a:[];}catch(e){return[];}},
    rememberFit:function(name,b64){try{var a=this.getRecentGeneratedFits();localStorage.setItem(K,JSON.stringify([{name:name,data:b64,time:Date.now()}].concat(a.filter(function(x){return x.name!==name;})).slice(0,3)));}catch(e){}}
  };
})();
</script>`;

function syncCodoonForDesktop(srcName, dstName) {
  const srcPath = path.join(mobilePages, srcName);
  const dstPath = path.join(rustPublic, dstName);
  let txt = fs.readFileSync(srcPath, "utf8");
  if (!txt.includes(runtimeTag)) {
    throw new Error(`Missing mobile-runtime.js in ${srcName}`);
  }
  txt = txt.replace(runtimeTag, desktopShim);
  // Desktop build has no web/PWA manifest or mobile bottom tab bar (/draw, /m.html)
  txt = txt.replace(/<link\s+rel="manifest"[^>]*>\s*/gi, "");
  txt = txt.replace(/<nav class="app-nav">[\s\S]*?<\/nav>\s*/i, "");
  txt = txt.replace(/location\.href\s*=\s*'\/index\.html'/g, "location.href = '/'");
  txt = txt.replace(/href="\/index\.html"/g, 'href="/"');
  fs.writeFileSync(dstPath, txt, "utf8");
  console.log(`[sync-pages] ${srcName} -> ${dstName} (${txt.length} bytes)`);
}

syncCodoonForDesktop("codoon-upload.html", "codoon-upload.html");
