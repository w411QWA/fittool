import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const mobilePages = path.join(ROOT, "fittool-mobile", "src", "pages");
const rewritePub = path.join(ROOT, "fittool-rewrite", "public");

const runtimeTag = '<script src="/js/mobile-runtime.js"></script>';
const pwaShim = `<script>
(function(){
  var K='ft_recent_generated_fits_v1';
  window.FitToolMobile={
    isNative:false,platform:'web',version:'3.20.80-pwa',
    getRecentGeneratedFits:function(){try{var a=JSON.parse(localStorage.getItem(K)||'[]');return Array.isArray(a)?a:[];}catch(e){return[];}},
    rememberFit:function(name,b64){try{var a=this.getRecentGeneratedFits();localStorage.setItem(K,JSON.stringify([{name:name,data:b64,time:Date.now()}].concat(a.filter(function(x){return x.name!==name;})).slice(0,3)));}catch(e){}}
  };
})();
</script>`;

function syncMobileToPwa(srcName, dstName) {
  const srcPath = path.join(mobilePages, srcName);
  const dstPath = path.join(rewritePub, dstName);
  let txt = fs.readFileSync(srcPath, "utf8");
  if (!txt.includes(runtimeTag)) {
    throw new Error(`Missing mobile-runtime.js in ${srcName}`);
  }
  txt = txt.replace(runtimeTag, pwaShim);
  txt = txt.replace(/href="\/index\.html"/g, 'href="/draw"');
  txt = txt.replace(/location\.href = '\/index\.html'/g, "location.href = '/draw'");
  fs.writeFileSync(dstPath, txt, "utf8");
  console.log(`[sync-pages] ${srcName} -> ${dstName} (${txt.length} bytes)`);
}

syncMobileToPwa("index.html", "draw.html");
syncMobileToPwa("m.html", "m.html");
syncMobileToPwa("codoon-upload.html", "codoon-upload.html");
