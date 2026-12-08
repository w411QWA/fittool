import { haversineDistance } from "../utils/geo.js";

const METERS_PER_DEG_LAT = 111320;

export function jitterValue(base, jitter, minVal, maxVal) {
  const num = Number(base);
  if (!Number.isFinite(num)) return undefined;
  const rawJit = Number(jitter);
  const amp = Number.isFinite(rawJit) && rawJit > 0 ? Math.abs(rawJit) : 0;
  let val = amp > 0 ? num + (Math.random() * 2 - 1) * amp : num;
  if (Number.isFinite(minVal)) val = Math.max(minVal, val);
  if (Number.isFinite(maxVal)) val = Math.min(maxVal, val);
  return val;
}

export function jitterUp(base, jitter, minVal, maxVal) {
  const num = Number(base);
  if (!Number.isFinite(num)) return undefined;
  const rawJit = Number(jitter);
  const amp = Number.isFinite(rawJit) && rawJit > 0 ? Math.abs(rawJit) : 0;
  let val = amp > 0 ? num + Math.random() * amp : num;
  if (Number.isFinite(minVal)) val = Math.max(minVal, val);
  if (Number.isFinite(maxVal)) val = Math.min(maxVal, val);
  return val;
}

export function simulateCadence(speedMs, targetCadence, heightCm) {
  const h = Number(heightCm);
  if (Number.isFinite(h) && h >= 120 && h <= 220) {
    const spd = Math.max(0.4, Number(speedMs) || 0);
    const speedKmh = spd * 3.6;
    let strideRatio = 0.42 + 0.042 * (speedKmh - 6.4);
    strideRatio = Math.max(0.3, Math.min(0.72, strideRatio + (Math.random() - 0.5) * 0.02));
    const strideM = Math.max(0.45, Math.min(1.6, (h / 100) * strideRatio));
    const cad = Math.max(140, Math.min(200, (spd / strideM) * 60));
    return Math.max(120, Math.min(240, Math.round(cad)));
  }
  const num = Number(targetCadence);
  const base = Number.isFinite(num) && num >= 120 && num <= 230 ? num : 170;
  const speedAdjust = (speedMs - 2.5) * 8 * (base / 170);
  const noise = (Math.random() - 0.5) * 6;
  return Math.max(120, Math.min(240, Math.round(base + speedAdjust + noise)));
}

export function scalePointsToDistance(points, targetMeters) {
  if (!points || points.length < 2) return points || [];
  const target = Number(targetMeters);
  if (!Number.isFinite(target) || target <= 0) return points;
  const origin = points[0];
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineDistance(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  if (total < 1) return points;
  const scale = Math.max(0.2, Math.min(8, target / total));
  return points.map((pt) => ({
    lat: origin.lat + (pt.lat - origin.lat) * scale,
    lng: origin.lng + (pt.lng - origin.lng) * scale,
  }));
}

export function naturalLapMeters(points) {
  if (!points || points.length < 2) return 0;
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += haversineDistance(points[i - 1].lat, points[i - 1].lng, points[i].lat, points[i].lng);
  }
  const first = points[0];
  const last = points[points.length - 1];
  const gap = haversineDistance(first.lat, first.lng, last.lat, last.lng);
  if (gap > 5) total += gap;
  return total;
}

export function normalizeLaps(rawLaps, fallback = 1) {
  const n = Number(rawLaps);
  const fb = Number(fallback);
  const val = Number.isFinite(n) && n > 0 ? n : Number.isFinite(fb) && fb > 0 ? fb : 1;
  return Math.max(0.1, Math.min(200, Math.round(val * 10) / 10));
}

export function lapsForTargetDistance(points, targetDistanceKm, fallbackLaps) {
  const targetKm = Number(targetDistanceKm);
  const lapMeters = naturalLapMeters(points);
  const fallback = normalizeLaps(fallbackLaps, 1);
  if (!Number.isFinite(targetKm) || targetKm <= 0.2 || targetKm >= 200 || lapMeters < 50) {
    return fallback;
  }
  const raw = (targetKm * 1000) / lapMeters;
  const snapped = Math.ceil((raw - 1e-6) * 10) / 10;
  return Math.max(0.1, Math.min(200, snapped));
}

