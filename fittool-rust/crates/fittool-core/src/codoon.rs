use crate::fit::decode_fit;
use crate::geo::haversine_distance;
use crate::rng::now_unix_ms;
use crate::zip_util::{zip_store, ZipEntry};
use crate::{FitToolError, Result};
use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine;
use cbc::cipher::{block_padding::Pkcs7, BlockEncryptMut, KeyIvInit};
use chrono::{DateTime, FixedOffset, TimeZone};
use des::TdesEde3;
use hmac::{Hmac, Mac};
use md5::{Digest as _, Md5};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::Sha256;
use std::collections::BTreeMap;
use std::io::Write;

pub const CODOON_KEY: &str = "9774bddd0cc5a1a3283be708f54fff09";
pub const CODOON_HOST: &str = "https://api.codoon.com";
pub const CODOON_DID: &str = "24-e3aae01c-af5a-3229-9740-5297639f29c2";
pub const CODOON_UA: &str = "CodoonSport(10.82.3 5710;Android 15;vivo V2364A)";
pub const CODOON_CLIENT_ID: &str = "099cce28c05f6c39ad5e04e51ed60704";
pub const CODOON_CLIENT_SECRET: &str = "c39d3fbea1e85becee41c1997acf0e36";

type HmacSha256 = Hmac<Sha256>;
type TdesCbcEnc = cbc::Encryptor<TdesEde3>;

fn md5_hex(s: &str) -> String {
    hex::encode(Md5::digest(s.as_bytes()))
}

