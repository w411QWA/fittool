use crate::fit::encoder::FIT_EPOCH_UNIX_SEC;
use crate::geo::from_semicircles;
use crate::{FitToolError, Result};

#[derive(Debug, Clone)]
pub struct DecodedRecord {
    pub timestamp_ms: Option<i64>,
    pub lat: Option<f64>,
    pub lng: Option<f64>,
    pub distance: Option<f64>,
    pub altitude: Option<f64>,
    pub heart_rate: Option<u8>,
    pub cadence_half_spm: Option<u8>,
    pub running_cadence: Option<u8>,
    pub total_cycles: Option<u32>,
    pub speed: Option<f64>,
    pub power: Option<u16>,
    pub stance_time_ms: Option<f64>,
    pub vertical_oscillation_mm: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct DecodedFit {
    pub records: Vec<DecodedRecord>,
    pub session_total_ascent: Option<u16>,
    pub session_total_distance: Option<f64>,
    pub session_total_timer_time: Option<f64>,
}

#[derive(Debug, Clone)]
struct FieldDef {
    num: u8,
    size: u8,
    base_type: u8,
}

#[derive(Debug, Clone)]
struct MesgDef {
    arch: u8, // 0 = LE, 1 = BE
    mesg_num: u16,
    fields: Vec<FieldDef>,
    total_field_bytes: usize,
    dev_data_bytes: usize,
}

fn read_u16(buf: &[u8], off: usize, arch: u8) -> u16 {
    let b = [buf[off], buf[off + 1]];
    if arch == 0 {
        u16::from_le_bytes(b)
    } else {
        u16::from_be_bytes(b)
    }
}

fn read_u32(buf: &[u8], off: usize, arch: u8) -> u32 {
    let b = [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]];
    if arch == 0 {
        u32::from_le_bytes(b)
    } else {
        u32::from_be_bytes(b)
    }
}

fn read_i32(buf: &[u8], off: usize, arch: u8) -> i32 {
    let b = [buf[off], buf[off + 1], buf[off + 2], buf[off + 3]];
    if arch == 0 {
        i32::from_le_bytes(b)
    } else {
        i32::from_be_bytes(b)
    }
}

