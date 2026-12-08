import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, "..");
export const PUBLIC_DIR = path.join(ROOT_DIR, "public");
export const DATA_DIR = process.env.FIT_DATA_DIR || ROOT_DIR;
export const CONFIG_FILE = path.join(DATA_DIR, "config.json");
export const TILE_CACHE_DIR = path.join(DATA_DIR, "tile-cache");
export const CODOON_AUTH_FILE = path.join(DATA_DIR, "codoon-auth.json");
export const APP_VERSION = "3.20.80";

export const TIANDITU_IMG_KEY = process.env.TIANDITU_KEY || "41687b357b8bc0819b20475a76adf150";
export const CLOUD_ONLY = process.env.FIT_CLOUD_ONLY === "1";

export function desktopDir() {
  const home = os.homedir();
  const candidates = [
    path.join(home, "Desktop"),
    path.join(home, "OneDrive", "Desktop"),
    path.join(home, "OneDrive", "桌面"),
    path.join(home, "桌面"),
  ];
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // ignore missing directory
    }
  }
  return candidates[0];
}

export const KEEP_TEMPLATE_DIR =
  process.env.KEEP_TEMPLATE_DIR || path.join(DATA_DIR, "keep-templates");

export const UI_BG_DIR = path.join(DATA_DIR, "userbg");

export function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export function loadCampuses() {
  const cfg = readJsonSafe(CONFIG_FILE) || readJsonSafe(path.join(ROOT_DIR, "config.json"));
  return cfg && Array.isArray(cfg.campuses) ? cfg.campuses : [];
}
