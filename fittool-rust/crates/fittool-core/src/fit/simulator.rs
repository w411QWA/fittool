use crate::geo::{haversine_distance, LatLng, METERS_PER_DEG_LAT};
use crate::rng::FastRng;
use crate::{FitToolError, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SimRequest {
    pub start_time: Option<String>,
    pub points: Option<Vec<LatLng>>,
    pub pace_seconds_per_km: Option<f64>,
    pub hr_rest: Option<f64>,
    pub hr_max: Option<f64>,
    pub lap_count: Option<f64>,
    pub weight_kg: Option<f64>,
    pub height_cm: Option<f64>,
    pub drift_meters: Option<f64>,
    pub wave_meters: Option<f64>,
    pub pace_jitter_sec: Option<f64>,
    pub target_distance_km: Option<f64>,
    pub target_distance_km_jitter: Option<f64>,
    pub target_avg_hr: Option<f64>,
    pub target_cadence: Option<f64>,
    pub ascent_meters: Option<f64>,
    pub avg_power_w: Option<f64>,
    pub target_calories: Option<f64>,
    pub target_avg_hr_jitter: Option<f64>,
    pub target_cadence_jitter: Option<f64>,
    pub ascent_meters_jitter: Option<f64>,
    pub avg_power_w_jitter: Option<f64>,
    pub target_calories_jitter: Option<f64>,
    pub pace_mode: Option<String>,
    pub include_hr: Option<bool>,
    pub include_ascent: Option<bool>,
    pub include_power: Option<bool>,
    pub include_dynamics: Option<bool>,
    pub random_start: Option<bool>,
    pub start_fraction: Option<f64>,
    pub variant_index: Option<f64>,
    pub save_root: Option<String>,
    pub save_mode: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunSample {
    pub time_sec: f64,
    pub distance: f64,
    pub speed: f64,
    pub heart_rate: u8,
    pub lat: f64,
    pub lng: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SimResult {
    pub start_date_ms: i64,
    pub looped_points: Vec<LatLng>,
    pub cleaned_points: Vec<LatLng>,
    pub samples: Vec<RunSample>,
    pub total_distance_meters: f64,
    pub total_duration_sec: f64,
    pub calories: u32,
    pub avg_heart_rate: u8,
    pub max_heart_rate: u8,
    pub min_heart_rate: u8,
    pub avg_speed: f64,
    pub max_speed: f64,
    pub avg_cadence: u16,
    pub target_cadence: Option<f64>,
    pub height_cm: Option<f64>,
    pub total_ascent: u16,
    pub avg_power: u16,
    pub laps_used: f64,
    pub lap_meters: u32,
    pub include_hr: bool,
    pub include_ascent: bool,
    pub include_power: bool,
    pub include_dynamics: bool,
}

pub fn jitter_value(
    rng: &mut FastRng,
    base: Option<f64>,
    jitter: Option<f64>,
    min_val: f64,
    max_val: f64,
) -> Option<f64> {
    let num = base?;
    if !num.is_finite() {
        return None;
    }
    let amp = jitter
        .filter(|j| j.is_finite() && *j > 0.0)
        .map(f64::abs)
        .unwrap_or(0.0);
    let mut val = if amp > 0.0 {
        num + (rng.next_f64() * 2.0 - 1.0) * amp
    } else {
        num
    };
    let (lo, hi) = if min_val <= max_val {
        (min_val, max_val)
    } else {
        (max_val, min_val)
    };
    val = val.clamp(lo, hi);
    Some(val)
}

/// Upward-only `+` jitter (used for distance & ascent so mileage never falls below target).
pub fn jitter_up(
    rng: &mut FastRng,
    base: Option<f64>,
    jitter: Option<f64>,
    min_val: f64,
    max_val: f64,
) -> Option<f64> {
    let num = base?;
    if !num.is_finite() {
        return None;
    }
    let amp = jitter
        .filter(|j| j.is_finite() && *j > 0.0)
        .map(f64::abs)
        .unwrap_or(0.0);
    let mut val = if amp > 0.0 {
        num + rng.next_f64() * amp
    } else {
        num
    };
    let (lo, hi) = if min_val <= max_val {
        (min_val, max_val)
    } else {
        (max_val, min_val)
    };
    val = val.clamp(lo, hi);
    Some(val)
}

pub fn simulate_cadence(
    rng: &mut FastRng,
    speed_ms: f64,
    target_cadence: Option<f64>,
    height_cm: Option<f64>,
) -> u16 {
    if let Some(h) = height_cm.filter(|v| v.is_finite() && (120.0..=220.0).contains(v)) {
        let spd = speed_ms.max(0.4);
        let speed_kmh = spd * 3.6;
        let stride_ratio =
            (0.42 + 0.042 * (speed_kmh - 6.4) + (rng.next_f64() - 0.5) * 0.02).clamp(0.3, 0.72);
        let stride_m = ((h / 100.0) * stride_ratio).clamp(0.45, 1.6);
        let cad = ((spd / stride_m) * 60.0).clamp(140.0, 200.0);
        return cad.round().clamp(120.0, 240.0) as u16;
    }
    let base = target_cadence
        .filter(|v| v.is_finite() && (120.0..=230.0).contains(v))
        .unwrap_or(170.0);
    let speed_adjust = (speed_ms - 2.5) * 8.0 * (base / 170.0);
    let noise = (rng.next_f64() - 0.5) * 6.0;
    (base + speed_adjust + noise).round().clamp(120.0, 240.0) as u16
}

pub fn natural_lap_meters(points: &[LatLng]) -> f64 {
    if points.len() < 2 {
        return 0.0;
    }
    let mut total = 0.0;
    for w in points.windows(2) {
        total += haversine_distance(w[0].lat, w[0].lng, w[1].lat, w[1].lng);
    }
    let first = points[0];
    let last = points[points.len() - 1];
    let gap = haversine_distance(first.lat, first.lng, last.lat, last.lng);
    if gap > 5.0 {
        total += gap;
    }
    total
}

pub fn normalize_laps(raw_laps: Option<f64>, fallback: f64) -> f64 {
    let val = raw_laps
        .filter(|n| n.is_finite() && *n > 0.0)
        .unwrap_or_else(|| if fallback.is_finite() && fallback > 0.0 { fallback } else { 1.0 });
    ((val * 10.0).round() / 10.0).clamp(0.1, 200.0)
}

pub fn laps_for_target_distance(
    points: &[LatLng],
    target_distance_km: Option<f64>,
    fallback_laps: f64,
) -> f64 {
    let fallback = normalize_laps(Some(fallback_laps), 1.0);
    let target_km = match target_distance_km {
        Some(v) if v.is_finite() && v > 0.2 && v < 200.0 => v,
        _ => return fallback,
    };
    let lap_meters = natural_lap_meters(points);
    if lap_meters < 50.0 {
        return fallback;
    }
    let raw = (target_km * 1000.0) / lap_meters;
    let snapped = ((raw - 1e-6) * 10.0).ceil() / 10.0;
    snapped.clamp(0.1, 200.0)
}

/// Rotate start/end position along a closed loop (gap < 30 m). Open A->B routes are untouched.
pub fn rotate_closed_path(points: &[LatLng], fraction: f64) -> Vec<LatLng> {
    if points.len() < 4 {
        return points.to_vec();
    }
    let frac = ((fraction % 1.0) + 1.0) % 1.0;
    if !(frac > 1e-6 && frac < 1.0 - 1e-6) {
        return points.to_vec();
    }
    let first = points[0];
    let last = points[points.len() - 1];
    let gap = haversine_distance(first.lat, first.lng, last.lat, last.lng);
    if gap >= 30.0 {
        return points.to_vec();
    }

    let base = if gap < 3.0 {
        &points[..points.len() - 1]
    } else {
        points
    };
    let n = base.len();
    if n < 3 {
        return points.to_vec();
    }

    let mut cum = Vec::with_capacity(n);
    cum.push(0.0);
    for i in 1..n {
        cum.push(cum[i - 1] + haversine_distance(base[i - 1].lat, base[i - 1].lng, base[i].lat, base[i].lng));
    }
    let closing_dist = haversine_distance(base[n - 1].lat, base[n - 1].lng, base[0].lat, base[0].lng);
    let total_len = cum[n - 1] + closing_dist;
    if !(total_len > 1.0) {
        return points.to_vec();
    }

    let target = total_len * frac;
    let mut idx = 0usize;
    while idx + 1 < n && cum[idx + 1] < target {
        idx += 1;
    }
    let a = base[idx];
    let b = if idx + 1 < n { base[idx + 1] } else { base[0] };
    let next_dist = if idx + 1 < n { cum[idx + 1] } else { total_len };
    let seg_len = (next_dist - cum[idx]).max(1e-6);
    let t = ((target - cum[idx]) / seg_len).clamp(0.0, 1.0);
    let start_pt = LatLng {
        lat: a.lat + (b.lat - a.lat) * t,
        lng: a.lng + (b.lng - a.lng) * t,
    };

    let mut out = Vec::with_capacity(n + 2);
    out.push(start_pt);
    for k in 1..=n {
        out.push(base[(idx + k) % n]);
    }
    out.push(start_pt);
    out
}

pub fn build_loop_points(
    rng: &mut FastRng,
    base_points: &[LatLng],
    laps: f64,
    drift_meters: Option<f64>,
    wave_meters: Option<f64>,
) -> Vec<LatLng> {
    if base_points.len() < 2 {
        return base_points.to_vec();
    }
    let lap_count = if laps.is_finite() && laps > 0.0 { laps } else { 1.0 };
    if (lap_count - 1.0).abs() < 0.001 {
        return base_points.to_vec();
    }
    if lap_count < 1.0 {
        let count = ((((base_points.len() - 1) as f64) * lap_count).round() as usize + 1)
            .clamp(2, base_points.len());
        return base_points[..count].to_vec();
    }

    let first = base_points[0];
    let last = base_points[base_points.len() - 1];
    let gap = haversine_distance(first.lat, first.lng, last.lat, last.lng);
    let mut loop_src = base_points.to_vec();
    if gap > 5.0 {
        loop_src.push(first);
    }

    let drift = drift_meters.filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(1.5);
    let wave = wave_meters.filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(1.2);
    let meters_per_deg_lng =
        (first.lat * std::f64::consts::PI / 180.0).cos().max(0.2) * METERS_PER_DEG_LAT;
    let phase = rng.next_f64() * std::f64::consts::TAU;
    let n = loop_src.len();
    let total_laps_ceil = (lap_count - 1e-9).ceil().max(1.0) as usize;
    let mut result = Vec::with_capacity((n as f64 * lap_count).ceil() as usize + 4);

    let lap_lateral_offset = |lap_idx: usize| -> f64 {
        let denom = total_laps_ceil.saturating_sub(1).max(1) as f64;
        let step = (drift * 0.1).min(0.15 / denom);
        step * (lap_idx as f64 - (total_laps_ceil as f64 - 1.0) / 2.0)
    };

    let mut append_lap = |lap_idx: usize, point_count: usize| {
        let base_offset = lap_lateral_offset(lap_idx);
        for i in 0..point_count.min(n) {
            let cur = loop_src[i];
            let prev = loop_src[if i > 0 { i - 1 } else { n - 2 }];
            let next = loop_src[if i + 1 < n { i + 1 } else { 1 }];
            let dx = (next.lng - prev.lng) * meters_per_deg_lng;
            let dy = (next.lat - prev.lat) * METERS_PER_DEG_LAT;
            let len = dx.hypot(dy);
            let len = if len > 1e-9 { len } else { 1.0 };
            let nx = -dy / len;
            let ny = dx / len;
            let angle = (i as f64 / n as f64) * std::f64::consts::TAU;
            let offset_m = base_offset + wave * 0.1 * (angle + phase).sin();
            result.push(LatLng {
                lat: cur.lat + (ny * offset_m) / METERS_PER_DEG_LAT,
                lng: cur.lng + (nx * offset_m) / meters_per_deg_lng,
            });
        }
    };

    let full_laps = (lap_count + 1e-9).floor() as usize;
    let partial_lap = lap_count - (full_laps as f64);
    for lap in 0..full_laps {
        append_lap(lap, n);
    }
    if partial_lap > 0.02 {
        append_lap(full_laps, ((n as f64) * partial_lap).round().max(2.0) as usize);
    }
    result
}

pub fn dedupe_tiny_steps(points: &[LatLng]) -> Vec<LatLng> {
    if points.len() < 3 {
        return points.to_vec();
    }
    let mut out = Vec::with_capacity(points.len());
    out.push(points[0]);
    for &pt in &points[1..] {
        let prev = *out.last().unwrap();
        if haversine_distance(prev.lat, prev.lng, pt.lat, pt.lng) < 0.5 {
            continue;
        }
        out.push(pt);
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn compute_samples(
    rng: &mut FastRng,
    points: &[LatLng],
    cum_distances: &[f64],
    total_distance_m: f64,
    pace_sec_per_km: f64,
    hr_rest: f64,
    hr_max: f64,
    pace_jitter_sec: f64,
    target_avg_hr: Option<f64>,
    pace_mode: &str,
    raw_block_count: f64,
) -> (Vec<RunSample>, f64) {
    let total_km = total_distance_m / 1000.0;
    let jit_sec = if pace_jitter_sec.is_finite() && pace_jitter_sec > 0.0 {
        pace_jitter_sec
    } else {
        0.0
    };
    let effective_pace = (pace_sec_per_km + (rng.next_f64() * 2.0 - 1.0) * jit_sec).max(60.0);

    let is_step_mode = pace_mode == "step";
    let auto_blocks = ((total_km * 4.0).round() as usize).clamp(4, 24);
    let block_count = (raw_block_count.round().max(1.0) as usize)
        .max(auto_blocks)
        .clamp(1, 60);
    let step_amp = (jit_sec / effective_pace).clamp(0.06, 0.45);
    let mut block_offsets = Vec::with_capacity(block_count);
    for _ in 0..block_count {
        let sign = if rng.next_f64() < 0.5 { -1.0 } else { 1.0 };
        block_offsets.push(sign * step_amp * (0.65 + rng.next_f64() * 0.35));
    }

    let target_duration_sec = (total_km * effective_pace).max(1.0);
    let base_speed_ms = total_distance_m / target_duration_sec;
    let speed_bias = 0.98 + rng.next_f64() * 0.06;
    let phase1 = rng.next_f64() * std::f64::consts::TAU;
    let phase2 = rng.next_f64() * std::f64::consts::TAU;

    let count = points.len();
    let mut speeds = vec![0.0; count];
    let mut heart_rates = vec![0.0; count];
    let mut smoothed_hr = hr_rest;

    for i in 0..count {
        let progress = cum_distances[i] / total_distance_m;
        let speed = if is_step_mode {
            let block_idx = ((progress * block_count as f64).floor() as usize).min(block_count - 1);
            let micro_noise = (rng.next_f64() * 2.0 - 1.0) * step_amp * 0.2;
            (base_speed_ms * speed_bias * (1.0 + block_offsets[block_idx] + micro_noise)).max(0.3)
        } else {
            let wave1 = (progress * std::f64::consts::TAU + phase1).sin() * 0.1;
            let wave2 = (progress * std::f64::consts::PI * 6.0 + phase2).sin() * 0.045;
            (base_speed_ms * speed_bias * (1.0 + wave1 + wave2)).max(0.3)
        };
        speeds[i] = speed;

        let effort_by_speed = (speed / base_speed_ms.max(1e-6)).clamp(0.0, 1.0);
        let fatigue_curve = if progress < 0.1 {
            0.4 + (progress / 0.1) * 0.4
        } else if progress < 0.8 {
            let mid = (progress - 0.1) / 0.7;
            0.8 + (mid * std::f64::consts::TAU).sin() * 0.05
        } else {
            let end = (progress - 0.8) / 0.2;
            0.85 + end * 0.1
        };

        let combined_intensity = (fatigue_curve * 0.7 + effort_by_speed * 0.3).clamp(0.0, 1.0);
        let target_hr = hr_rest + (hr_max - hr_rest) * combined_intensity;
        smoothed_hr += (target_hr - smoothed_hr) * 0.15;
        let hr_noise = (rng.next_f64() - 0.5) * 3.0;
        heart_rates[i] = (smoothed_hr + hr_noise).clamp(hr_rest, hr_max).round();
    }

    if let Some(tgt_hr) = target_avg_hr.filter(|v| v.is_finite() && *v > hr_rest + 5.0 && *v <= hr_max) {
        let current_avg = if count > 0 {
            heart_rates.iter().sum::<f64>() / count as f64
        } else {
            hr_rest
        };
        if current_avg - hr_rest > 1.0 {
            let ratio = (tgt_hr - hr_rest) / (current_avg - hr_rest);
            for hr in heart_rates.iter_mut() {
                *hr = (hr_rest + (*hr - hr_rest) * ratio).clamp(hr_rest, hr_max).round();
            }
            let new_avg = if count > 0 {
                heart_rates.iter().sum::<f64>() / count as f64
            } else {
                hr_rest
            };
            let residual = tgt_hr - new_avg;
            if residual.abs() >= 1.0 {
                let shift = residual.clamp(-20.0, 20.0);
                for hr in heart_rates.iter_mut() {
                    *hr = (*hr + shift).clamp(hr_rest, hr_max).round();
                }
            }
        }
    }

    let mut raw_dt = Vec::with_capacity(count.saturating_sub(1));
    let mut raw_total_time = 0.0;
    for i in 1..count {
        let seg_dist = cum_distances[i] - cum_distances[i - 1];
        let seg_speed = if speeds[i] > 0.0 { speeds[i] } else { base_speed_ms };
        let dt = seg_dist / seg_speed;
        raw_dt.push(dt);
        raw_total_time += dt;
    }

    let time_scale = if raw_total_time > 0.0 {
        target_duration_sec / raw_total_time
    } else {
        1.0
    };

    let mut samples = Vec::with_capacity(count);
    let mut elapsed_sec = 0.0;
    samples.push(RunSample {
        time_sec: 0.0,
        distance: cum_distances[0],
        speed: speeds[0] / time_scale,
        heart_rate: heart_rates[0].clamp(0.0, 255.0) as u8,
        lat: points[0].lat,
        lng: points[0].lng,
    });
    for i in 1..count {
        elapsed_sec += raw_dt[i - 1] * time_scale;
        samples.push(RunSample {
            time_sec: elapsed_sec,
            distance: cum_distances[i],
            speed: speeds[i] / time_scale,
            heart_rate: heart_rates[i].clamp(0.0, 255.0) as u8,
            lat: points[i].lat,
            lng: points[i].lng,
        });
    }

    let total_duration_sec = samples.last().map(|s| s.time_sec).unwrap_or(target_duration_sec);
    (samples, total_duration_sec)
}

pub fn simulate_run(req: &SimRequest) -> Result<SimResult> {
    let mut rng = FastRng::from_entropy();
    simulate_run_with_rng(req, &mut rng)
}

pub fn simulate_run_with_rng(req: &SimRequest, rng: &mut FastRng) -> Result<SimResult> {
    let start_time_str = req
        .start_time
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| FitToolError::bad_request("缺少参数：需要 startTime、至少两个轨迹点 points"))?;
    let points = req
        .points
        .as_deref()
        .filter(|p| p.len() >= 2)
        .ok_or_else(|| FitToolError::bad_request("缺少参数：需要 startTime、至少两个轨迹点 points"))?;
    if points.iter().any(|p| {
        !p.lat.is_finite()
            || !p.lng.is_finite()
            || !(-90.0..=90.0).contains(&p.lat)
            || !(-180.0..=180.0).contains(&p.lng)
    }) {
        return Err(FitToolError::bad_request("轨迹点包含无效或越界的经纬度坐标"));
    }

    let start_dt = DateTime::parse_from_rfc3339(start_time_str)
        .map(|dt| dt.with_timezone(&Utc))
        .map_err(|_| FitToolError::bad_request("startTime 格式不正确"))?;

    let include_hr = req.include_hr.unwrap_or(true);
    let include_ascent = req.include_ascent.unwrap_or(true);
    let include_power = req.include_power.unwrap_or(true);
    let include_dynamics = req.include_dynamics.unwrap_or(true);
    let random_start = req.random_start.unwrap_or(true);

    let height_cm = req
        .height_cm
        .filter(|v| v.is_finite() && (120.0..=220.0).contains(v));
    let weight_kg = req
        .weight_kg
        .filter(|v| v.is_finite() && *v > 30.0 && *v < 150.0)
        .unwrap_or(65.0);

    let pace_sec = req
        .pace_seconds_per_km
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(420.0);
    let hr_rest = req
        .hr_rest
        .filter(|v| v.is_finite())
        .unwrap_or(60.0)
        .clamp(30.0, 200.0);
    let hr_max = req
        .hr_max
        .filter(|v| v.is_finite())
        .unwrap_or(180.0)
        .clamp(hr_rest + 10.0, 240.0);
    let base_laps = normalize_laps(req.lap_count, 1.0);

    let eff_distance_km = jitter_up(rng, req.target_distance_km, req.target_distance_km_jitter, 0.2, 200.0);
    let eff_avg_hr = jitter_value(rng, req.target_avg_hr, req.target_avg_hr_jitter, 70.0_f64.min(hr_max), hr_max);
    let eff_cadence = jitter_value(rng, req.target_cadence, req.target_cadence_jitter, 120.0, 230.0);
    let eff_ascent = jitter_up(rng, req.ascent_meters, req.ascent_meters_jitter, 0.0, 5000.0);
    let eff_power = jitter_value(rng, req.avg_power_w, req.avg_power_w_jitter, 30.0, 900.0);
    let eff_calories = jitter_value(rng, req.target_calories, req.target_calories_jitter, 0.0, 20000.0);

    let rot_frac = if random_start {
        req.start_fraction
            .filter(|v| v.is_finite())
            .unwrap_or_else(|| rng.next_f64())
    } else {
        0.0
    };
    let rotated_points = if rot_frac > 0.0 {
        rotate_closed_path(points, rot_frac)
    } else {
        points.to_vec()
    };

    let laps_used = laps_for_target_distance(&rotated_points, eff_distance_km, base_laps);
    let looped_points = build_loop_points(
        rng,
        &rotated_points,
        laps_used,
        req.drift_meters,
        req.wave_meters,
    );
    let cleaned_points = dedupe_tiny_steps(&looped_points);
    if cleaned_points.len() < 2 {
        return Err(FitToolError::bad_request("轨迹距离为 0，请绘制更长的路线"));
    }

    let mut cum_distances = Vec::with_capacity(cleaned_points.len());
    cum_distances.push(0.0);
    let mut total_distance_meters = 0.0;
    for w in cleaned_points.windows(2) {
        total_distance_meters += haversine_distance(w[0].lat, w[0].lng, w[1].lat, w[1].lng);
        cum_distances.push(total_distance_meters);
    }
    if !total_distance_meters.is_finite() || total_distance_meters <= 0.0 {
        return Err(FitToolError::bad_request("轨迹距离为 0，请绘制更长的路线"));
    }

    let auto_calories = (weight_kg * (total_distance_meters / 1000.0) * 1.036).round().max(1.0) as u32;
    let calories = eff_calories
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.round() as u32)
        .unwrap_or(auto_calories);

    let pace_mode = req.pace_mode.as_deref().unwrap_or("smooth");
    let (samples, total_duration_sec) = compute_samples(
        rng,
        &cleaned_points,
        &cum_distances,
        total_distance_meters,
        pace_sec,
        hr_rest,
        hr_max,
        req.pace_jitter_sec.unwrap_or(0.0),
        eff_avg_hr,
        pace_mode,
        laps_used,
    );

    let mut hr_sum = 0u64;
    let mut max_hr = 0u8;
    let mut min_hr = u8::MAX;
    let mut max_speed = 0.0f64;
    for s in &samples {
        hr_sum += s.heart_rate as u64;
        if s.heart_rate > max_hr {
            max_hr = s.heart_rate;
        }
        if s.heart_rate < min_hr {
            min_hr = s.heart_rate;
        }
        if s.speed > max_speed {
            max_speed = s.speed;
        }
    }

    let avg_heart_rate = if include_hr && !samples.is_empty() {
        ((hr_sum as f64) / (samples.len() as f64)).round().clamp(0.0, 255.0) as u8
    } else {
        0
    };
    let max_heart_rate = if include_hr && !samples.is_empty() { max_hr } else { 0 };
    let min_heart_rate = if include_hr && !samples.is_empty() { min_hr } else { 0 };

    let avg_speed = if total_duration_sec > 0.0 {
        total_distance_meters / total_duration_sec
    } else {
        2.5
    };
    let resolved_max_speed = if max_speed > 0.0 { max_speed } else { avg_speed };
    let avg_cadence = simulate_cadence(rng, avg_speed, eff_cadence, height_cm);
    let total_ascent = if !include_ascent {
        0
    } else {
        eff_ascent
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v.round().clamp(0.0, u16::MAX as f64) as u16)
            .unwrap_or(0)
    };
    let avg_power = if !include_power {
        0
    } else {
        eff_power
            .filter(|v| v.is_finite() && *v > 0.0)
            .map(|v| v.round().clamp(0.0, u16::MAX as f64) as u16)
            .unwrap_or_else(|| (95.0 + avg_speed * 55.0).round().clamp(90.0, u16::MAX as f64) as u16)
    };

    Ok(SimResult {
        start_date_ms: start_dt.timestamp_millis(),
        looped_points,
        cleaned_points,
        samples,
        total_distance_meters,
        total_duration_sec,
        calories,
        avg_heart_rate,
        max_heart_rate,
        min_heart_rate,
        avg_speed,
        max_speed: resolved_max_speed,
        avg_cadence,
        target_cadence: eff_cadence,
        height_cm,
        total_ascent,
        avg_power,
        laps_used,
        lap_meters: natural_lap_meters(&rotated_points).round() as u32,
        include_hr,
        include_ascent,
        include_power,
        include_dynamics,
    })
}