export function rotateClosedPath(points, fraction) {
  if (!points || points.length < 4) return points || [];
  const frac = ((Number(fraction) % 1) + 1) % 1;
  if (!(frac > 1e-6 && frac < 1 - 1e-6)) return points;

  const first = points[0];
  const last = points[points.length - 1];
  const gap = haversineDistance(first.lat, first.lng, last.lat, last.lng);
  // 仅闭合环（操场/环线，首尾 < 30m）旋转起终点；开放路线 A->B 不动首尾
  if (gap >= 30) return points;

  const base = gap < 3 ? points.slice(0, points.length - 1) : points.slice();
  const n = base.length;
  if (n < 3) return points;

  const cum = [0];
  for (let i = 1; i < n; i++) {
    cum.push(cum[i - 1] + haversineDistance(base[i - 1].lat, base[i - 1].lng, base[i].lat, base[i].lng));
  }
  const closingDist = haversineDistance(base[n - 1].lat, base[n - 1].lng, base[0].lat, base[0].lng);
  const totalLen = cum[n - 1] + closingDist;
  if (!(totalLen > 1)) return points;

  const target = totalLen * frac;
  let idx = 0;
  while (idx + 1 < n && cum[idx + 1] < target) idx++;

  const a = base[idx];
  const b = idx + 1 < n ? base[idx + 1] : base[0];
  const nextDist = idx + 1 < n ? cum[idx + 1] : totalLen;
  const segLen = Math.max(1e-6, nextDist - cum[idx]);
  const t = Math.min(1, Math.max(0, (target - cum[idx]) / segLen));
  const startPt = {
    lat: a.lat + (b.lat - a.lat) * t,
    lng: a.lng + (b.lng - a.lng) * t,
  };

  const out = [startPt];
  for (let k = 1; k <= n; k++) {
    out.push(base[(idx + k) % n]);
  }
  out.push({ lat: startPt.lat, lng: startPt.lng });
  return out;
}

export function buildClosedBasePoints(points) {
  if (!points || points.length < 2) return points || [];
  return points;
}

export function buildLoopPoints(basePoints, laps, options = {}) {
  const closedBase = buildClosedBasePoints(basePoints);
  if (!closedBase || closedBase.length < 2) return closedBase || [];

  const lapCount = Number.isFinite(Number(laps)) && Number(laps) > 0 ? Number(laps) : 1;
  if (Math.abs(lapCount - 1) < 0.001) {
    return closedBase;
  }
  if (lapCount < 1) {
    const count = Math.max(
      2,
      Math.min(closedBase.length, Math.round((closedBase.length - 1) * lapCount) + 1)
    );
    return closedBase.slice(0, count);
  }

  const first = closedBase[0];
  const last = closedBase[closedBase.length - 1];
  const gap = haversineDistance(first.lat, first.lng, last.lat, last.lng);
  const loopSrc = gap > 5 ? closedBase.concat([{ lat: first.lat, lng: first.lng }]) : closedBase;

  const rawDrift = Number(options.driftMeters);
  const driftMeters = Number.isFinite(rawDrift) && rawDrift >= 0 ? rawDrift : 1.5;
  const rawWave = Number(options.waveMeters);
  const waveMeters = Number.isFinite(rawWave) && rawWave >= 0 ? rawWave : 1.2;

  const metersPerDegLng = Math.cos((first.lat * Math.PI) / 180) * METERS_PER_DEG_LAT;
  const phase = Math.random() * Math.PI * 2;
  const n = loopSrc.length;
  const result = [];
  const totalLapsCeil = Math.ceil(lapCount - 1e-9);

  const lapLateralOffset = (lapIdx) => {
    const denom = Math.max(1, totalLapsCeil - 1);
    const step = Math.min(driftMeters * 0.1, 0.15 / denom);
    return step * (lapIdx - (totalLapsCeil - 1) / 2);
  };

  const appendLap = (lapIdx, pointCount) => {
    const baseOffset = lapLateralOffset(lapIdx);
    for (let i = 0; i < pointCount; i++) {
      const cur = loopSrc[i];
      const prev = loopSrc[i > 0 ? i - 1 : n - 2];
      const next = loopSrc[i < n - 1 ? i + 1 : 1];
      const dx = (next.lng - prev.lng) * metersPerDegLng;
      const dy = (next.lat - prev.lat) * METERS_PER_DEG_LAT;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const angle = (i / n) * Math.PI * 2;
      const offsetM = baseOffset + waveMeters * 0.1 * Math.sin(angle + phase);
      result.push({
        lat: cur.lat + (ny * offsetM) / METERS_PER_DEG_LAT,
        lng: cur.lng + (nx * offsetM) / metersPerDegLng,
      });
    }
  };

  const fullLaps = Math.floor(lapCount + 1e-9);
  const partialLap = lapCount - fullLaps;
  for (let lap = 0; lap < fullLaps; lap++) {
    appendLap(lap, n);
  }
  if (partialLap > 0.02) {
    appendLap(fullLaps, Math.max(2, Math.round(n * partialLap)));
  }
  return result;
}

