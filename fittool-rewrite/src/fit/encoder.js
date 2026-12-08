import { Encoder, Profile } from "@garmin/fitsdk";
import { toSemicircles } from "../utils/geo.js";
import { simulateCadence } from "./simulator.js";

function buildKmSplits(samples, totalDistanceMeters, totalDurationSec) {
  const splits = [];
  let startIdx = 0;
  let startDist = 0;
  let startTime = 0;
  let nextKm = 1000;

  for (let i = 1; i < samples.length; i++) {
    if (samples[i].distance >= nextKm && nextKm <= totalDistanceMeters + 1) {
      const prev = samples[i - 1];
      const cur = samples[i];
      const segDist = Math.max(0.001, cur.distance - prev.distance);
      const frac = Math.min(1, Math.max(0, (nextKm - prev.distance) / segDist));
      const crossTime = prev.timeSec + frac * (cur.timeSec - prev.timeSec);
      splits.push({
        a: startIdx,
        b: i,
        startDist,
        startTime,
        endDist: nextKm,
        endTime: crossTime,
      });
      startIdx = i;
      startDist = nextKm;
      startTime = crossTime;
      nextKm += 1000;
    }
  }

  const last = samples[samples.length - 1];
  if (last.distance - startDist > 1) {
    splits.push({
      a: startIdx,
      b: samples.length - 1,
      startDist,
      startTime,
      endDist: last.distance,
      endTime: last.timeSec,
    });
  }

  if (!splits.length) {
    splits.push({
      a: 0,
      b: samples.length - 1,
      startDist: 0,
      startTime: 0,
      endDist: totalDistanceMeters,
      endTime: totalDurationSec,
    });
  }

  return splits;
}

