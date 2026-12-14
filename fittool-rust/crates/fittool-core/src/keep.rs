use crate::fit::decode_fit;
use crate::geo::{haversine_distance, wgs2gcj};
use crate::rng::fill_secure_random;
use crate::{FitToolError, Result};
use aes::Aes128;
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::{STANDARD as B64_STD, URL_SAFE_NO_PAD as B64_URL};
use base64::Engine;
use cbc::cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use chrono::{DateTime, Utc};
use flate2::write::GzEncoder;
use flate2::Compression;
use md5::{Digest as _, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::Sha256;
use std::collections::BTreeMap;
use std::io::Write;
use subtle::ConstantTimeEq;
use url::Url;

pub const KEEP_BASE_URL: &str = "https://api.gotokeep.com";
pub const KEEP_ENCRYPT_VERSION: &str = "20240725.2";
const CBC_KEY: &[u8; 16] = b"56fe59;82g:d873c";
const CBC_IV: &[u8; 16] = b"2346892432920300";
const LEGACY_SIGN_SALT: &str = "V1QiLCJhbGciOiJIUzI1NiJ9";

type Aes128CbcEnc = cbc::Encryptor<Aes128>;
type Aes128CbcDec = cbc::Decryptor<Aes128>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeepTokenClaims {
    pub uid: String,
    pub exp: Option<i64>,
    pub raw: Value,
}

pub fn cbc_encrypt(data: &[u8]) -> Result<String> {
    let mut buf = vec![0u8; data.len() + 16];
    buf[..data.len()].copy_from_slice(data);
    let ct = Aes128CbcEnc::new(CBC_KEY.into(), CBC_IV.into())
        .encrypt_padded_mut::<Pkcs7>(&mut buf, data.len())
        .map_err(|_| FitToolError::internal("Keep CBC 加密失败"))?;
    Ok(B64_STD.encode(ct))
}

pub fn cbc_decrypt(b64: &str) -> Result<Vec<u8>> {
    let mut raw = B64_STD
        .decode(b64.trim())
        .map_err(|_| FitToolError::bad_request("Keep CBC Base64 解码失败"))?;
    let pt = Aes128CbcDec::new(CBC_KEY.into(), CBC_IV.into())
        .decrypt_padded_mut::<Pkcs7>(&mut raw)
        .map_err(|_| FitToolError::bad_request("Keep CBC 解密失败"))?;
    Ok(pt.to_vec())
}

pub fn login_body(payload: &Value) -> Result<Value> {
    let json_str = serde_json::to_string(payload)
        .map_err(|e| FitToolError::internal(format!("序列化 Keep 登录体失败: {e}")))?;
    Ok(json!({ "body": cbc_encrypt(json_str.as_bytes())? }))
}

pub fn strip_bearer(raw: &str) -> &str {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("Bearer ") {
        rest.trim()
    } else if let Some(rest) = trimmed.strip_prefix("bearer ") {
        rest.trim()
    } else {
        trimmed
    }
}

pub fn token_claims(raw_token: &str) -> Result<KeepTokenClaims> {
    let token = strip_bearer(raw_token);
    let parts: Vec<&str> = token.split('.').collect();
    if parts.len() != 3 || parts[2].is_empty() {
        return Err(FitToolError::bad_request("Invalid Keep session"));
    }
    let payload_bytes = B64_URL
        .decode(parts[1])
        .or_else(|_| {
            // Handle tokens with optional base64 padding
            let unpadded = parts[1].trim_end_matches('=');
            B64_URL.decode(unpadded)
        })
        .map_err(|_| FitToolError::bad_request("Invalid Keep session payload"))?;
    let mut raw: Value = serde_json::from_slice(&payload_bytes)
        .map_err(|_| FitToolError::bad_request("Invalid Keep session JSON"))?;

    let uid = raw
        .get("_id")
        .and_then(Value::as_str)
        .or_else(|| raw.get("uid").and_then(Value::as_str))
        .unwrap_or("")
        .to_string();

    if uid.len() != 24 || !uid.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(FitToolError::bad_request("Invalid Keep user ID"));
    }
    if let Some(obj) = raw.as_object_mut() {
        obj.insert("_id".into(), Value::String(uid.clone()));
    }
    let exp = raw.get("exp").and_then(Value::as_i64);
    Ok(KeepTokenClaims { uid, exp, raw })
}

pub fn normalize_phone(raw: &str) -> String {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() == 11 && digits.starts_with('1') {
        return digits;
    }
    if digits.len() > 11 && digits.starts_with("86") {
        return digits[2..].to_string();
    }
    raw.trim().to_string()
}

/// Derive a deterministic per-account device ID (per-UID or per-phone, no longer sharing one global ID).
pub fn device_id_for(identity: &str) -> String {
    let account_hash = hex::encode(Sha256::digest(identity.to_lowercase().as_bytes()));
    let dev_hash = hex::encode(Sha256::digest(format!("keep:{account_hash}").as_bytes()));
    dev_hash[..16].to_string()
}

fn url_encode_java(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'*' => {
                out.push(*b as char);
            }
            b' ' => out.push('+'),
            _ => {
                out.push('%');
                out.push_str(&format!("{:02X}", b));
            }
        }
    }
    out
}

