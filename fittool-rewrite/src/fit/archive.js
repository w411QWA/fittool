import fs from "fs";
import path from "path";
import { CLOUD_ONLY, desktopDir, loadCampuses } from "../config.js";
import { haversineDistance } from "../utils/geo.js";
import { unzipBuffer, zipStore } from "../utils/zip.js";

const CAMPUSES = loadCampuses();

export function classifyDistance(distanceMeters) {
  const km = Math.max(2, Math.floor(distanceMeters / 1000));
  return `${km}km跑步数据`;
}

export function matchCampus(lat, lng) {
  let nearest = null;
  let minDist = Infinity;
  for (const campus of CAMPUSES) {
    if (!Number.isFinite(campus.lat) || !Number.isFinite(campus.lng)) continue;
    const dist = haversineDistance(lat, lng, campus.lat, campus.lng);
    if (dist < minDist) {
      minDist = dist;
      nearest = campus;
    }
  }
  return nearest && minDist <= 5000 ? nearest.name : "校园跑";
}

export function weekFolder(date) {
  const d = new Date(date);
  const mondayOffset = (d.getDay() + 6) % 7;
  const mon = new Date(d.getTime() - mondayOffset * 86400000);
  const sun = new Date(mon.getTime() + 6 * 86400000);
  const fmt = (x) => `${x.getMonth() + 1}月${x.getDate()}日`;
  return `${fmt(mon)}-${fmt(sun)}`;
}

export function archiveFitFile(buffer, fileName, points, distanceMeters, startDate, opts = {}) {
  if (CLOUD_ONLY) return null;
  try {
    const customRoot = typeof opts.saveRoot === "string" ? opts.saveRoot.trim() : "";
    const rootDir = customRoot || path.join(desktopDir(), "跑步文件夹");
    const saveMode = opts.saveMode === "zip" ? "zip" : "folder";

    let avgLat = 0;
    let avgLng = 0;
    for (const pt of points) {
      avgLat += pt.lat;
      avgLng += pt.lng;
    }
    avgLat /= points.length;
    avgLng /= points.length;

    const campus = matchCampus(avgLat, avgLng);
    const distFolder = classifyDistance(distanceMeters);
    const week = weekFolder(startDate);

    if (saveMode === "zip") {
      fs.mkdirSync(rootDir, { recursive: true });
      const zipPath = path.join(rootDir, "FitTool-导出.zip");
      let entries = [];
      if (fs.existsSync(zipPath)) {
        try {
          entries = unzipBuffer(fs.readFileSync(zipPath));
        } catch {
          entries = [];
        }
      }
      let entryName = `${campus}/${distFolder}/${week}/${fileName}`;
      if (entries.some((e) => e.name === entryName)) {
        const parsed = path.parse(fileName);
        const hhmm =
          String(startDate.getHours()).padStart(2, "0") +
          String(startDate.getMinutes()).padStart(2, "0");
        entryName = `${campus}/${distFolder}/${week}/${parsed.name}_${hhmm}${parsed.ext}`;
      }
      entries.push({ name: entryName, data: Buffer.from(buffer) });
      fs.writeFileSync(zipPath, zipStore(entries));
      return zipPath;
    }

    const targetDir = path.join(rootDir, campus, distFolder, week);
    fs.mkdirSync(targetDir, { recursive: true });

    let filePath = path.join(targetDir, fileName);
    if (fs.existsSync(filePath)) {
      const parsed = path.parse(fileName);
      const hhmm =
        String(startDate.getHours()).padStart(2, "0") +
        String(startDate.getMinutes()).padStart(2, "0");
      filePath = path.join(targetDir, `${parsed.name}_${hhmm}${parsed.ext}`);
    }
    fs.writeFileSync(filePath, buffer);
    return filePath;
  } catch (err) {
    console.error("[FitTool] 归档失败:", err);
    return null;
  }
}