export function dedupeTinySteps(points) {
  if (!points || points.length < 3) return points || [];
  const out = [points[0]];
  for (let i = 1; i < points.length; i++) {
    const prev = out[out.length - 1];
    if (haversineDistance(prev.lat, prev.lng, points[i].lat, points[i].lng) < 0.5) {
      continue;
    }
    out.push(points[i]);
  }
  return out;
}

export function computeSamples(
  points,
  cumDistances,
  totalDistanceM,
  paceSecPerKm,
  hrRest,
  hrMax,
  paceJitterSec,
  options = {}
) {
  const totalKm = totalDistanceM / 1000;
  const rawJit = Number(paceJitterSec);
  const jitSec = Number.isFinite(rawJit) && rawJit > 0 ? rawJit : 0;
  const effectivePace = paceSecPerKm + (Math.random() * 2 - 1) * jitSec;

  const isStepMode = Boolean(options && options.paceMode === "step");
  const blockCount = Math.max(
    1,
    Math.min(
      60,
      Math.max(
        Math.round(Number(options && options.blockCount) || 1),
        Math.min(24, Math.max(4, Math.round(totalKm * 4)))
      )
    )
  );
  const stepAmp = paceSecPerKm > 0 ? Math.max(jitSec / paceSecPerKm, 0.06) : 0.06;
  const blockOffsets = [];
  for (let i = 0; i < blockCount; i++) {
    const sign = Math.random() < 0.5 ? -1 : 1;
    blockOffsets.push(sign * stepAmp * (0.65 + Math.random() * 0.35));
  }

  const targetDurationSec = totalKm * effectivePace;
  const baseSpeedMs = totalDistanceM / targetDurationSec;
  const speedBias = 0.98 + Math.random() * 0.06;
  const phase1 = Math.random() * Math.PI * 2;
  const phase2 = Math.random() * Math.PI * 2;

  const count = points.length;
  const speeds = new Array(count);
  const heartRates = new Array(count);
  let smoothedHr = hrRest;

  for (let i = 0; i < count; i++) {
    const progress = cumDistances[i] / totalDistanceM;
    let speed;
    if (isStepMode) {
      const blockIdx = Math.min(blockCount - 1, Math.floor(progress * blockCount));
      const microNoise = (Math.random() * 2 - 1) * stepAmp * 0.2;
      speed = baseSpeedMs * speedBias * (1 + blockOffsets[blockIdx] + microNoise);
    } else {
      const wave1 = Math.sin(progress * Math.PI * 2 + phase1) * 0.1;
      const wave2 = Math.sin(progress * Math.PI * 6 + phase2) * 0.045;
      speed = baseSpeedMs * speedBias * (1 + wave1 + wave2);
    }
    speeds[i] = speed;

    const effortBySpeed = Math.min(1, Math.max(0, speed / (baseSpeedMs || 1e-6)));
    let fatigueCurve;
    if (progress < 0.1) {
      fatigueCurve = 0.4 + (progress / 0.1) * 0.4;
    } else if (progress < 0.8) {
      const mid = (progress - 0.1) / 0.7;
      fatigueCurve = 0.8 + Math.sin(mid * Math.PI * 2) * 0.05;
    } else {
      const end = (progress - 0.8) / 0.2;
      fatigueCurve = 0.85 + end * 0.1;
    }

    const combinedIntensity = Math.min(1, Math.max(0, fatigueCurve * 0.7 + effortBySpeed * 0.3));
    const targetHr = hrRest + (hrMax - hrRest) * combinedIntensity;
    smoothedHr += (targetHr - smoothedHr) * 0.15;
    const hrNoise = (Math.random() - 0.5) * 3;
    heartRates[i] = Math.round(Math.min(hrMax, Math.max(hrRest, smoothedHr + hrNoise)));
  }

  const targetAvgHr = Number(options && options.targetAvgHr);
  if (Number.isFinite(targetAvgHr) && targetAvgHr > hrRest + 5 && targetAvgHr <= hrMax) {
    let hrSum = 0;
    for (let i = 0; i < count; i++) hrSum += heartRates[i];
    const currentAvg = count ? hrSum / count : hrRest;
    if (currentAvg - hrRest > 1) {
      const ratio = (targetAvgHr - hrRest) / (currentAvg - hrRest);
      for (let i = 0; i < count; i++) {
        const scaled = hrRest + (heartRates[i] - hrRest) * ratio;
        heartRates[i] = Math.round(Math.min(hrMax, Math.max(hrRest, scaled)));
      }
      let newSum = 0;
      for (let i = 0; i < count; i++) newSum += heartRates[i];
      const newAvg = count ? newSum / count : hrRest;
      const residual = targetAvgHr - newAvg;
      if (Math.abs(residual) >= 1) {
        const shift = Math.max(-20, Math.min(20, residual));
        for (let i = 0; i < count; i++) {
          heartRates[i] = Math.round(Math.min(hrMax, Math.max(hrRest, heartRates[i] + shift)));
        }
      }
    }
  }

  const rawDt = new Array(Math.max(0, count - 1));
  let rawTotalTime = 0;
  for (let i = 1; i < count; i++) {
    const segDist = cumDistances[i] - cumDistances[i - 1];
    const segSpeed = speeds[i] > 0 ? speeds[i] : baseSpeedMs;
    const dt = segDist / segSpeed;
    rawDt[i - 1] = dt;
    rawTotalTime += dt;
  }

  const timeScale = rawTotalTime > 0 ? targetDurationSec / rawTotalTime : 1;
  const samples = [];
  let elapsedSec = 0;

  samples.push({
    timeSec: 0,
    distance: cumDistances[0],
    speed: speeds[0] / timeScale,
    heartRate: heartRates[0],
    lat: points[0].lat,
    lng: points[0].lng,
  });

  for (let i = 1; i < count; i++) {
    elapsedSec += rawDt[i - 1] * timeScale;
    samples.push({
      timeSec: elapsedSec,
      distance: cumDistances[i],
      speed: speeds[i] / timeScale,
      heartRate: heartRates[i],
      lat: points[i].lat,
      lng: points[i].lng,
    });
  }

  const totalDurationSec = samples.length ? samples[samples.length - 1].timeSec : targetDurationSec;
  return { samples, totalDurationSec };
}

