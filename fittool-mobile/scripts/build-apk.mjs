import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MOBILE_ROOT = path.resolve(__dirname, "..");
const ANDROID_DIR = path.join(MOBILE_ROOT, "android");
const DIST_DIR = path.join(MOBILE_ROOT, "dist");

const env = {
  ...process.env,
  JAVA_HOME: process.env.JAVA_HOME || "C:\\Program Files\\Java\\jdk-17",
  ANDROID_HOME: process.env.ANDROID_HOME || "C:\\Android\\Sdk",
  ANDROID_SDK_ROOT: process.env.ANDROID_SDK_ROOT || "C:\\Android\\Sdk",
};
env.PATH = `${path.join(env.JAVA_HOME, "bin")};${env.PATH || ""}`;

const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
const res = spawnSync(gradlew, ["assembleRelease", "--no-daemon"], {
  cwd: ANDROID_DIR,
  env,
  stdio: "inherit",
  shell: process.platform === "win32",
});

if (res.status !== 0) {
  process.exit(res.status || 1);
}

const srcApk = path.join(ANDROID_DIR, "app/build/outputs/apk/release/app-release.apk");
fs.mkdirSync(DIST_DIR, { recursive: true });
const outApk = path.join(DIST_DIR, "FitTool-3.20.80-Android.apk");
fs.copyFileSync(srcApk, outApk);
console.log(`[build-apk] Ready -> ${outApk} (${(fs.statSync(outApk).size / 1048576).toFixed(2)} MB)`);