pub fn request_material(url_str: &str, body_str: &str) -> Result<String> {
    let url = Url::parse(url_str)
        .map_err(|e| FitToolError::bad_request(format!("无效 Keep URL: {e}")))?;
    let mut grouped: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (k, v) in url.query_pairs() {
        grouped
            .entry(k.into_owned())
            .or_default()
            .push(v.into_owned());
    }
    let sorted_query: String = grouped
        .into_iter()
        .map(|(k, vals)| {
            let str_val = if vals.len() == 1 {
                vals[0].clone()
            } else {
                serde_json::to_string(&vals).unwrap_or_default()
            };
            format!("{}={}", k.to_lowercase(), url_encode_java(&str_val))
        })
        .collect::<Vec<_>>()
        .join("&");
    let pathname = if url.path().is_empty() { "/" } else { url.path() };
    Ok(format!("{body_str}{sorted_query}{pathname}"))
}

pub fn legacy_request_signature(url_str: &str, body_str: &str) -> Result<String> {
    let material = format!("{}{}", request_material(url_str, body_str)?, LEGACY_SIGN_SALT);
    let md5_hex = hex::encode(Md5::digest(material.as_bytes()));
    let mut sum: u64 = 0;
    for chunk in md5_hex.as_bytes().chunks(8) {
        let s = std::str::from_utf8(chunk).unwrap_or("0");
        sum = sum.wrapping_add(u64::from_str_radix(s, 16).unwrap_or(0));
    }
    let tail = (sum.wrapping_add(266_001_641_137)) as u32;
    Ok(format!("{md5_hex}{tail:08x}"))
}

pub struct Enigma {
    pub uid: String,
    key: [u8; 32],
    jwt_signature: String,
}

impl Enigma {
    pub fn new(raw_token: &str) -> Result<Self> {
        let claims = token_claims(raw_token)?;
        let token = strip_bearer(raw_token);
        let jwt_sig = token.split('.').nth(2).unwrap_or("").to_string();
        let reordered = format!("{}{}", &claims.uid[13..], &claims.uid[..13]);
        let key_hex = hex::encode(Md5::digest(reordered.as_bytes()));
        let mut key = [0u8; 32];
        key.copy_from_slice(key_hex.as_bytes());
        Ok(Self {
            uid: claims.uid,
            key,
            jwt_signature: jwt_sig,
        })
    }

    pub fn sign(&self, text: &str) -> String {
        let mut hasher = Sha256::new();
        hasher.update(self.key);
        hasher.update(text.as_bytes());
        let digest = hasher.finalize();
        format!("{}A", B64_URL.encode(digest))
    }

    pub fn encrypt(&self, plaintext: &str) -> Result<String> {
        let mut iv = [0u8; 12];
        fill_secure_random(&mut iv);
        self.encrypt_with_iv(plaintext, &iv)
    }

    pub fn encrypt_with_iv(&self, plaintext: &str, iv: &[u8; 12]) -> Result<String> {
        let cipher = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|_| FitToolError::internal("初始化 AES-256-GCM 失败"))?;
        let enc_with_tag = cipher
            .encrypt(Nonce::from_slice(iv), plaintext.as_bytes())
            .map_err(|_| FitToolError::internal("Keep Enigma 加密失败"))?;
        let iv_b64 = B64_URL.encode(iv);
        let sig = self.sign(&format!("{iv_b64}cNARa{}", self.jwt_signature));
        Ok(format!("{iv_b64}.{}.{sig}", B64_URL.encode(enc_with_tag)))
    }

    pub fn decrypt(&self, envelope: &str) -> Result<String> {
        let parts: Vec<&str> = envelope.split('.').collect();
        if parts.len() != 3 {
            return Err(FitToolError::bad_request("Keep 加密信封格式无效"));
        }
        let (iv_b64, data_b64, sig) = (parts[0], parts[1], parts[2]);
        let expected = self.sign(&format!("{iv_b64}cNARa{}", self.jwt_signature));
        if sig.len() != expected.len() || !bool::from(sig.as_bytes().ct_eq(expected.as_bytes())) {
            return Err(FitToolError::bad_request("Keep envelope signature mismatch"));
        }
        let iv = B64_URL
            .decode(iv_b64)
            .map_err(|_| FitToolError::bad_request("Keep IV 解码失败"))?;
        let data_with_tag = B64_URL
            .decode(data_b64)
            .map_err(|_| FitToolError::bad_request("Keep 密文解码失败"))?;
        if iv.len() != 12 || data_with_tag.len() < 16 {
            return Err(FitToolError::bad_request("Keep 密文长度无效"));
        }
        let cipher = Aes256Gcm::new_from_slice(&self.key)
            .map_err(|_| FitToolError::internal("初始化 AES-256-GCM 失败"))?;
        let plain = cipher
            .decrypt(Nonce::from_slice(&iv), data_with_tag.as_slice())
            .map_err(|_| FitToolError::bad_request("Keep 密文解密校验失败"))?;
        String::from_utf8(plain).map_err(|_| FitToolError::bad_request("Keep 明文 UTF-8 无效"))
    }

    pub fn request_signature(&self, url_str: &str, body_str: &str) -> Result<String> {
        let mat = request_material(url_str, body_str)?;
        Ok(self.sign(&format!("{mat}{KEEP_ENCRYPT_VERSION}")))
    }
}