fn hmac_sha256_bytes(data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(CODOON_KEY.as_bytes()).expect("valid hmac key");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

pub fn des_encrypt(plaintext: &str) -> Result<Vec<u8>> {
    let key_part = b"codoon20";
    let mut key24 = [0u8; 24];
    key24[0..8].copy_from_slice(key_part);
    key24[8..16].copy_from_slice(key_part);
    key24[16..24].copy_from_slice(key_part);
    let data = plaintext.as_bytes();
    let mut buf = vec![0u8; data.len() + 8];
    buf[..data.len()].copy_from_slice(data);
    let ct = TdesCbcEnc::new(&key24.into(), key_part.into())
        .encrypt_padded_mut::<Pkcs7>(&mut buf, data.len())
        .map_err(|_| FitToolError::internal("咕咚 3DES 加密失败"))?;
    Ok(ct.to_vec())
}

pub fn build_api_headers(
    endpoint: &str,
    body_str: &str,
    content_type: Option<&str>,
    token: &str,
) -> Result<BTreeMap<String, String>> {
    let ts = (now_unix_ms() / 1000).to_string();
    let auth_material = format!("Authorization=Bearer {token}&Davinci=0&Did={CODOON_DID}&Timestamp={ts}");
    let body_for_gaea = if body_str.is_empty() { "0" } else { body_str };
    let gaea = md5_hex(&format!("{CODOON_HOST}{endpoint}^{body_for_gaea}^{token}^{ts}"));

    let mut sig_bytes = Vec::with_capacity(96);
    sig_bytes.extend_from_slice(&hmac_sha256_bytes(endpoint.as_bytes()));
    sig_bytes.extend_from_slice(&hmac_sha256_bytes(auth_material.as_bytes()));
    sig_bytes.extend_from_slice(&hmac_sha256_bytes(body_str.as_bytes()));
    let uranus = B64_STD.encode(des_encrypt(&format!("{gaea}^{ts}^0"))?);

    let mut hdrs = BTreeMap::new();
    hdrs.insert("Authorization".into(), format!("Bearer {token}"));
    hdrs.insert("User-Agent".into(), CODOON_UA.into());
    hdrs.insert("SignatureV3".into(), B64_STD.encode(sig_bytes));
    hdrs.insert("Timestamp".into(), ts);
    hdrs.insert("Did".into(), CODOON_DID.into());
    hdrs.insert("Davinci".into(), "0".into());
    hdrs.insert("Gaea".into(), gaea);
    hdrs.insert("Uranus".into(), uranus);
    hdrs.insert("Cache-Control".into(), "max-age=0".into());
    hdrs.insert("ChannelId".into(), "xiaomi".into());
    if let Some(ct) = content_type {
        hdrs.insert("Content-Type".into(), ct.into());
    }
    Ok(hdrs)
}

fn percent_encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.as_bytes() {
        match *b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')' => {
                out.push(*b as char);
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

pub fn build_token_request(query_str: &str) -> Result<(String, BTreeMap<String, String>)> {
    let ts = (now_unix_ms() / 1000).to_string();
    let mut pairs: Vec<(&str, &str)> = query_str
        .split('&')
        .filter_map(|p| p.split_once('='))
        .collect();
    pairs.sort_by(|a, b| a.0.cmp(b.0));
    let sorted_query = pairs
        .iter()
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join("&");

    let client_basic = format!(
        "Basic {}",
        B64_STD.encode(format!("{CODOON_CLIENT_ID}:{CODOON_CLIENT_SECRET}"))
    );
    let full_url = format!("{CODOON_HOST}/token?{query_str}");
    let auth_material = format!("Authorization={client_basic}&Davinci=0&Did={CODOON_DID}&Timestamp={ts}");
    let gaea = md5_hex(&format!("{full_url}^0^^{ts}"));

    let mut sig_bytes = Vec::with_capacity(96);
    sig_bytes.extend_from_slice(&hmac_sha256_bytes(format!("/token?{sorted_query}").as_bytes()));
    sig_bytes.extend_from_slice(&hmac_sha256_bytes(auth_material.as_bytes()));
    sig_bytes.extend_from_slice(&hmac_sha256_bytes(b""));
    let uranus = B64_STD.encode(des_encrypt(&format!("{gaea}^{ts}^0"))?);

    let mut hdrs = BTreeMap::new();
    hdrs.insert("Authorization".into(), client_basic);
    hdrs.insert("User-Agent".into(), CODOON_UA.into());
    hdrs.insert("SignatureV3".into(), B64_STD.encode(sig_bytes));
    hdrs.insert("Timestamp".into(), ts);
    hdrs.insert("Did".into(), CODOON_DID.into());
    hdrs.insert("Davinci".into(), "0".into());
    hdrs.insert("Gaea".into(), gaea);
    hdrs.insert("Uranus".into(), uranus);
    hdrs.insert("Cache-Control".into(), "max-age=0".into());
    hdrs.insert("ChannelId".into(), "xiaomi".into());
    hdrs.insert("Tds".into(), "login".into());
    hdrs.insert("Tdbb".into(), String::new());
    Ok((full_url, hdrs))
}

pub fn build_login_query(phone: &str, password: &str) -> Result<String> {
    let clean_phone = phone.trim();
    if clean_phone.len() < 6 || !clean_phone.bytes().all(|b| b.is_ascii_digit()) {
        return Err(FitToolError::bad_request("手机号格式不对"));
    }
    if password.is_empty() {
        return Err(FitToolError::bad_request("请填写咕咚账号密码"));
    }
    Ok(format!(
        "email={}&password={}&grant_type=password&client_id={CODOON_CLIENT_ID}&scope=user",
        percent_encode_component(clean_phone),
        percent_encode_component(password),
    ))
}

pub fn build_refresh_query(refresh_token: &str) -> String {
    format!(
        "refresh_token={}&grant_type=refresh_token&client_id={CODOON_CLIENT_ID}&scope=user",
        percent_encode_component(refresh_token),
    )
}

pub fn is_token_invalid_json(val: &Value) -> bool {
    if let Some(code) = val.get("code") {
        if code.as_i64() == Some(1002) || code.as_str() == Some("1002") {
            return true;
        }
    }
    let s = val.to_string().to_lowercase();
    s.contains("invalid_token") || s.contains("token_expired")
}

fn sub_signature(buf: &[u8], uid: &str) -> String {
    let sha = Sha256::digest(buf);
    let mut out = Vec::with_capacity(96);
    out.extend_from_slice(&hmac_sha256_bytes(uid.as_bytes()));
    out.extend_from_slice(&hmac_sha256_bytes(&sha));
    out.extend_from_slice(&hmac_sha256_bytes(b""));
    B64_STD.encode(out)
}

// ---------- Protobuf wire helpers (zero-allocation direct writers) ----------
fn write_varint(out: &mut Vec<u8>, mut v: u64) {
    while v > 127 {
        out.push(((v & 0x7f) as u8) | 0x80);
        v >>= 7;
    }
    out.push((v & 0x7f) as u8);
}

#[inline]
fn write_pb_tag(out: &mut Vec<u8>, field: u64, wire: u64) {
    write_varint(out, (field << 3) | wire);
}

fn write_pb_str(out: &mut Vec<u8>, field: u64, s: &str) {
    write_pb_tag(out, field, 2);
    write_varint(out, s.len() as u64);
    out.extend_from_slice(s.as_bytes());
}

fn write_pb_int(out: &mut Vec<u8>, field: u64, num: i64) {
    if num == 0 {
        return;
    }
    write_pb_tag(out, field, 0);
    write_varint(out, num as u64);
}

fn write_pb_bool(out: &mut Vec<u8>, field: u64, flag: bool) {
    if !flag {
        return;
    }
    write_pb_tag(out, field, 0);
    out.push(1);
}

fn write_pb_double(out: &mut Vec<u8>, field: u64, num: f64) {
    if num == 0.0 {
        return;
    }
    write_pb_tag(out, field, 1);
    out.extend_from_slice(&num.to_le_bytes());
}

fn write_pb_msg(out: &mut Vec<u8>, field: u64, buf: &[u8]) {
    write_pb_tag(out, field, 2);
    write_varint(out, buf.len() as u64);
    out.extend_from_slice(buf);
}

pub fn fmt_time_local(ms: i64) -> String {
    let tz = FixedOffset::east_opt(8 * 3600).unwrap();
    let dt = tz
        .timestamp_millis_opt(ms)
        .single()
        .unwrap_or_else(|| tz.timestamp_millis_opt(now_unix_ms()).single().unwrap());
    dt.format("%Y-%m-%dT%H:%M:%S").to_string()
}

#[derive(Debug, Clone)]
struct RawSample {
    lat: f64,
    lng: f64,
    ele: f64,
    ms: Option<i64>,
    dist: Option<f64>,
    hr: u8,
}

#[derive(Debug, Clone)]
struct NormPoint {
    lat: f64,
    lng: f64,
    elev: f64,
    dist: f64,
    time: f64,
    dt: f64,
    speed: f64,
    hr: u8,
}

#[derive(Debug, Clone)]
struct NormTrack {
    pts: Vec<NormPoint>,
    total_dist: f64,
    total_time: f64,
    start_ms: i64,
}

fn extract_tag<'a>(xml: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let start = xml.find(&open)?;
    let after_open = xml[start + open.len()..].find('>')? + start + open.len() + 1;
    let end = xml[after_open..].find(&close)? + after_open;
    Some(xml[after_open..end].trim())
}

fn extract_attr<'a>(tag_header: &'a str, attr: &str) -> Option<&'a str> {
    let pat = format!("{attr}=\"");
    let start = tag_header.find(&pat)? + pat.len();
    let end = tag_header[start..].find('"')? + start;
    Some(&tag_header[start..end])
}