/// Pure-Rust Garmin FIT binary decoder supporting signed sint32 coordinates (all hemispheres),
/// compressed timestamp headers, developer fields, little/big endian, and Garmin scale/offset.
pub fn decode_fit(buf: &[u8]) -> Result<DecodedFit> {
    if buf.len() < 14 {
        return Err(FitToolError::bad_request("FIT 文件过小或格式无效"));
    }
    let header_len = buf[0] as usize;
    if header_len < 12 || header_len > buf.len() {
        return Err(FitToolError::bad_request("FIT 文件头长度无效"));
    }
    if &buf[8..12] != b".FIT" {
        return Err(FitToolError::bad_request("不是有效的 FIT 文件（缺少 .FIT 标识）"));
    }
    let data_len = u32::from_le_bytes([buf[4], buf[5], buf[6], buf[7]]) as usize;
    let end = header_len.saturating_add(data_len).min(buf.len());

    let mut defs: [Option<MesgDef>; 16] = std::array::from_fn(|_| None);
    let mut pos = header_len;
    let mut last_timestamp: u32 = 0;

    let mut records = Vec::new();
    let mut session_total_ascent = None;
    let mut session_total_distance = None;
    let mut session_total_timer_time = None;

    while pos < end {
        let hdr = buf[pos];
        pos += 1;

        let is_compressed_ts = (hdr & 0x80) != 0;
        let is_def = !is_compressed_ts && (hdr & 0x40) != 0;

        if is_def {
            if pos + 5 > end {
                break;
            }
            let local_num = hdr & 0x0f;
            let has_dev_fields = (hdr & 0x20) != 0;
            let arch = buf[pos + 1];
            let mesg_num = read_u16(buf, pos + 2, arch);
            let field_count = buf[pos + 4] as usize;
            pos += 5;

            if pos + field_count * 3 > end {
                break;
            }
            let mut fields = Vec::with_capacity(field_count);
            let mut total_field_bytes = 0usize;
            for _ in 0..field_count {
                let sz = buf[pos + 1];
                total_field_bytes += sz as usize;
                fields.push(FieldDef {
                    num: buf[pos],
                    size: sz,
                    base_type: buf[pos + 2],
                });
                pos += 3;
            }

            let mut dev_data_bytes = 0usize;
            if has_dev_fields && pos < end {
                let dev_count = buf[pos] as usize;
                pos += 1;
                if pos + dev_count * 3 <= end {
                    for _ in 0..dev_count {
                        dev_data_bytes += buf[pos + 1] as usize;
                        pos += 3;
                    }
                } else {
                    break;
                }
            }

            defs[local_num as usize] = Some(MesgDef {
                arch,
                mesg_num,
                fields,
                total_field_bytes,
                dev_data_bytes,
            });
            continue;
        }

        let (local_num, compressed_ts) = if is_compressed_ts {
            let lnum = (hdr >> 5) & 0x03;
            let offset = (hdr & 0x1f) as u32;
            let ts = if offset >= (last_timestamp & 0x1f) {
                (last_timestamp & !0x1f) + offset
            } else {
                (last_timestamp & !0x1f) + 0x20 + offset
            };
            last_timestamp = ts;
            (lnum, Some(ts))
        } else {
            (hdr & 0x0f, None)
        };

        let Some(def) = defs[local_num as usize].as_ref() else {
            break;
        };

        let total_field_bytes = def.total_field_bytes;
        if pos + total_field_bytes + def.dev_data_bytes > end {
            break;
        }

        if def.mesg_num == 20 {
            // RECORD
            let mut rec = DecodedRecord {
                timestamp_ms: compressed_ts.map(|ts| (FIT_EPOCH_UNIX_SEC + ts as i64) * 1000),
                lat: None,
                lng: None,
                distance: None,
                altitude: None,
                heart_rate: None,
                cadence_half_spm: None,
                running_cadence: None,
                total_cycles: None,
                speed: None,
                power: None,
                stance_time_ms: None,
                vertical_oscillation_mm: None,
            };
            let mut enhanced_alt: Option<f64> = None;
            let mut enhanced_spd: Option<f64> = None;

            for f in &def.fields {
                let sz = f.size as usize;
                let _bt = f.base_type;
                match f.num {
                    253 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            last_timestamp = raw;
                            rec.timestamp_ms = Some((FIT_EPOCH_UNIX_SEC + raw as i64) * 1000);
                        }
                    }
                    0 if sz == 4 => {
                        let raw = read_i32(buf, pos, def.arch);
                        if raw != i32::MAX {
                            let lat = from_semicircles(raw);
                            if lat.abs() <= 90.0 {
                                rec.lat = Some(lat);
                            }
                        }
                    }
                    1 if sz == 4 => {
                        let raw = read_i32(buf, pos, def.arch);
                        if raw != i32::MAX {
                            let lng = from_semicircles(raw);
                            if lng.abs() <= 180.0 {
                                rec.lng = Some(lng);
                            }
                        }
                    }
                    2 if sz == 2 => {
                        let raw = read_u16(buf, pos, def.arch);
                        if raw != u16::MAX {
                            rec.altitude = Some((raw as f64) / 5.0 - 500.0);
                        }
                    }
                    78 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            enhanced_alt = Some((raw as f64) / 5.0 - 500.0);
                        }
                    }
                    3 if sz == 1 => {
                        let raw = buf[pos];
                        if raw != u8::MAX {
                            rec.heart_rate = Some(raw);
                        }
                    }
                    4 if sz == 1 => {
                        let raw = buf[pos];
                        if raw != u8::MAX {
                            rec.cadence_half_spm = Some(raw);
                        }
                    }
                    5 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            rec.distance = Some((raw as f64) / 100.0);
                        }
                    }
                    6 if sz == 2 => {
                        let raw = read_u16(buf, pos, def.arch);
                        if raw != u16::MAX {
                            rec.speed = Some((raw as f64) / 1000.0);
                        }
                    }
                    73 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            enhanced_spd = Some((raw as f64) / 1000.0);
                        }
                    }
                    7 if sz == 2 => {
                        let raw = read_u16(buf, pos, def.arch);
                        if raw != u16::MAX {
                            rec.power = Some(raw);
                        }
                    }
                    19 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            rec.total_cycles = Some(raw);
                        }
                    }
                    39 if sz == 2 => {
                        let raw = read_u16(buf, pos, def.arch);
                        if raw != u16::MAX {
                            rec.vertical_oscillation_mm = Some((raw as f64) / 10.0);
                        }
                    }
                    41 if sz == 2 => {
                        let raw = read_u16(buf, pos, def.arch);
                        if raw != u16::MAX {
                            rec.stance_time_ms = Some((raw as f64) / 10.0);
                        }
                    }
                    _ => {}
                }
                pos += sz;
            }
            if enhanced_alt.is_some() {
                rec.altitude = enhanced_alt;
            }
            if enhanced_spd.is_some() {
                rec.speed = enhanced_spd;
            }
            pos += def.dev_data_bytes;
            records.push(rec);
        } else if def.mesg_num == 18 {
            // SESSION
            for f in &def.fields {
                let sz = f.size as usize;
                match f.num {
                    253 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            last_timestamp = raw;
                        }
                    }
                    8 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            session_total_timer_time = Some((raw as f64) / 1000.0);
                        }
                    }
                    9 if sz == 4 => {
                        let raw = read_u32(buf, pos, def.arch);
                        if raw != u32::MAX {
                            session_total_distance = Some((raw as f64) / 100.0);
                        }
                    }
                    22 if sz == 2 => {
                        let raw = read_u16(buf, pos, def.arch);
                        if raw != u16::MAX {
                            session_total_ascent = Some(raw);
                        }
                    }
                    _ => {}
                }
                pos += sz;
            }
            pos += def.dev_data_bytes;
        } else {
            // Update last_timestamp from other messages that have field 253
            for f in &def.fields {
                let sz = f.size as usize;
                if f.num == 253 && sz == 4 {
                    let raw = read_u32(buf, pos, def.arch);
                    if raw != u32::MAX {
                        last_timestamp = raw;
                    }
                }
                pos += sz;
            }
            pos += def.dev_data_bytes;
        }
    }

    Ok(DecodedFit {
        records,
        session_total_ascent,
        session_total_distance,
        session_total_timer_time,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fit::encoder::encode_fit_buffer_with_rng;
    use crate::fit::simulator::{simulate_run_with_rng, SimRequest};
    use crate::geo::LatLng;
    use crate::rng::FastRng;

    #[test]
    fn encode_then_decode_roundtrip() {
        let mut rng = FastRng::new(42);
        let pts = vec![
            LatLng { lat: 30.5920, lng: 114.3050 },
            LatLng { lat: 30.5930, lng: 114.3050 },
            LatLng { lat: 30.5930, lng: 114.3065 },
            LatLng { lat: 30.5920, lng: 114.3065 },
            LatLng { lat: 30.5920, lng: 114.3050 },
        ];
        let req = SimRequest {
            start_time: Some("2026-12-13T08:00:00.000Z".into()),
            points: Some(pts),
            pace_seconds_per_km: Some(360.0),
            hr_rest: Some(60.0),
            hr_max: Some(180.0),
            lap_count: Some(2.3),
            weight_kg: Some(65.0),
            height_cm: Some(175.0),
            drift_meters: Some(1.0),
            wave_meters: Some(0.8),
            pace_jitter_sec: Some(10.0),
            target_distance_km: None,
            target_distance_km_jitter: None,
            target_avg_hr: Some(152.0),
            target_cadence: None,
            ascent_meters: Some(15.0),
            avg_power_w: Some(240.0),
            target_calories: None,
            target_avg_hr_jitter: None,
            target_cadence_jitter: None,
            ascent_meters_jitter: None,
            avg_power_w_jitter: None,
            target_calories_jitter: None,
            pace_mode: Some("step".into()),
            include_hr: Some(true),
            include_ascent: Some(true),
            include_power: Some(true),
            include_dynamics: Some(true),
            random_start: Some(false),
            start_fraction: None,
            variant_index: None,
            save_root: None,
            save_mode: None,
        };
        let sim = simulate_run_with_rng(&req, &mut rng).unwrap();
        let buf = encode_fit_buffer_with_rng(&sim, &mut rng);
        let decoded = decode_fit(&buf).unwrap();
        assert_eq!(decoded.records.len(), sim.samples.len());
        assert_eq!(decoded.session_total_ascent, Some(15));
        assert!((decoded.session_total_distance.unwrap() - sim.total_distance_meters).abs() < 1.0);
        assert!(decoded.records[0].heart_rate.is_some());
        assert!(decoded.records[0].power.is_some());
        assert!(decoded.records[0].stance_time_ms.is_some());
    }

    #[test]
    fn negative_hemisphere_coordinates_decode_correctly() {
        let mut rng = FastRng::new(99);
        let pts = vec![
            LatLng { lat: -33.8688, lng: -151.2093 },
            LatLng { lat: -33.8650, lng: -151.2050 },
        ];
        let req = SimRequest {
            start_time: Some("2026-12-13T08:00:00.000Z".into()),
            points: Some(pts),
            pace_seconds_per_km: Some(360.0),
            hr_rest: None,
            hr_max: None,
            lap_count: Some(1.0),
            weight_kg: None,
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
            include_hr: Some(false),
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
        let buf = encode_fit_buffer_with_rng(&sim, &mut rng);
        let decoded = decode_fit(&buf).unwrap();
        assert_eq!(decoded.records.len(), 2);
        assert!((decoded.records[0].lat.unwrap() - (-33.8688)).abs() < 1e-5);
        assert!((decoded.records[0].lng.unwrap() - (-151.2093)).abs() < 1e-5);
        assert!(decoded.records[0].heart_rate.is_none());
        assert!(decoded.records[0].power.is_none());
        assert!(decoded.records[0].stance_time_ms.is_none());
    }
}
