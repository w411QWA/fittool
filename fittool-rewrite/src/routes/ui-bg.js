import express from "express";
import fs from "fs";
import path from "path";
import { UI_BG_DIR, readJsonSafe } from "../config.js";

const router = express.Router();

const UI_BG_META_FILE = path.join(UI_BG_DIR, "ui-bg.json");
const UI_BG_IMG_FILE = path.join(UI_BG_DIR, "ui-bg.png");

router.get("/api/ui-bg/info", (_req, res) => {
  const meta = readJsonSafe(UI_BG_META_FILE) || {};
  return res.json({
    ok: true,
    hasImage: fs.existsSync(UI_BG_IMG_FILE),
    opacity: Number(meta.opacity) || 60,
    fit: meta.fit === "contain" ? "contain" : "cover",
    offsetX: Number(meta.offsetX) || 0,
    offsetY: Number(meta.offsetY) || 0,
    version: meta.version || 0,
    dir: UI_BG_DIR,
  });
});

router.get("/api/ui-bg/image", (_req, res) => {
  if (!fs.existsSync(UI_BG_IMG_FILE)) return res.status(404).end();
  res.setHeader("Cache-Control", "no-store");
  return res.sendFile(UI_BG_IMG_FILE);
});

router.post("/api/ui-bg/save", (req, res) => {
  try {
    const body = req.body || {};
    fs.mkdirSync(UI_BG_DIR, { recursive: true });
    const dataUrl = String(body.dataUrl || "");
    if (dataUrl.startsWith("data:image/")) {
      const commaIdx = dataUrl.indexOf(",");
      fs.writeFileSync(UI_BG_IMG_FILE, Buffer.from(dataUrl.slice(commaIdx + 1), "base64"));
    }
    const meta = {
      opacity: Number(body.opacity) || 60,
      fit: body.fit === "contain" ? "contain" : "cover",
      offsetX: Number(body.offsetX) || 0,
      offsetY: Number(body.offsetY) || 0,
      version: Date.now(),
    };
    fs.writeFileSync(UI_BG_META_FILE, JSON.stringify(meta), "utf8");
    return res.json({ ok: true, dir: UI_BG_DIR, ...meta });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

router.post("/api/ui-bg/clear", (_req, res) => {
  try {
    if (fs.existsSync(UI_BG_IMG_FILE)) fs.unlinkSync(UI_BG_IMG_FILE);
    if (fs.existsSync(UI_BG_META_FILE)) fs.unlinkSync(UI_BG_META_FILE);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: String((err && err.message) || err) });
  }
});

export default router;