fn parse_iso_ms(s: &str) -> Option<i64> {
    DateTime::parse_from_rfc3339(s.trim())
        .map(|dt| dt.timestamp_millis())
        .ok()
}

fn valid_lat_lng(lat: f64, lng: f64) -> bool {
    lat.is_finite() && lng.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lng)
}

fn parse_gpx(xml: &str) -> Vec<RawSample> {
    let mut pts = Vec::new();
    let mut rest = xml;
    while let Some(pos) = rest.find("<trkpt") {
        let after = &rest[pos..];
        let Some(gt) = after.find('>') else { break };
        let header = &after[..gt];
        let after_gt = &after[gt + 1..];
        let (body, next_rest) = if header.trim_end().ends_with('/') {
            ("", after_gt)
        } else {
            let Some(rel_end) = after_gt.find("</trkpt>") else { break };
            (&after_gt[..rel_end], &after_gt[rel_end + 8..])
        };
        if let (Some(lat_s), Some(lon_s)) = (extract_attr(header, "lat"), extract_attr(header, "lon")) {
            if let (Ok(lat), Ok(lng)) = (lat_s.parse::<f64>(), lon_s.parse::<f64>()) {
                if valid_lat_lng(lat, lng) {
                    let ele = extract_tag(body, "ele")
                        .and_then(|v| v.parse::<f64>().ok())
                        .filter(|v| v.is_finite())
                        .unwrap_or(0.0);
                    let ms = extract_tag(body, "time").and_then(parse_iso_ms);
                    let hr = extract_tag(body, "hr")
                        .or_else(|| extract_tag(body, "gpxtpx:hr"))
                        .or_else(|| extract_tag(body, "ns3:hr"))
                        .and_then(|v| v.parse::<u8>().ok())
                        .unwrap_or(0);
                    pts.push(RawSample {
                        lat,
                        lng,
                        ele,
                        ms,
                        dist: None,
                        hr,
                    });
                }
            }
        }
        rest = next_rest;
    }
    pts
}

fn parse_tcx(xml: &str) -> Vec<RawSample> {
    let mut pts = Vec::new();
    let mut rest = xml;
    while let Some(pos) = rest.find("<Trackpoint>") {
        let after = &rest[pos + 12..];
        let Some(end) = after.find("</Trackpoint>") else { break };
        let body = &after[..end];
        if let (Some(lat_s), Some(lng_s)) = (
            extract_tag(body, "LatitudeDegrees"),
            extract_tag(body, "LongitudeDegrees"),
        ) {
            if let (Ok(lat), Ok(lng)) = (lat_s.parse::<f64>(), lng_s.parse::<f64>()) {
                if valid_lat_lng(lat, lng) {
                    let ele = extract_tag(body, "AltitudeMeters")
                        .and_then(|v| v.parse::<f64>().ok())
                        .filter(|v| v.is_finite())
                        .unwrap_or(0.0);
                    let ms = extract_tag(body, "Time").and_then(parse_iso_ms);
                    let dist = extract_tag(body, "DistanceMeters")
                        .and_then(|v| v.parse::<f64>().ok())
                        .filter(|v| v.is_finite());
                    let hr = extract_tag(body, "HeartRateBpm")
                        .and_then(|sub| extract_tag(sub, "Value"))
                        .and_then(|v| v.parse::<u8>().ok())
                        .unwrap_or(0);
                    pts.push(RawSample {
                        lat,
                        lng,
                        ele,
                        ms,
                        dist,
                        hr,
                    });
                }
            }
        }
        rest = &after[end + 13..];
    }
    pts
}