pub fn compressed_json<T: Serialize + ?Sized>(val: &T, encrypt: bool) -> Result<String> {
    let raw = serde_json::to_vec(val)
        .map_err(|e| FitToolError::internal(format!("序列化 JSON 失败: {e}")))?;
    let mut gz = GzEncoder::new(Vec::new(), Compression::new(6));
    gz.write_all(&raw)
        .map_err(|e| FitToolError::internal(format!("Gzip 压缩失败: {e}")))?;
    let mut out = gz
        .finish()
        .map_err(|e| FitToolError::internal(format!("Gzip 结束失败: {e}")))?;
    // Normalize mtime=0 (bytes 4..8) and OS byte=0 (byte 9) for deterministic output
    if out.len() >= 10 {
        out[4] = 0;
        out[5] = 0;
        out[6] = 0;
        out[7] = 0;
        out[9] = 0;
    }
    if encrypt {
        cbc_encrypt(&out)
    } else {
        Ok(B64_STD.encode(&out))
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeepSample {
    pub elapsed_s: f64,
    pub lat: f64,
    pub lon: f64,
    pub cumulative_distance_m: f64,
    pub cumulative_steps: i64,
    pub altitude_m: Option<f64>,
    pub heart_rate: Option<f64>,
    pub power_w: Option<f64>,
    pub stance_time_ms: Option<f64>,
    pub vertical_oscillation_mm: Option<f64>,
    pub cadence_spm: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeepActivity {
    pub started_at: String,
    pub duration_s: f64,
    pub total_duration_s: Option<f64>,
    pub distance_m: f64,
    pub total_steps: i64,
    pub calorie_kcal: Option<f64>,
    pub coordinate_system: String,
    pub display_timezone: Option<String>,
    pub samples: Vec<KeepSample>,
    pub ascent_m: Option<f64>,
}

pub fn fit_to_activity(fit_buffer: &[u8]) -> Result<KeepActivity> {
    let decoded = decode_fit(fit_buffer)?;
    if decoded.records.len() < 2 {
        return Err(FitToolError::bad_request("FIT 文件轨迹点不足（至少需要起点和终点）"));
    }

    let mut start_ms = decoded
        .records
        .iter()
        .find_map(|r| match (r.timestamp_ms, r.lat, r.lng) {
            (Some(ts), Some(_), Some(_)) => Some(ts),
            _ => None,
        })
        .ok_or_else(|| FitToolError::bad_request("FIT 起点时间戳或 GPS 坐标无效"))?;

    let mut samples: Vec<KeepSample> = Vec::with_capacity(decoded.records.len());
    let mut acc_steps = 0.0f64;
    let mut cadence_integral = 0.0f64;

    for rec in &decoded.records {
        let Some(ts_ms) = rec.timestamp_ms else {
            continue;
        };
        let elapsed = (ts_ms - start_ms) as f64 / 1000.0;
        if elapsed < 0.0 {
            continue;
        }
        let (lat, lon) = match (rec.lat, rec.lng) {
            (Some(la), Some(lo)) if la.is_finite() && lo.is_finite() => (la, lo),
            _ => continue,
        };
        if let Some(prev) = samples.last() {
            if elapsed <= prev.elapsed_s {
                continue;
            }
        }
        let prev_dist = samples.last().map(|p| p.cumulative_distance_m).unwrap_or(0.0);
        let dist = match rec.distance.filter(|v| v.is_finite() && *v >= 0.0) {
            Some(d) => d.max(prev_dist),
            None => match samples.last() {
                Some(prev) => prev_dist + haversine_distance(prev.lat, prev.lon, lat, lon),
                None => 0.0,
            },
        };

        let cadence_spm = rec
            .cadence_half_spm
            .map(|c| (c as f64) * 2.0)
            .or_else(|| rec.running_cadence.map(|c| c as f64));

        let prev_steps = samples.last().map(|p| p.cumulative_steps).unwrap_or(0);
        let cum_steps = if let Some(tc) = rec.total_cycles {
            let s = (tc as i64).max(prev_steps);
            acc_steps = acc_steps.max(s as f64);
            s
        } else {
            let cad = cadence_spm.unwrap_or(0.0);
            let dt = samples
                .last()
                .map(|p| elapsed - p.elapsed_s)
                .unwrap_or(0.0);
            acc_steps += dt * (cad / 60.0);
            (acc_steps.round() as i64).max(prev_steps)
        };

        if let (Some(prev), Some(cad)) = (samples.last(), cadence_spm) {
            if cad > 0.0 {
                cadence_integral += (cad / 60.0) * (elapsed - prev.elapsed_s);
            }
        }

        samples.push(KeepSample {
            elapsed_s: elapsed,
            lat,
            lon,
            cumulative_distance_m: dist,
            cumulative_steps: cum_steps,
            altitude_m: rec.altitude,
            heart_rate: rec.heart_rate.map(|h| h as f64),
            power_w: rec.power.map(|p| p as f64),
            stance_time_ms: rec.stance_time_ms,
            vertical_oscillation_mm: rec.vertical_oscillation_mm,
            cadence_spm,
        });
    }

    if samples.len() < 2 {
        return Err(FitToolError::bad_request("FIT 文件缺少有效 GPS 坐标点"));
    }

    // Auto-correct double-counted cadence when FIT already stored full SPM
    let mut cad_sum = 0.0;
    let mut stride_sum = 0.0;
    let mut cad_count = 0usize;
    for i in 1..samples.len() {
        let cad = match samples[i].cadence_spm {
            Some(c) if c.is_finite() && c > 0.0 => c,
            _ => continue,
        };
        let dt = samples[i].elapsed_s - samples[i - 1].elapsed_s;
        let dd = samples[i].cumulative_distance_m - samples[i - 1].cumulative_distance_m;
        if dt <= 0.0 || dd <= 0.0 {
            continue;
        }
        cad_sum += cad;
        stride_sum += (dd / dt) / (cad / 60.0);
        cad_count += 1;
    }
    if cad_count > 0 {
        let avg_cad = cad_sum / cad_count as f64;
        let avg_stride = stride_sum / cad_count as f64;
        if avg_cad > 220.0 && avg_stride < 0.62 {
            for s in &mut samples {
                if let Some(c) = s.cadence_spm.as_mut() {
                    *c /= 2.0;
                }
            }
            cadence_integral /= 2.0;
        }
    }

    if samples[0].elapsed_s != 0.0 {
        let t0 = samples[0].elapsed_s;
        start_ms += (t0 * 1000.0).round() as i64;
        for s in &mut samples {
            s.elapsed_s = (s.elapsed_s - t0).max(0.0);
        }
    }
    if samples[0].cumulative_distance_m != 0.0 {
        let d0 = samples[0].cumulative_distance_m;
        for s in &mut samples {
            s.cumulative_distance_m = (s.cumulative_distance_m - d0).max(0.0);
        }
    }
    if samples[0].cumulative_steps != 0 {
        let s0 = samples[0].cumulative_steps;
        for s in &mut samples {
            s.cumulative_steps = (s.cumulative_steps - s0).max(0);
        }
    }

    // Rebalance steps if totalCycles diverged from cadence integral
    if cadence_integral > 0.0 {
        let reported_steps = samples.last().unwrap().cumulative_steps;
        let ratio = if reported_steps > 0 {
            reported_steps as f64 / cadence_integral
        } else {
            0.0
        };
        if !(0.85..=1.18).contains(&ratio) {
            let target_steps = cadence_integral.round().max(1.0) as i64;
            let mut weights = vec![0.0; samples.len()];
            let mut total_weight = 0.0;
            for i in 1..samples.len() {
                let dt = samples[i].elapsed_s - samples[i - 1].elapsed_s;
                let cad = samples[i].cadence_spm.unwrap_or(0.0);
                let w = if cad > 0.0 && dt > 0.0 { cad * dt } else { 0.0 };
                weights[i] = w;
                total_weight += w;
            }
            if total_weight > 0.0 {
                let mut acc_w = 0.0;
                samples[0].cumulative_steps = 0;
                for i in 1..samples.len() {
                    acc_w += weights[i];
                    samples[i].cumulative_steps =
                        ((acc_w / total_weight) * target_steps as f64).round() as i64;
                }
                samples.last_mut().unwrap().cumulative_steps = target_steps;
            }
        }
    }

    // Synthesize monotonic steps if the source FIT had no cadence and no totalCycles
    if samples.last().unwrap().cumulative_steps < 1 {
        let dur = samples.last().unwrap().elapsed_s;
        let synth_total = ((dur * 165.0) / 60.0).round().max(1.0) as i64;
        samples[0].cumulative_steps = 0;
        if dur > 0.0 {
            for i in 1..samples.len() {
                let prev_s = samples[i - 1].cumulative_steps;
                let est = ((samples[i].elapsed_s / dur) * synth_total as f64).round() as i64;
                samples[i].cumulative_steps = est.max(prev_s);
            }
        }
        samples.last_mut().unwrap().cumulative_steps = synth_total;
    }

    let last = samples.last().unwrap();
    if last.elapsed_s <= 0.0 || last.cumulative_distance_m <= 0.0 {
        return Err(FitToolError::bad_request("FIT 距离或时长无效"));
    }

    let started_at = DateTime::<Utc>::from_timestamp_millis(start_ms)
        .ok_or_else(|| FitToolError::bad_request("FIT 起始时间无效"))?
        .to_rfc3339();

    let ascent_m = decoded
        .session_total_ascent
        .filter(|&a| a > 0)
        .map(|a| a as f64);

    Ok(KeepActivity {
        started_at,
        duration_s: last.elapsed_s,
        total_duration_s: None,
        distance_m: last.cumulative_distance_m,
        total_steps: last.cumulative_steps,
        calorie_kcal: None,
        coordinate_system: "WGS84".into(),
        display_timezone: Some("Asia/Shanghai".into()),
        samples,
        ascent_m,
    })
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeepStepPoint {
    timestamp: i64,
    unix_timestamp: i64,
    current_total_duration: f64,
    current_total_distance: f64,
    current_total_steps: i64,
    current_total_calories: i64,
    is_pause: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct KeepGeoPoint {
    timestamp: i64,
    unix_timestamp: i64,
    current_total_duration: f64,
    current_total_distance: f64,
    current_total_steps: i64,
    current_total_calories: i64,
    is_pause: bool,
    latitude: f64,
    longitude: f64,
    altitude: f64,
    pressure: i64,
    accuracy_radius: i64,
    cross_km_mark: i64,
    current_pace: i64,
    location_type: i64,
    speed: f64,
    flags: Option<Value>,
    is_step_point: bool,
    vertical_accuracy: i64,
    process_label: i64,
    bearing: i64,
    ctuh: Option<i64>,
    ctud: Option<i64>,
    ctdh: Option<i64>,
    ctdd: Option<i64>,
    sr: Option<i64>,
    sa: Option<f64>,
    hs: Option<Value>,
    gctd: Option<i64>,
    gctt: Option<i64>,
    ss: Option<Value>,
    step_point: bool,
    pause: bool,
    #[serde(rename = "kmNO", skip_serializing_if = "Option::is_none")]
    km_no: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    km_pace: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_distance: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_duration: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_steps: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    total_calories: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    average_points_num: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    step_frequency: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    average_heart_rate: Option<i64>,
}

fn round_dp(v: f64, decimals: i32) -> f64 {
    let f = 10f64.powi(decimals);
    (v * f).round() / f
}

/// Build Keep `/pd/v5/sportlog` upload payload.
/// Fixes:
/// 1. Instantaneous point speed unit bug (`(dd * 3.6) / dt` km/h instead of `dd / 3.6 / dt`).
/// 2. Pause point timestamp unit (`0.1s` deciseconds matching normal points).
/// 3. `O(N)` per-km average heart rate calculation instead of `O(N * K)`.
pub fn build_payload(activity: &KeepActivity, user_id: &str) -> Result<Value> {
    let start_ms = DateTime::parse_from_rfc3339(&activity.started_at)
        .map(|dt| dt.timestamp_millis())
        .map_err(|_| FitToolError::bad_request("started_at 必须是带时区的 ISO8601 时间"))?;

    let duration_sec = activity.duration_s;
    let distance_m = activity.distance_m;
    let total_steps = activity.total_steps;
    if !duration_sec.is_finite() || duration_sec <= 0.0 {
        return Err(FitToolError::bad_request("duration_s 无效"));
    }
    if !distance_m.is_finite() || distance_m <= 0.0 {
        return Err(FitToolError::bad_request("distance_m 无效"));
    }
    if total_steps < 1 {
        return Err(FitToolError::bad_request("total_steps 无效"));
    }
    if activity.coordinate_system != "WGS84" && activity.coordinate_system != "GCJ02" {
        return Err(FitToolError::bad_request("coordinate_system 必须为 WGS84 或 GCJ02"));
    }
    if activity.samples.len() < 2 {
        return Err(FitToolError::bad_request("samples 至少需要起点和终点两个样点"));
    }

    let timezone = activity
        .display_timezone
        .as_deref()
        .unwrap_or("Asia/Shanghai");
    let total_duration_sec = activity
        .total_duration_s
        .filter(|v| v.is_finite() && *v >= duration_sec)
        .unwrap_or(duration_sec);
    let end_ms = start_ms + (total_duration_sec * 1000.0).round() as i64;
    let calorie = activity
        .calorie_kcal
        .filter(|c| c.is_finite())
        .unwrap_or_else(|| (duration_sec * 0.168).round());

    let mut geo_points: Vec<KeepGeoPoint> = Vec::with_capacity(activity.samples.len() + 2);
    let mut step_points: Vec<KeepStepPoint> = Vec::with_capacity(activity.samples.len() + 2);

    let mut prev_elapsed = -1.0f64;
    let mut prev_ms = -1i64;
    let mut prev_dist = -1.0f64;
    let mut prev_steps = -1i64;

    for s in &activity.samples {
        if !s.elapsed_s.is_finite()
            || !s.cumulative_distance_m.is_finite()
            || !s.lat.is_finite()
            || !s.lon.is_finite()
        {
            return Err(FitToolError::bad_request("样点字段无效"));
        }
        if s.elapsed_s <= prev_elapsed
            || s.cumulative_distance_m < prev_dist
            || s.cumulative_steps < prev_steps
        {
            return Err(FitToolError::bad_request("样点时间必须严格递增，累计距离和步数不能倒退"));
        }
        let offset_ms = (s.elapsed_s * 1000.0).round() as i64;
        if offset_ms <= prev_ms {
            return Err(FitToolError::bad_request("相邻样点转换为毫秒后必须仍然递增"));
        }
        prev_elapsed = s.elapsed_s;
        prev_ms = offset_ms;
        prev_dist = s.cumulative_distance_m;
        prev_steps = s.cumulative_steps;

        let cur_cal = ((calorie * s.cumulative_distance_m) / distance_m).round() as i64;
        let ts_deci = (s.elapsed_s * 10.0).round() as i64;
        let unix_ts = start_ms + offset_ms;
        step_points.push(KeepStepPoint {
            timestamp: ts_deci,
            unix_timestamp: unix_ts,
            current_total_duration: s.elapsed_s,
            current_total_distance: s.cumulative_distance_m,
            current_total_steps: s.cumulative_steps,
            current_total_calories: cur_cal,
            is_pause: false,
        });

        let (lat, lon) = if activity.coordinate_system == "WGS84" {
            let gcj = wgs2gcj(s.lat, s.lon);
            (gcj.lat, gcj.lng)
        } else {
            (s.lat, s.lon)
        };

        let cadence_spm = s.cadence_spm.filter(|c| c.is_finite() && *c > 0.0);
        let stance_ms = s.stance_time_ms.filter(|v| v.is_finite() && *v > 0.0);
        let step_period_ms = cadence_spm.map(|c| 60_000.0 / c).unwrap_or(0.0);
        let flight_time_ms = match (stance_ms, step_period_ms > 0.0) {
            (Some(st), true) => Some((step_period_ms - st).round().max(0.0) as i64),
            _ => None,
        };
        let avg_speed_ms = if s.elapsed_s > 0.0 {
            s.cumulative_distance_m / s.elapsed_s
        } else {
            0.0
        };
        let stride_len = match (cadence_spm, avg_speed_ms > 0.0) {
            (Some(c), true) => Some(round_dp(avg_speed_ms / (c / 60.0), 2)),
            _ => None,
        };
        let rounded_stance = stance_ms.map(|v| v.round() as i64);

        geo_points.push(KeepGeoPoint {
            timestamp: ts_deci,
            unix_timestamp: unix_ts,
            current_total_duration: s.elapsed_s,
            current_total_distance: s.cumulative_distance_m,
            current_total_steps: s.cumulative_steps,
            current_total_calories: cur_cal,
            is_pause: false,
            latitude: lat,
            longitude: lon,
            altitude: s.altitude_m.unwrap_or(0.0),
            pressure: 0,
            accuracy_radius: 0,
            cross_km_mark: 0,
            current_pace: if s.cumulative_distance_m > 0.0 {
                (s.elapsed_s / (s.cumulative_distance_m / 1000.0)).round() as i64
            } else {
                0
            },
            location_type: 1,
            speed: if s.elapsed_s > 0.0 {
                round_dp((s.cumulative_distance_m * 3.6) / s.elapsed_s, 4)
            } else {
                0.0
            },
            flags: None,
            is_step_point: false,
            vertical_accuracy: 0,
            process_label: 0,
            bearing: 0,
            ctuh: rounded_stance,
            ctud: rounded_stance,
            ctdh: rounded_stance,
            ctdd: rounded_stance,
            sr: cadence_spm.map(|c| c.round() as i64),
            sa: stride_len,
            hs: None,
            gctd: rounded_stance,
            gctt: flight_time_ms,
            ss: None,
            step_point: false,
            pause: false,
            km_no: None,
            km_pace: None,
            total_distance: None,
            total_duration: None,
            total_steps: None,
            total_calories: None,
            average_points_num: None,
            step_frequency: None,
            average_heart_rate: None,
        });
    }

    // Compute per-segment pace and speed (FIXED: (dd * 3.6) / dt km/h instead of dd / 3.6 / dt!)
    for i in 1..geo_points.len() {
        let dt = geo_points[i].current_total_duration - geo_points[i - 1].current_total_duration;
        let dd = geo_points[i].current_total_distance - geo_points[i - 1].current_total_distance;
        if dt > 0.0 && dd > 0.0 {
            geo_points[i].current_pace = (dt / (dd / 1000.0)).round() as i64;
            geo_points[i].speed = round_dp((dd * 3.6) / dt, 4);
        }
    }
    if geo_points.len() > 1 {
        geo_points[0].current_pace = geo_points[1].current_pace;
        geo_points[0].speed = geo_points[1].speed;
    }

    // Build cross-km markers with O(N) HR averaging
    let mut cross_km_points: Vec<Value> = Vec::new();
    let mut last_km = 0i64;
    let mut prev_km_t = 0.0;
    let mut prev_km_d = 0.0;
    let mut last_km_idx = 0usize;
    let mut prev_km_steps = 0i64;

    for k in 0..geo_points.len() {
        let cur_d = geo_points[k].current_total_distance;
        let km = (cur_d / 1000.0).floor() as i64;
        if km > last_km {
            let cur_t = geo_points[k].current_total_duration;
            let cur_steps = geo_points[k].current_total_steps;
            let cur_cal = geo_points[k].current_total_calories;
            let seg_t = cur_t - prev_km_t;
            let seg_d = cur_d - prev_km_d;

            let mut hr_sum = 0.0;
            let mut hr_n = 0usize;
            for s in &activity.samples[last_km_idx..=k.min(activity.samples.len() - 1)] {
                if s.elapsed_s > prev_km_t && s.elapsed_s <= cur_t {
                    if let Some(hr) = s.heart_rate.filter(|&v| v > 0.0) {
                        hr_sum += hr;
                        hr_n += 1;
                    }
                }
            }

            let kp = &mut geo_points[k];
            kp.cross_km_mark = km;
            kp.km_no = Some(km);
            kp.km_pace = Some(if seg_d > 0.0 {
                (seg_t / (seg_d / 1000.0)).round() as i64
            } else {
                0
            });
            kp.total_distance = Some(cur_d.round() as i64);
            kp.total_duration = Some(cur_t.round() as i64);
            kp.total_steps = Some(cur_steps);
            kp.total_calories = Some(cur_cal);
            kp.average_points_num = Some(k - last_km_idx);
            kp.step_frequency = Some(if seg_t > 0.0 {
                ((cur_steps - prev_km_steps) as f64 / (seg_t / 60.0)).round() as i64
            } else {
                0
            });
            kp.average_heart_rate = Some(if hr_n > 0 {
                (hr_sum / hr_n as f64).round() as i64
            } else {
                0
            });

            if let Ok(v) = serde_json::to_value(&*kp) {
                cross_km_points.push(v);
            }
            last_km_idx = k;
            prev_km_steps = cur_steps;
            last_km = km;
            prev_km_t = cur_t;
            prev_km_d = cur_d;
        }
    }

    let last_sample = activity.samples.last().unwrap();
    if (last_sample.elapsed_s - duration_sec).abs() > 1e-6
        || (last_sample.cumulative_distance_m - distance_m).abs() > 1e-6
        || last_sample.cumulative_steps != total_steps
    {
        return Err(FitToolError::bad_request("终点累计时间、距离和步数必须等于活动总量"));
    }

    let last_unix = geo_points
        .last()
        .map(|p| p.unix_timestamp)
        .unwrap_or(start_ms);
    if end_ms > last_unix {
        // FIXED: keep decisecond `timestamp` unit consistent with normal points and clear km-cross metadata
        let end_ts_deci = (((end_ms - start_ms) as f64 / 1000.0) * 10.0).round() as i64;
        if let Some(tail) = geo_points.last().cloned() {
            let next_ts = tail.timestamp + 1;
            let next_unix = tail.unix_timestamp + 1;
            let mut pause_pt = tail;
            pause_pt.timestamp = next_ts;
            pause_pt.unix_timestamp = next_unix;
            pause_pt.is_pause = true;
            pause_pt.pause = true;
            pause_pt.cross_km_mark = 0;
            pause_pt.km_no = None;
            pause_pt.km_pace = None;
            pause_pt.total_distance = None;
            pause_pt.total_duration = None;
            pause_pt.total_steps = None;
            pause_pt.total_calories = None;
            pause_pt.average_points_num = None;
            pause_pt.step_frequency = None;
            pause_pt.average_heart_rate = None;
            geo_points.push(pause_pt.clone());
            if next_unix < end_ms {
                let mut end_pt = pause_pt;
                end_pt.timestamp = end_ts_deci.max(next_ts + 1);
                end_pt.unix_timestamp = end_ms;
                geo_points.push(end_pt);
            }
        }
        if let Some(tail) = step_points.last().cloned() {
            let next_ts = tail.timestamp + 1;
            let next_unix = tail.unix_timestamp + 1;
            let mut pause_pt = tail;
            pause_pt.timestamp = next_ts;
            pause_pt.unix_timestamp = next_unix;
            pause_pt.is_pause = true;
            step_points.push(pause_pt.clone());
            if next_unix < end_ms {
                let mut end_pt = pause_pt;
                end_pt.timestamp = end_ts_deci.max(next_ts + 1);
                end_pt.unix_timestamp = end_ms;
                step_points.push(end_pt);
            }
        }
    }

    let empty_arr = compressed_json(&[] as &[Value], false)?;

    let mut payload = Map::new();
    payload.insert("userID".into(), json!(user_id));
    payload.insert("startTime".into(), json!(start_ms));
    payload.insert("endTime".into(), json!(end_ms));
    payload.insert("distance".into(), json!(distance_m));
    payload.insert("duration".into(), json!(duration_sec));
    payload.insert("totalSteps".into(), json!(total_steps));
    payload.insert(
        "averageStepFrequency".into(),
        json!((total_steps as f64 * 60.0) / duration_sec),
    );
    payload.insert("trainType".into(), json!("run"));
    payload.insert("type".into(), json!("run"));
    payload.insert("subtype".into(), json!("normal"));
    payload.insert("dataType".into(), json!("outdoorRunning"));
    payload.insert("timezone".into(), json!(timezone));
    payload.insert("clientVersion".into(), json!("9.1.80"));
    payload.insert("trainingSource".into(), json!("RunningHelper"));
    payload.insert("privacy".into(), json!(false));
    payload.insert("geoPoints".into(), json!(compressed_json(&geo_points, true)?));
    payload.insert("stepPoints".into(), json!(compressed_json(&step_points, false)?));
    payload.insert("crossKmPoints".into(), Value::Array(cross_km_points));
    payload.insert("specialDistancePoints".into(), json!([]));
    payload.insert("flags".into(), json!([421, 95043, 90, 90, 90]));
    payload.insert("constantVersion".into(), json!("130.40"));
    payload.insert(
        "vendor".into(),
        json!({
            "source": "keep",
            "manufacturer": "keep",
            "genre": "App",
            "deviceModel": "Keep App",
            "vendorRecordId": null
        }),
    );
    payload.insert("distanceSample".into(), json!(empty_arr));
    payload.insert("calorieSample".into(), json!(empty_arr));
    payload.insert("actionSample".into(), json!(empty_arr));
    payload.insert("stepLengthAndFrequency".into(), json!(empty_arr));
    payload.insert("calorie".into(), json!(calorie));

    if let Some(asc) = activity.ascent_m.filter(|v| v.is_finite()) {
        payload.insert("accumulativeUpliftedHeight".into(), json!(asc));
    } else if distance_m > 0.0 {
        let mut seed: i64 = 7;
        for pt in activity.samples.iter().take(5) {
            seed = (seed * 31
                + (pt.lat * 10000.0).round() as i64
                + (pt.lon * 10000.0).round() as i64)
                .rem_euclid(2_147_483_647);
        }
        seed = (seed * 31 + distance_m.round() as i64).rem_euclid(2_147_483_647);
        let frac = (seed % 10000) as f64 / 10000.0;
        let auto_asc = (((distance_m / 1000.0) * 10.0 * (0.5 + frac * 1.5)).round() as i64).max(1);
        payload.insert("accumulativeUpliftedHeight".into(), json!(auto_asc));
    }

    let mut hr_list: Vec<Value> = Vec::new();
    let mut prev_axis: Option<i64> = None;
    for s in &activity.samples {
        let hr = match s.heart_rate {
            Some(v) if v.is_finite() && v > 0.0 => v.round() as i64,
            _ => continue,
        };
        let t_axis = (s.elapsed_s * 10.0).round() as i64;
        if hr_list.is_empty() {
            hr_list.push(json!({ "beatsPerMinute": hr }));
            prev_axis = Some(0);
        } else if Some(t_axis) != prev_axis {
            hr_list.push(json!({
                "timestamp": t_axis,
                "timeAxis": t_axis,
                "beatsPerMinute": hr
            }));
            prev_axis = Some(t_axis);
        }
    }
    if !hr_list.is_empty() {
        payload.insert(
            "heartRate".into(),
            json!({ "heartRates": compressed_json(&Value::Array(hr_list), false)? }),
        );
    }

    Ok(Value::Object(payload))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fit::encoder::encode_fit_buffer_with_rng;
    use crate::fit::simulator::{simulate_run_with_rng, SimRequest};
    use crate::geo::LatLng;
    use crate::rng::FastRng;
    use flate2::read::GzDecoder;
    use std::io::Read;

    #[test]
    fn cbc_and_enigma_roundtrip() {
        let enc = cbc_encrypt(b"hello keep").unwrap();
        let dec = cbc_decrypt(&enc).unwrap();
        assert_eq!(dec, b"hello keep");

        let claims = B64_URL.encode(r#"{"_id":"65a1b2c3d4e5f6a7b8c9d0e1","exp":4102444800}"#);
        let token = format!("eyJhbGciOiJIUzI1NiJ9.{claims}.fakesig123");
        let enigma = Enigma::new(&token).unwrap();
        let env = enigma.encrypt(r#"{"distance":3000}"#).unwrap();
        let plain = enigma.decrypt(&env).unwrap();
        assert_eq!(plain, r#"{"distance":3000}"#);
    }

    #[test]
    fn keep_payload_fixes_speed_unit_bug() {
        let mut rng = FastRng::new(7);
        let pts = vec![
            LatLng { lat: 30.5900, lng: 114.3000 },
            LatLng { lat: 30.5950, lng: 114.3000 },
            LatLng { lat: 30.6000, lng: 114.3000 },
        ];
        let req = SimRequest {
            start_time: Some("2026-12-13T08:00:00.000Z".into()),
            points: Some(pts),
            pace_seconds_per_km: Some(360.0), // 10 km/h
            hr_rest: Some(60.0),
            hr_max: Some(180.0),
            lap_count: Some(1.0),
            weight_kg: Some(65.0),
            height_cm: None,
            drift_meters: None,
            wave_meters: None,
            pace_jitter_sec: Some(0.0),
            target_distance_km: None,
            target_distance_km_jitter: None,
            target_avg_hr: None,
            target_cadence: None,
            ascent_meters: None,
            avg_power_w: None,
            target_calories: None,
            target_avg_hr_jitter: None,
            target_cadence_jitter: None,
            ascent_meters_jitter: None,
            avg_power_w_jitter: None,
            target_calories_jitter: None,
            pace_mode: Some("smooth".into()),
            include_hr: Some(true),
            include_ascent: Some(false),
            include_power: Some(false),
            include_dynamics: Some(false),
            random_start: Some(false),
            start_fraction: None,
            variant_index: None,
            save_root: None,
            save_mode: None,
        };
        let sim = simulate_run_with_rng(&req, &mut rng).unwrap();
        let fit = encode_fit_buffer_with_rng(&sim, &mut rng);
        let act = fit_to_activity(&fit).unwrap();
        let payload = build_payload(&act, "65a1b2c3d4e5f6a7b8c9d0e1").unwrap();

        // Decrypt and gunzip geoPoints to verify speed is ~10 km/h (NOT ~0.77!)
        let gz = cbc_decrypt(payload["geoPoints"].as_str().unwrap()).unwrap();
        let mut decoder = GzDecoder::new(&gz[..]);
        let mut json_str = String::new();
        decoder.read_to_string(&mut json_str).unwrap();
        let pts_json: Vec<Value> = serde_json::from_str(&json_str).unwrap();
        let spd = pts_json[1]["speed"].as_f64().unwrap();
        assert!(
            (8.0..=12.5).contains(&spd),
            "Expected ~10 km/h, got {spd}"
        );
    }
}
