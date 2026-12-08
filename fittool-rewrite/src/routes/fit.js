import express from "express";
import { simulateRun } from "../fit/simulator.js";
import { encodeFitBuffer } from "../fit/encoder.js";
import { archiveFitFile } from "../fit/archive.js";

const router = express.Router();

router.post("/api/preview", (req, res) => {
  try {
    const sim = simulateRun(req.body || {});
    return res.json({
      totalDistanceMeters: sim.totalDistanceMeters,
      totalDurationSec: sim.totalDurationSec,
      samples: sim.samples,
      calories: sim.calories,
      avgHeartRate: sim.avgHeartRate,
      avgCadence: sim.avgCadence,
      totalAscent: sim.totalAscent,
      avgPower: sim.avgPower,
      lapsUsed: sim.lapsUsed,
      lapMeters: sim.lapMeters,
      includeHr: sim.includeHr,
      includeAscent: sim.includeAscent,
      includePower: sim.includePower,
      includeDynamics: sim.includeDynamics,
    });
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error("[FIT] 生成预览失败:", err);
    return res.status(500).json({ error: "生成预览失败" });
  }
});

router.post("/api/generate-fit", (req, res) => {
  try {
    const body = req.body || {};
    const rawVariant = Number(body.variantIndex);
    const variantIndex = Number.isFinite(rawVariant) && rawVariant > 0 ? Math.floor(rawVariant) : 1;

    const sim = simulateRun(body);
    const fitBuffer = encodeFitBuffer(sim);

    const kmLabel = Math.max(1, Math.round(sim.totalDistanceMeters / 1000));
    const datePrefix = `${sim.startDate.getMonth() + 1}月${sim.startDate.getDate()}号`;
    const fileName = `${datePrefix} ${kmLabel}km${variantIndex > 1 ? `(${variantIndex})` : ""}.fit`;

    res.setHeader("Content-Type", "application/vnd.ant.fit");
    res.setHeader("X-Real-Distance", String(Math.round(sim.totalDistanceMeters)));
    res.setHeader("X-Used-Laps", String(sim.lapsUsed));
    res.setHeader("X-Duration", String(Math.round(sim.totalDurationSec)));
    res.setHeader("X-Avg-Hr", String(sim.avgHeartRate));
    res.setHeader("X-Avg-Cadence", String(sim.avgCadence));
    res.setHeader("X-Ascent", String(sim.totalAscent));
    res.setHeader("X-Avg-Power", String(sim.avgPower));
    res.setHeader("X-Calories", String(sim.calories));
    res.setHeader("X-File-Name", encodeURIComponent(fileName));
    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`
    );

    const archivedPath = archiveFitFile(
      fitBuffer,
      fileName,
      sim.loopedPoints,
      sim.totalDistanceMeters,
      sim.startDate,
      { saveRoot: body.saveRoot, saveMode: body.saveMode }
    );
    if (archivedPath) {
      res.setHeader("X-File-Path", encodeURIComponent(archivedPath));
    }
    return res.send(fitBuffer);
  } catch (err) {
    if (err.statusCode === 400) {
      return res.status(400).json({ error: err.message });
    }
    console.error("[FIT] 生成 FIT 文件失败:", err);
    return res.status(500).json({ error: "生成 FIT 文件失败" });
  }
});

export default router;