/// Uses our bug-free pure Rust FIT decoder (fixes signed coords, altitude /5-500, compressed ts).
fn parse_fit_samples(buf: &[u8]) -> Result<Vec<RawSample>> {
    let decoded = decode_fit(buf)?;
    let pts: Vec<RawSample> = decoded
        .records
        .into_iter()
        .filter_map(|r| {
            let (lat, lng) = (r.lat?, r.lng?);
            Some(RawSample {
                lat,
                lng,
                ele: r.altitude.unwrap_or(0.0),
                ms: r.timestamp_ms,
                dist: r.distance,
                hr: r.heart_rate.unwrap_or(0),
            })
        })
        .collect();
    if pts.is_empty() {
        return Err(FitToolError::bad_request("FIT 里没解析到 GPS 记录"));
    }
    Ok(pts)
}

fn normalize_samples(raw: &[RawSample], override_start: Option<i64>) -> NormTrack {
    let orig_start = raw[0]
        .ms
        .unwrap_or_else(|| override_start.unwrap_or_else(now_unix_ms));
    let start_ms = override_start.unwrap_or(orig_start);
    let mut pts = Vec::with_capacity(raw.len());
    let mut cum_dist = 0.0f64;
    let mut prev_time: Option<f64> = None;

    for (i, s) in raw.iter().enumerate() {
        let t = ((s.ms.unwrap_or(orig_start) - orig_start) as f64 / 1000.0).max(0.0);
        let dist = if let Some(d) = s.dist.filter(|v| v.is_finite()) {
            d
        } else if i == 0 {
            0.0
        } else {
            cum_dist + haversine_distance(raw[i - 1].lat, raw[i - 1].lng, s.lat, s.lng)
        };
        let dt = prev_time.map(|pt| (t - pt).max(0.0)).unwrap_or(0.0);
        let prev_dist = pts.last().map(|p: &NormPoint| p.dist).unwrap_or(0.0);
        pts.push(NormPoint {
            lat: s.lat,
            lng: s.lng,
            elev: s.ele,
            dist,
            time: t,
            dt,
            speed: if dt > 0.0 { (dist - prev_dist) / dt } else { 0.0 },
            hr: s.hr,
        });
        cum_dist = dist;
        prev_time = Some(t);
    }

    let total_dist = pts.last().map(|p| p.dist).unwrap_or(0.0);
    let total_time = pts.last().map(|p| p.time).unwrap_or(0.0);
    NormTrack {
        pts,
        total_dist,
        total_time,
        start_ms,
    }
}

fn round_dp(v: f64, decimals: i32) -> f64 {
    let f = 10f64.powi(decimals);
    (v * f).round() / f
}