export function simulateRun(body = {}) {
  const {
    startTime,
    points,
    paceSecondsPerKm,
    hrRest: rawHrRest,
    hrMax: rawHrMax,
    lapCount: rawLapCount,
    weightKg: rawWeight,
    heightCm: rawHeightCm,
    driftMeters,
    waveMeters,
    paceJitterSec,
    targetDistanceKm,
    targetDistanceKmJitter,
    targetAvgHr,
    targetCadence,
    ascentMeters,
    avgPowerW,
    targetCalories,
    targetAvgHrJitter,
    targetCadenceJitter,
    ascentMetersJitter,
    avgPowerWJitter,
    targetCaloriesJitter,
    paceMode,
    includeHr: rawIncludeHr,
    includeAscent: rawIncludeAscent,
    includePower: rawIncludePower,
    includeDynamics: rawIncludeDynamics,
    randomStart: rawRandomStart,
    startFraction,
  } = body;

  const includeHr = rawIncludeHr !== false;
  const includeAscent = rawIncludeAscent !== false;
  const includePower = rawIncludePower !== false;
  const includeDynamics = rawIncludeDynamics !== false;
  const randomStart = rawRandomStart !== false;
  const heightCm =
    Number.isFinite(Number(rawHeightCm)) && Number(rawHeightCm) >= 120 && Number(rawHeightCm) <= 220
      ? Number(rawHeightCm)
      : undefined;

  const weightKg =
    Number.isFinite(Number(rawWeight)) && rawWeight > 30 && rawWeight < 150
      ? Number(rawWeight)
      : 65;

  if (!startTime || !points || !Array.isArray(points) || points.length < 2) {
    const err = new Error("缺少参数：需要 startTime、至少两个轨迹点 points");
    err.statusCode = 400;
    throw err;
  }

  const startDate = new Date(startTime);
  if (Number.isNaN(startDate.getTime())) {
    const err = new Error("startTime 格式不正确");
    err.statusCode = 400;
    throw err;
  }

  const paceSec = Number(paceSecondsPerKm) > 0 ? Number(paceSecondsPerKm) : 420;
  const hrRest = Number.isFinite(Number(rawHrRest)) ? Number(rawHrRest) : 60;
  const hrMax = Number.isFinite(Number(rawHrMax)) ? Number(rawHrMax) : 180;
  const baseLaps = normalizeLaps(rawLapCount, 1);

  const effDistanceKm = jitterUp(targetDistanceKm, targetDistanceKmJitter, 0.2, 200);
  const effAvgHr = jitterValue(targetAvgHr, targetAvgHrJitter, 70, hrMax);
  const effCadence = jitterValue(targetCadence, targetCadenceJitter, 120, 230);
  const effAscent = jitterUp(ascentMeters, ascentMetersJitter, 0, 5000);
  const effPower = jitterValue(avgPowerW, avgPowerWJitter, 30, 900);
  const effCalories = jitterValue(targetCalories, targetCaloriesJitter, 0, 20000);

  const rotFrac = randomStart
    ? Number.isFinite(Number(startFraction))
      ? Number(startFraction)
      : Math.random()
    : 0;
  const rotatedPoints = rotFrac > 0 ? rotateClosedPath(points, rotFrac) : points;
  const closedBase = buildClosedBasePoints(rotatedPoints);
  const lapsUsed = lapsForTargetDistance(rotatedPoints, Number(effDistanceKm), baseLaps);
  const loopedPoints = buildLoopPoints(closedBase, lapsUsed, { driftMeters, waveMeters });
  const cleanedPoints = dedupeTinySteps(loopedPoints);

  const cumDistances = [0];
  let totalDistanceMeters = 0;
  for (let i = 1; i < cleanedPoints.length; i++) {
    totalDistanceMeters += haversineDistance(
      cleanedPoints[i - 1].lat,
      cleanedPoints[i - 1].lng,
      cleanedPoints[i].lat,
      cleanedPoints[i].lng
    );
    cumDistances.push(totalDistanceMeters);
  }

  if (totalDistanceMeters === 0) {
    const err = new Error("轨迹距离为 0，请绘制更长的路线");
    err.statusCode = 400;
    throw err;
  }

  const autoCalories = Math.round(weightKg * (totalDistanceMeters / 1000) * 1.036);
  const calories =
    Number.isFinite(Number(effCalories)) && Number(effCalories) > 0
      ? Math.round(Number(effCalories))
      : autoCalories;

  const { samples, totalDurationSec } = computeSamples(
    cleanedPoints,
    cumDistances,
    totalDistanceMeters,
    paceSec,
    hrRest,
    hrMax,
    paceJitterSec,
    {
      targetAvgHr: Number(effAvgHr),
      paceMode: String(paceMode || "smooth"),
      blockCount: lapsUsed,
    }
  );

  let hrSum = 0;
  let maxHr = 0;
  let minHr = 999;
  let maxSpeed = 0;
  for (const s of samples) {
    hrSum += s.heartRate;
    if (s.heartRate > maxHr) maxHr = s.heartRate;
    if (s.heartRate < minHr) minHr = s.heartRate;
    if (s.speed > maxSpeed) maxSpeed = s.speed;
  }

  const avgHeartRate = includeHr && samples.length ? Math.round(hrSum / samples.length) : 0;
  const maxHeartRate = includeHr && samples.length ? maxHr : 0;
  const minHeartRate = includeHr && samples.length ? minHr : 0;
  const avgSpeed = totalDurationSec > 0 ? totalDistanceMeters / totalDurationSec : 2.5;
  const resolvedMaxSpeed = maxSpeed > 0 ? maxSpeed : avgSpeed;
  const avgCadence = simulateCadence(avgSpeed, effCadence, heightCm);
  const totalAscent =
    !includeAscent
      ? 0
      : Number.isFinite(Number(effAscent)) && Number(effAscent) > 0
        ? Math.round(Number(effAscent))
        : 0;
  const avgPower = !includePower
    ? 0
    : Number.isFinite(Number(effPower)) && Number(effPower) > 0
      ? Math.round(Number(effPower))
      : Math.max(90, Math.round(95 + avgSpeed * 55));

  return {
    startDate,
    loopedPoints,
    cleanedPoints,
    samples,
    totalDistanceMeters,
    totalDurationSec,
    calories,
    avgHeartRate,
    maxHeartRate,
    minHeartRate,
    avgSpeed,
    maxSpeed: resolvedMaxSpeed,
    avgCadence,
    targetCadence: effCadence,
    heightCm,
    totalAscent,
    avgPower,
    lapsUsed,
    lapMeters: Math.round(naturalLapMeters(rotatedPoints)),
    includeHr,
    includeAscent,
    includePower,
    includeDynamics,
  };
}