export function encodeFitBuffer(sim) {
  const {
    startDate,
    cleanedPoints,
    samples,
    totalDistanceMeters,
    totalDurationSec,
    calories,
    avgHeartRate,
    maxHeartRate,
    minHeartRate,
    avgSpeed,
    maxSpeed,
    avgCadence,
    targetCadence,
    heightCm,
    totalAscent,
    avgPower,
    includeHr = true,
    includeAscent = true,
    includePower = true,
    includeDynamics = true,
  } = sim;

  const encoder = new Encoder();
  const serialNumber = Math.floor(1000000000 + Math.random() * 8999999999);
  const endDate = new Date(startDate.getTime() + totalDurationSec * 1000);
  const totalCycles = Math.max(1, Math.round((avgCadence * totalDurationSec) / 60));

  encoder.onMesg(Profile.MesgNum.FILE_ID, {
    manufacturer: "garmin",
    product: 3420,
    timeCreated: startDate,
    type: "activity",
    serialNumber,
  });

  encoder.onMesg(Profile.MesgNum.DEVICE_INFO, {
    timestamp: startDate,
    manufacturer: "garmin",
    product: 3420,
    serialNumber,
    deviceIndex: 0,
    sourceType: "local",
    productName: "Forerunner 245",
  });

  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: startDate,
    event: "timer",
    eventType: "start",
    eventGroup: 0,
    data: 0,
  });

  const splits = buildKmSplits(samples, totalDistanceMeters, totalDurationSec);
  for (const split of splits) {
    const lapDist = Math.max(1, split.endDist - split.startDist);
    const lapTime = Math.max(1, Math.round(split.endTime - split.startTime));
    let hrSum = 0;
    let lapMaxHr = 0;
    let lapMaxSpeed = 0;
    let hrCount = 0;

    for (let i = split.a; i <= split.b && i < samples.length; i++) {
      const s = samples[i];
      hrSum += s.heartRate;
      if (s.heartRate > lapMaxHr) lapMaxHr = s.heartRate;
      if (s.speed > lapMaxSpeed) lapMaxSpeed = s.speed;
      hrCount++;
    }

    const lapAvgHr = hrCount ? Math.round(hrSum / hrCount) : avgHeartRate;
    const lapCalories = Math.round(calories * (lapDist / Math.max(1, totalDistanceMeters)));
    const lapSpeed = lapDist / lapTime;
    const lapHalfCadence = Math.round(simulateCadence(lapSpeed, targetCadence, heightCm) / 2);

    const lapMesg = {
      timestamp: new Date(startDate.getTime() + split.endTime * 1000),
      startTime: new Date(startDate.getTime() + split.startTime * 1000),
      totalElapsedTime: lapTime,
      totalTimerTime: lapTime,
      totalDistance: lapDist,
      totalCalories: lapCalories,
      avgSpeed: lapSpeed,
      maxSpeed: lapMaxSpeed || lapSpeed,
      enhancedAvgSpeed: lapSpeed,
      enhancedMaxSpeed: lapMaxSpeed || lapSpeed,
      sport: "running",
      subSport: "generic",
      avgCadence: lapHalfCadence,
      avgRunningCadence: lapHalfCadence,
      totalCycles: Math.max(1, Math.round((lapHalfCadence * 2 * lapTime) / 60)),
      event: "lap",
      eventType: "stop",
      lapTrigger: "distance",
    };
    if (includeHr) {
      lapMesg.avgHeartRate = lapAvgHr;
      lapMesg.maxHeartRate = lapMaxHr || lapAvgHr;
      lapMesg.minHeartRate = lapAvgHr;
    }
    encoder.onMesg(Profile.MesgNum.LAP, lapMesg);
  }

  const sessionMesg = {
    timestamp: endDate,
    startTime: startDate,
    totalElapsedTime: totalDurationSec,
    totalTimerTime: totalDurationSec,
    totalDistance: totalDistanceMeters,
    totalCalories: calories,
    sport: "running",
    subSport: "generic",
    avgSpeed,
    maxSpeed,
    enhancedAvgSpeed: avgSpeed,
    enhancedMaxSpeed: maxSpeed,
    totalCycles,
    totalAscent: includeAscent ? totalAscent : 0,
    avgRunningCadence: Math.round(avgCadence / 2),
    avgCadence: Math.round(avgCadence / 2),
    event: "lap",
    eventType: "stop",
    trigger: "activityEnd",
  };
  if (includeHr) {
    sessionMesg.avgHeartRate = avgHeartRate;
    sessionMesg.maxHeartRate = maxHeartRate;
    sessionMesg.minHeartRate = minHeartRate;
  }
  if (includePower && avgPower > 0) {
    sessionMesg.avgPower = avgPower;
  }
  encoder.onMesg(Profile.MesgNum.SESSION, sessionMesg);

  encoder.onMesg(Profile.MesgNum.ACTIVITY, {
    timestamp: endDate,
    totalTimerTime: totalDurationSec,
    numSessions: 1,
    type: "manual",
  });

  let accCycles = 0;
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i];
    const point = cleanedPoints[i];
    const ts = new Date(startDate.getTime() + sample.timeSec * 1000);
    const cadenceSpm = simulateCadence(sample.speed, targetCadence, heightCm);
    const strideCm = Math.max(40, Math.round((sample.speed / (cadenceSpm / 60)) * 100));
    const power = Math.max(
      90,
      Math.round(avgPower + (sample.speed - avgSpeed) * 55 + (Math.random() - 0.5) * 24)
    );
    const stanceTime = Math.max(
      180,
      Math.round(300 - sample.speed * 22 + (Math.random() - 0.5) * 20)
    );
    const verticalOscillation = Math.max(
      60,
      Math.round(105 - (sample.speed - 2.5) * 8 + (Math.random() - 0.5) * 12)
    );
    const dt = i > 0 ? Math.max(0.2, sample.timeSec - samples[i - 1].timeSec) : 1;
    accCycles += (cadenceSpm / 60) * dt;

    const recMesg = {
      timestamp: ts,
      positionLat: toSemicircles(point.lat),
      positionLong: toSemicircles(point.lng),
      distance: sample.distance,
      speed: sample.speed,
      enhancedSpeed: sample.speed,
      cadence: Math.round(cadenceSpm / 2),
      runningCadence: Math.round(cadenceSpm / 2),
      cycleLength16: strideCm,
      totalCycles: Math.round(accCycles),
    };
    if (includeHr) {
      recMesg.heartRate = sample.heartRate;
    }
    if (includePower) {
      recMesg.power = power;
    }
    if (includeDynamics) {
      recMesg.stanceTime = stanceTime;
      recMesg.verticalOscillation = verticalOscillation;
    }
    encoder.onMesg(Profile.MesgNum.RECORD, recMesg);
  }

  encoder.onMesg(Profile.MesgNum.EVENT, {
    timestamp: endDate,
    event: "timer",
    eventType: "stop",
    eventGroup: 0,
    data: 0,
  });

  return Buffer.from(encoder.close());
}