#[derive(Debug, Clone, Deserialize)]
pub struct CodoonBuildOpts {
    pub uid: String,
    pub sport: u32,
    pub cadence: u32,
    pub start: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CodoonPackageSummary {
    pub distance: f64,
    pub duration: u64,
    pub pace: String,
    pub points: usize,
    pub start_text: String,
    pub start_ms: i64,
    pub pb_size: usize,
}

pub struct CodoonBuiltPackage {
    pub zip: Vec<u8>,
    pub summary: CodoonPackageSummary,
}

fn brotli_compress(data: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    {
        let mut writer = brotli::CompressorWriter::new(&mut out, 4096, 5, 22);
        writer
            .write_all(data)
            .map_err(|e| FitToolError::internal(format!("Brotli 压缩失败: {e}")))?;
    }
    Ok(out)
}

fn build_pb(route_obj: &Value, opts: &CodoonBuildOpts) -> Vec<u8> {
    let start_ms = route_obj["StartDateTime"].as_i64().unwrap_or(0);
    let end_ms = route_obj["EndDateTime"].as_i64().unwrap_or(start_ms);
    let start_str = fmt_time_local(start_ms);
    let end_str = fmt_time_local(end_ms);

    let mut scratch = Vec::with_capacity(256);
    write_pb_int(&mut scratch, 1, opts.sport.max(1) as i64);
    write_pb_bool(&mut scratch, 2, route_obj["is_in_room"].as_i64().unwrap_or(0) != 0);
    write_pb_str(&mut scratch, 3, &start_str);
    write_pb_str(&mut scratch, 4, &start_str);
    write_pb_str(&mut scratch, 5, &end_str);
    write_pb_double(&mut scratch, 6, route_obj["TotalTime"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 7, route_obj["total_length"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 8, route_obj["total_calories"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 9, route_obj["MaxToPreviousSpeed"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 10, route_obj["AverageSpeed"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 12, route_obj["IncreasedAltitude"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 13, route_obj["MaxAltitude"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 15, route_obj["ClimbingAltitude"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 20, route_obj["half_marathon"].as_f64().unwrap_or(0.0));
    write_pb_double(&mut scratch, 21, route_obj["marathon"].as_f64().unwrap_or(0.0));
    write_pb_int(&mut scratch, 18, route_obj["average_step_cadence"].as_i64().unwrap_or(0));
    write_pb_double(&mut scratch, 19, route_obj["average_step_stride"].as_f64().unwrap_or(0.0));
    write_pb_int(&mut scratch, 22, route_obj["total_step"].as_i64().unwrap_or(0));
    write_pb_int(&mut scratch, 23, route_obj["max_step_cadence"].as_i64().unwrap_or(0));
    write_pb_double(&mut scratch, 24, route_obj["average_temperature"].as_f64().unwrap_or(18.0));

    let empty_pts = Vec::new();
    let points = route_obj["points"].as_array().unwrap_or(&empty_pts);
    let mut body = Vec::with_capacity(scratch.len() + points.len() * 112);
    write_pb_msg(&mut body, 1, &scratch);

    for pt in points {
        let t = pt["tostartcostTime"].as_f64().unwrap_or(0.0);
        let pt_ms = start_ms + (t * 1000.0).round() as i64;
        scratch.clear();
        write_pb_str(&mut scratch, 1, &fmt_time_local(pt_ms));
        write_pb_double(&mut scratch, 2, pt["latitude"].as_f64().unwrap_or(0.0));
        write_pb_double(&mut scratch, 3, pt["longitude"].as_f64().unwrap_or(0.0));
        write_pb_double(&mut scratch, 4, pt["elevation"].as_f64().unwrap_or(0.0));
        write_pb_double(&mut scratch, 5, pt["hAccuracy"].as_f64().unwrap_or(5.0));
        write_pb_int(&mut scratch, 7, pt["type"].as_i64().unwrap_or(0));
        write_pb_double(&mut scratch, 8, pt["tostartdistance"].as_f64().unwrap_or(0.0));
        write_pb_double(&mut scratch, 9, t);
        write_pb_msg(&mut body, 2, &scratch);
    }

    if opts.cadence > 0 {
        for (i, pt) in points.iter().enumerate() {
            let cur_t = pt["tostartcostTime"].as_f64().unwrap_or(0.0);
            let prev_t = if i > 0 {
                points[i - 1]["tostartcostTime"].as_f64().unwrap_or(0.0)
            } else {
                cur_t
            };
            let dt = (cur_t - prev_t).max(0.0);
            let steps = ((opts.cadence as f64 / 60.0) * dt).round() as i64;
            scratch.clear();
            write_pb_double(&mut scratch, 1, cur_t);
            write_pb_int(&mut scratch, 2, steps);
            write_pb_double(&mut scratch, 3, pt["tostartdistance"].as_f64().unwrap_or(0.0));
            write_pb_msg(&mut body, 5, &scratch);
        }
    }

    if let Some(hrs) = route_obj["heartrates"].as_array() {
        for h in hrs {
            scratch.clear();
            write_pb_double(&mut scratch, 1, h["t"].as_f64().unwrap_or(0.0));
            write_pb_int(&mut scratch, 2, h["bpm"].as_i64().unwrap_or(0));
            write_pb_msg(&mut body, 4, &scratch);
        }
    }

    let mut uid_msg = Vec::with_capacity(opts.uid.len() + 4);
    write_pb_str(&mut uid_msg, 1, &opts.uid);

    let mut device_msg = Vec::with_capacity(64);
    write_pb_str(&mut device_msg, 1, "vivo");
    write_pb_str(&mut device_msg, 2, "V2364A");
    write_pb_str(&mut device_msg, 3, "V2364A");
    write_pb_str(&mut device_msg, 4, "Android 15");

    let mut client_info = Vec::with_capacity(160);
    write_pb_str(&mut client_info, 1, "10.82.3");
    write_pb_str(&mut client_info, 2, "10.82.3");
    write_pb_str(&mut client_info, 3, "10.82.3");
    write_pb_str(&mut client_info, 4, "5710");
    write_pb_str(&mut client_info, 5, "");
    write_pb_str(&mut client_info, 6, "");
    write_pb_str(&mut client_info, 7, "武汉");
    write_pb_msg(&mut client_info, 8, &uid_msg);
    write_pb_msg(&mut client_info, 9, &device_msg);
    write_pb_str(&mut client_info, 10, &fmt_time_local(now_unix_ms()));

    let mut out = Vec::with_capacity(body.len() + client_info.len() + 32);
    write_pb_str(&mut out, 1, "");
    write_pb_msg(&mut out, 2, &body);
    write_pb_msg(&mut out, 5, &client_info);
    out
}

pub fn build_codoon_package(
    file_name: &str,
    file_buf: &[u8],
    opts: &CodoonBuildOpts,
) -> Result<CodoonBuiltPackage> {
    let lower = file_name.to_lowercase();
    let ext = lower.rsplit('.').next().unwrap_or("");
    let start_override = opts
        .start
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .and_then(|s| {
            parse_iso_ms(s).or_else(|| {
                chrono::NaiveDateTime::parse_from_str(s.trim(), "%Y-%m-%dT%H:%M")
                    .or_else(|_| chrono::NaiveDateTime::parse_from_str(s.trim(), "%Y-%m-%d %H:%M:%S"))
                    .ok()
                    .and_then(|ndt| FixedOffset::east_opt(8 * 3600).unwrap().from_local_datetime(&ndt).single())
                    .map(|dt| dt.timestamp_millis())
            })
        });

    let route_obj: Value = if ext == "json" || ext == "txt" {
        let mut parsed: Value = serde_json::from_slice(file_buf)
            .map_err(|_| FitToolError::bad_request("JSON 轨迹格式无效"))?;
        if parsed.get("points").and_then(Value::as_array).is_some()
            && parsed.get("StartDateTime").is_some()
        {
            if let Some(new_start) = start_override {
                let old_start = parsed["StartDateTime"].as_i64().unwrap_or(new_start);
                let old_end = parsed["EndDateTime"].as_i64().unwrap_or(old_start);
                let delta = new_start - old_start;
                parsed["StartDateTime"] = json!(new_start);
                parsed["EndDateTime"] = json!(old_end + delta);
            }
            parsed
        } else {
            let arr = if let Some(a) = parsed.as_array() {
                a.clone()
            } else if let Some(a) = parsed.get("samples").and_then(Value::as_array) {
                a.clone()
            } else {
                Vec::new()
            };
            let mut raw = Vec::new();
            for item in arr {
                if let Some(pair) = item.as_array() {
                    if pair.len() >= 2 {
                        if let (Some(lat), Some(lng)) = (pair[0].as_f64(), pair[1].as_f64()) {
                            raw.push(RawSample { lat, lng, ele: 0.0, ms: None, dist: None, hr: 0 });
                        }
                    }
                } else if let (Some(lat), Some(lng)) = (
                    item.get("lat").and_then(Value::as_f64),
                    item.get("lng").and_then(Value::as_f64),
                ) {
                    raw.push(RawSample {
                        lat,
                        lng,
                        ele: item.get("ele").or_else(|| item.get("elevation")).and_then(Value::as_f64).unwrap_or(0.0),
                        ms: item.get("ms").or_else(|| item.get("t")).and_then(Value::as_i64),
                        dist: item.get("dist").and_then(Value::as_f64),
                        hr: item.get("hr").and_then(Value::as_u64).unwrap_or(0) as u8,
                    });
                }
            }
            samples_to_route_obj(raw, start_override, opts, file_name)?
        }
    } else {
        let raw = match ext {
            "fit" => parse_fit_samples(file_buf)?,
            "gpx" => parse_gpx(&String::from_utf8_lossy(file_buf)),
            "tcx" => parse_tcx(&String::from_utf8_lossy(file_buf)),
            _ => {
                return Err(FitToolError::bad_request(format!(
                    "不支持的文件类型：.{ext}（支持 .fit / .gpx / .tcx / .json）"
                )));
            }
        };
        samples_to_route_obj(raw, start_override, opts, file_name)?
    };

    let points = route_obj["points"]
        .as_array()
        .filter(|a| a.len() >= 2)
        .ok_or_else(|| FitToolError::bad_request("轨迹点太少，咕咚不会入库"))?;

    let pb_raw = build_pb(&route_obj, opts);
    let pb_entry = brotli_compress(&pb_raw)?;
    let rd_json = serde_json::to_vec(&route_obj)
        .map_err(|e| FitToolError::internal(format!("序列化 route_data 失败: {e}")))?;
    let rd_entry = brotli_compress(&rd_json)?;

    let start_ms = route_obj["StartDateTime"].as_i64().unwrap_or(0);
    let end_ms = route_obj["EndDateTime"].as_i64().unwrap_or(start_ms);
    let raw_summary = json!({
        "data_version": 2,
        "end_time": end_ms / 1000,
        "sport_type": 0,
        "start_time": start_ms / 1000,
        "user_age": 25,
        "user_gender": 1,
        "user_height": 170,
        "user_weight": 60
    });
    let raw_entry = zip_store(&[ZipEntry {
        name: "raw_summary.json".into(),
        data: serde_json::to_vec(&raw_summary).unwrap_or_default(),
    }]);

    let meta = json!({
        "raw_compress_method": "zip",
        "raw_data_key": sub_signature(&raw_entry, &opts.uid),
        "raw_data_version": "0.0.1",
        "route_compress_method": "brotli",
        "route_data_key": sub_signature(&rd_entry, &opts.uid),
        "route_data_version": "0.0.1",
        "route_pb_data_key": sub_signature(&pb_entry, &opts.uid)
    });

    let zip = zip_store(&[
        ZipEntry { name: "route_pb_data".into(), data: pb_entry },
        ZipEntry { name: "route_data".into(), data: rd_entry },
        ZipEntry { name: "raw_data".into(), data: raw_entry },
        ZipEntry { name: "meta.json".into(), data: serde_json::to_vec(&meta).unwrap_or_default() },
    ]);

    let total_len = route_obj["total_length"].as_f64().unwrap_or(0.0);
    let total_time = route_obj["TotalTime"].as_f64().unwrap_or(0.0);
    let pace_sec = if total_len > 1.0 {
        (total_time / (total_len / 1000.0)).round() as u64
    } else {
        0
    };
    let pace = format!("{}'{:02}\"", pace_sec / 60, pace_sec % 60);

    Ok(CodoonBuiltPackage {
        zip,
        summary: CodoonPackageSummary {
            distance: round_dp(total_len / 1000.0, 2),
            duration: total_time.round().max(0.0) as u64,
            pace,
            points: points.len(),
            start_text: fmt_time_local(start_ms),
            start_ms,
            pb_size: pb_raw.len(),
        },
    })
}

fn samples_to_route_obj(
    mut raw: Vec<RawSample>,
    start_override: Option<i64>,
    opts: &CodoonBuildOpts,
    file_name: &str,
) -> Result<Value> {
    if raw.len() < 2 {
        return Err(FitToolError::bad_request(format!("文件里没有解析到足够轨迹点：{file_name}")));
    }
    if raw[0].ms.is_none() {
        let base_ms = start_override.unwrap_or_else(now_unix_ms);
        let mut t = 0.0;
        for i in 0..raw.len() {
            if i > 0 {
                t += haversine_distance(raw[i - 1].lat, raw[i - 1].lng, raw[i].lat, raw[i].lng)
                    / (10.0 / 3.6);
            }
            raw[i].ms = Some(base_ms + (t * 1000.0).round() as i64);
        }
    }
    let norm = normalize_samples(&raw, start_override);
    let start = start_override.unwrap_or(norm.start_ms);
    let end = start + (norm.total_time * 1000.0).round() as i64;
    let has_hr = norm.pts.iter().any(|p| p.hr > 0);

    // Safe iterative max (fixes Math.max(...points) stack overflow on huge tracks)
    let mut max_speed = 0.0f64;
    let mut climb = 0.0f64;
    let mut max_elev = norm.pts[0].elev;
    let mut points = Vec::with_capacity(norm.pts.len());
    for (i, p) in norm.pts.iter().enumerate() {
        let spd = round_dp(p.speed, 3);
        if spd > max_speed {
            max_speed = spd;
        }
        if p.elev > max_elev {
            max_elev = p.elev;
        }
        if i > 0 {
            let diff = p.elev - norm.pts[i - 1].elev;
            if diff > 0.0 {
                climb += diff;
            }
        }
        points.push(json!({
            "elevation": round_dp(p.elev, 1),
            "hAccuracy": 5,
            "latitude": round_dp(p.lat, 6),
            "longitude": round_dp(p.lng, 6),
            "topreviouscostTime": round_dp(p.dt, 2),
            "distance": round_dp(p.dist, 1),
            "topreviousenergy": 0,
            "topreviousspeed": spd,
            "tostartcostTime": round_dp(p.time, 2),
            "tostartdistance": round_dp(p.dist, 1),
            "type": 0
        }));
    }

    let cadence = opts.cadence;
    let calories = ((norm.total_dist / 1000.0) * 62.0).round() as i64;
    let total_step = if cadence > 0 {
        ((norm.total_time * cadence as f64) / 60.0).round() as i64
    } else {
        0
    };
    let avg_stride = if total_step > 0 {
        round_dp((norm.total_dist / total_step as f64) * 100.0, 1)
    } else {
        0.0
    };
    // Guard divide-by-zero when total_time == 0
    let avg_speed = if norm.total_time > 0.0 {
        round_dp(norm.total_dist / norm.total_time, 4)
    } else {
        0.0
    };
    let heartrates: Vec<Value> = if has_hr {
        norm.pts
            .iter()
            .map(|p| json!({ "t": round_dp(p.time, 2), "bpm": p.hr }))
            .collect()
    } else {
        Vec::new()
    };

    Ok(json!({
        "AverageSpeed": avg_speed,
        "ClimbingAltitude": climb.round() as i64,
        "EndDateTime": end,
        "locationcount": points.len(),
        "MaxAltitude": max_elev,
        "MaxToPreviousSpeed": max_speed,
        "StartDateTime": start,
        "total_calories": calories,
        "total_length": norm.total_dist,
        "TotalTime": norm.total_time,
        "activity_type": opts.sport.max(1),
        "ad_disabled": 0,
        "average_step_cadence": cadence,
        "average_step_stride": avg_stride,
        "total_step": total_step,
        "average_temperature": 18,
        "end_version": "10.82.3",
        "goal_type": 0,
        "goal_value": 0,
        "half_marathon": 0,
        "highest_speed_perkm": (max_speed * 3600.0).round() as i64,
        "IncreasedAltitude": climb.round() as i64,
        "activity_result": 0,
        "is_baidu": 0,
        "is_crash_restore": 0,
        "is_in_room": 0,
        "is_live": 0,
        "is_open": 0,
        "is_real": 0,
        "is_root": 0,
        "is_user_stopsports_abnormal": 0,
        "last_of_program": 0,
        "marathon": 0,
        "max_step_cadence": if cadence > 0 { (cadence as f64 * 1.1).round() as i64 } else { 0 },
        "points": points,
        "heartrates": heartrates
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fit::encoder::encode_fit_buffer_with_rng;
    use crate::fit::simulator::{simulate_run_with_rng, SimRequest};
    use crate::geo::LatLng;
    use crate::rng::FastRng;
    use crate::zip_util::unzip_buffer;

    #[test]
    fn codoon_package_builds_clean_zip_with_brotli() {
        let mut rng = FastRng::new(123);
        let pts = vec![
            LatLng { lat: 30.5920, lng: 114.3050 },
            LatLng { lat: 30.5960, lng: 114.3050 },
            LatLng { lat: 30.5960, lng: 114.3090 },
        ];
        let req = SimRequest {
            start_time: Some("2026-12-13T08:00:00.000Z".into()),
            points: Some(pts),
            pace_seconds_per_km: Some(360.0),
            hr_rest: Some(60.0),
            hr_max: Some(180.0),
            lap_count: Some(1.0),
            weight_kg: Some(65.0),
            height_cm: None,
            drift_meters: None,
            wave_meters: None,
            pace_jitter_sec: None,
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
            pace_mode: None,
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

        let pkg = build_codoon_package(
            "test.fit",
            &fit,
            &CodoonBuildOpts {
                uid: "12345678".into(),
                sport: 1,
                cadence: 176,
                start: None,
            },
        )
        .unwrap();

        let entries = unzip_buffer(&pkg.zip).unwrap();
        let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, vec!["route_pb_data", "route_data", "raw_data", "meta.json"]);
        assert!(pkg.summary.distance > 0.5);
        assert!(pkg.summary.points >= 3);

        // Regression: overriding start date to a later day must preserve positive duration!
        let pkg_override = build_codoon_package(
            "test.fit",
            &fit,
            &CodoonBuildOpts {
                uid: "12345678".into(),
                sport: 1,
                cadence: 176,
                start: Some("2026-12-20T09:30".into()),
            },
        )
        .unwrap();
        assert_eq!(pkg_override.summary.duration, pkg.summary.duration);
        assert!(pkg_override.summary.start_text.starts_with("2026-12-20T09:30"));
    }

    #[test]
    fn codoon_token_request_does_not_double_encode_special_chars() {
        let q = build_login_query("13800138000", "P@ss+w0rd#1").unwrap();
        assert!(q.contains("password=P%40ss%2Bw0rd%231"));
        let (url, hdrs) = build_token_request(&q).unwrap();
        assert!(url.contains("password=P%40ss%2Bw0rd%231"));
        assert!(!url.contains("%2540"));
        assert!(hdrs.contains_key("SignatureV3"));
    }

    #[test]
    fn parse_gpx_handles_malformed_tags_without_panicking() {
        let bad = r#"<gpx><trkpt lat="30.5" </trkpt><trkpt lat="NaN" lon="114.3"></trkpt><trkpt lat="30.5" lon="114.3"/></gpx>"#;
        let pts = parse_gpx(bad);
        assert!(pts.len() <= 1);
    }
}
