use crate::fit::simulator::{simulate_cadence, RunSample, SimResult};
use crate::geo::to_semicircles;
use crate::rng::FastRng;

pub const FIT_EPOCH_UNIX_SEC: i64 = 631_065_600;

const BASE_ENUM: u8 = 0x00;
const BASE_UINT8: u8 = 0x02;
const BASE_STRING: u8 = 0x07;
const BASE_UINT16: u8 = 0x84;
const BASE_SINT32: u8 = 0x85;
const BASE_UINT32: u8 = 0x86;
const BASE_UINT32Z: u8 = 0x8C;

const MESG_FILE_ID: u16 = 0;
const MESG_SESSION: u16 = 18;
const MESG_LAP: u16 = 19;
const MESG_RECORD: u16 = 20;
const MESG_EVENT: u16 = 21;
const MESG_DEVICE_INFO: u16 = 23;
const MESG_ACTIVITY: u16 = 34;

const CRC_TABLE: [u16; 16] = [
    0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
    0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400,
];

pub fn fit_crc16(bytes: &[u8]) -> u16 {
    let mut crc: u16 = 0;
    for &byte in bytes {
        let mut tmp = CRC_TABLE[(crc & 0x0f) as usize];
        crc = (crc >> 4) & 0x0fff;
        crc ^= tmp ^ CRC_TABLE[(byte & 0x0f) as usize];
        tmp = CRC_TABLE[(crc & 0x0f) as usize];
        crc = (crc >> 4) & 0x0fff;
        crc ^= tmp ^ CRC_TABLE[((byte >> 4) & 0x0f) as usize];
    }
    crc
}

#[inline]
fn ms_to_fit_timestamp(unix_ms: i64) -> u32 {
    let sec = (unix_ms as f64 / 1000.0).round() as i64;
    sec.saturating_sub(FIT_EPOCH_UNIX_SEC).max(0) as u32
}

struct FitWriter {
    data: Vec<u8>,
}

impl FitWriter {
    fn new(capacity: usize) -> Self {
        Self {
            data: Vec::with_capacity(capacity),
        }
    }

    fn write_definition(&mut self, local_num: u8, global_mesg: u16, fields: &[(u8, u8, u8)]) {
        self.data.push(0x40 | (local_num & 0x0f));
        self.data.push(0); // reserved
        self.data.push(0); // architecture: 0 = little-endian
        self.data.extend_from_slice(&global_mesg.to_le_bytes());
        self.data.push(fields.len() as u8);
        for &(fnum, size, base_type) in fields {
            self.data.push(fnum);
            self.data.push(size);
            self.data.push(base_type);
        }
    }

    #[inline]
    fn begin_data(&mut self, local_num: u8) {
        self.data.push(local_num & 0x0f);
    }

    #[inline]
    fn u8(&mut self, v: u8) {
        self.data.push(v);
    }

    #[inline]
    fn u16(&mut self, v: u16) {
        self.data.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    fn u32(&mut self, v: u32) {
        self.data.extend_from_slice(&v.to_le_bytes());
    }

    #[inline]
    fn i32(&mut self, v: i32) {
        self.data.extend_from_slice(&v.to_le_bytes());
    }

    fn fixed_str(&mut self, s: &str, len: usize) {
        let bytes = s.as_bytes();
        let copy_len = bytes.len().min(len.saturating_sub(1));
        self.data.extend_from_slice(&bytes[..copy_len]);
        for _ in copy_len..len {
            self.data.push(0);
        }
    }

    fn finish(self) -> Vec<u8> {
        let data_size = self.data.len() as u32;
        let mut out = Vec::with_capacity(14 + self.data.len() + 2);
        // 14-byte FIT v2.0 header
        out.push(14);
        out.push(0x20); // protocol 2.0
        out.extend_from_slice(&2158u16.to_le_bytes()); // profile 21.58
        out.extend_from_slice(&data_size.to_le_bytes());
        out.extend_from_slice(b".FIT");
        let hdr_crc = fit_crc16(&out[..12]);
        out.extend_from_slice(&hdr_crc.to_le_bytes());

        out.extend_from_slice(&self.data);
        let file_crc = fit_crc16(&out);
        out.extend_from_slice(&file_crc.to_le_bytes());
        out
    }
}

struct KmSplit {
    a: usize,
    b: usize,
    start_dist: f64,
    start_time: f64,
    end_dist: f64,
    end_time: f64,
}

fn build_km_splits(samples: &[RunSample], total_distance_meters: f64, total_duration_sec: f64) -> Vec<KmSplit> {
    let mut splits = Vec::new();
    let mut start_idx = 0usize;
    let mut start_dist = 0.0;
    let mut start_time = 0.0;
    let mut next_km = 1000.0;

    for i in 1..samples.len() {
        while samples[i].distance >= next_km && next_km <= total_distance_meters + 1.0 {
            let prev = &samples[i - 1];
            let cur = &samples[i];
            let seg_dist = (cur.distance - prev.distance).max(0.001);
            let frac = ((next_km - prev.distance) / seg_dist).clamp(0.0, 1.0);
            let cross_time = prev.time_sec + frac * (cur.time_sec - prev.time_sec);
            splits.push(KmSplit {
                a: start_idx,
                b: i,
                start_dist,
                start_time,
                end_dist: next_km,
                end_time: cross_time,
            });
            start_idx = i;
            start_dist = next_km;
            start_time = cross_time;
            next_km += 1000.0;
        }
    }

    if let Some(last) = samples.last() {
        if last.distance - start_dist > 1.0 {
            splits.push(KmSplit {
                a: start_idx,
                b: samples.len() - 1,
                start_dist,
                start_time,
                end_dist: last.distance,
                end_time: last.time_sec,
            });
        }
    }

    if splits.is_empty() && !samples.is_empty() {
        splits.push(KmSplit {
            a: 0,
            b: samples.len() - 1,
            start_dist: 0.0,
            start_time: 0.0,
            end_dist: total_distance_meters,
            end_time: total_duration_sec,
        });
    }
    splits
}

pub fn encode_fit_buffer(sim: &SimResult) -> Vec<u8> {
    let mut rng = FastRng::from_entropy();
    encode_fit_buffer_with_rng(sim, &mut rng)
}

pub fn encode_fit_buffer_with_rng(sim: &SimResult, rng: &mut FastRng) -> Vec<u8> {
    let mut w = FitWriter::new(1024 + sim.samples.len() * 48);

    let serial_number = rng.gen_range_u64(1_000_000_000, 3_999_999_999) as u32;
    let start_ts = ms_to_fit_timestamp(sim.start_date_ms);
    let end_ms = sim.start_date_ms + (sim.total_duration_sec * 1000.0).round() as i64;
    let end_ts = ms_to_fit_timestamp(end_ms);
    let total_cycles = (((sim.avg_cadence as f64) * sim.total_duration_sec) / 60.0)
        .round()
        .max(1.0) as u32;

    // 1. FILE_ID (local 0)
    w.write_definition(
        0,
        MESG_FILE_ID,
        &[
            (0, 1, BASE_ENUM),    // type = activity (4)
            (1, 2, BASE_UINT16),  // manufacturer = garmin (1)
            (2, 2, BASE_UINT16),  // product = 3420
            (3, 4, BASE_UINT32Z), // serial_number
            (4, 4, BASE_UINT32),  // time_created
        ],
    );
    w.begin_data(0);
    w.u8(4); // activity
    w.u16(1); // garmin
    w.u16(3420); // Forerunner 245
    w.u32(serial_number);
    w.u32(start_ts);

    // 2. DEVICE_INFO (local 1)
    w.write_definition(
        1,
        MESG_DEVICE_INFO,
        &[
            (253, 4, BASE_UINT32), // timestamp
            (0, 1, BASE_UINT8),    // device_index
            (2, 2, BASE_UINT16),   // manufacturer
            (3, 4, BASE_UINT32Z),  // serial_number
            (4, 2, BASE_UINT16),   // product
            (25, 1, BASE_ENUM),    // source_type = local (5)
            (27, 16, BASE_STRING), // product_name
        ],
    );
    w.begin_data(1);
    w.u32(start_ts);
    w.u8(0);
    w.u16(1);
    w.u32(serial_number);
    w.u16(3420);
    w.u8(5); // local
    w.fixed_str("Forerunner 245", 16);

    // 3. EVENT start (local 2)
    w.write_definition(
        2,
        MESG_EVENT,
        &[
            (253, 4, BASE_UINT32), // timestamp
            (0, 1, BASE_ENUM),     // event = timer (0)
            (1, 1, BASE_ENUM),     // event_type: start (0), stop (1)
            (3, 4, BASE_UINT32),   // data = 0
            (4, 1, BASE_UINT8),    // event_group = 0
        ],
    );
    w.begin_data(2);
    w.u32(start_ts);
    w.u8(0); // timer
    w.u8(0); // start
    w.u32(0);
    w.u8(0);

    // 4. LAPs (local 3)
    let mut lap_fields: Vec<(u8, u8, u8)> = vec![
        (253, 4, BASE_UINT32), // timestamp
        (2, 4, BASE_UINT32),   // start_time
        (7, 4, BASE_UINT32),   // total_elapsed_time (scale 1000)
        (8, 4, BASE_UINT32),   // total_timer_time (scale 1000)
        (9, 4, BASE_UINT32),   // total_distance (scale 100)
        (10, 4, BASE_UINT32),  // total_cycles
        (11, 2, BASE_UINT16),  // total_calories
        (13, 2, BASE_UINT16),  // avg_speed (scale 1000)
        (14, 2, BASE_UINT16),  // max_speed (scale 1000)
        (17, 1, BASE_UINT8),   // avg_cadence (half spm)
        (0, 1, BASE_ENUM),     // event = lap (9)
        (1, 1, BASE_ENUM),     // event_type = stop (1)
        (24, 1, BASE_ENUM),    // lap_trigger = distance (2)
        (25, 1, BASE_ENUM),    // sport = running (1)
        (39, 1, BASE_ENUM),    // sub_sport = generic (0)
        (110, 4, BASE_UINT32), // enhanced_avg_speed (scale 1000)
        (111, 4, BASE_UINT32), // enhanced_max_speed (scale 1000)
    ];
    if sim.include_hr {
        lap_fields.push((15, 1, BASE_UINT8)); // avg_heart_rate
        lap_fields.push((16, 1, BASE_UINT8)); // max_heart_rate
        lap_fields.push((63, 1, BASE_UINT8)); // min_heart_rate
    }
    w.write_definition(3, MESG_LAP, &lap_fields);

    let splits = build_km_splits(&sim.samples, sim.total_distance_meters, sim.total_duration_sec);
    for split in &splits {
        let lap_dist = (split.end_dist - split.start_dist).max(1.0);
        let lap_time = (split.end_time - split.start_time).round().max(1.0);
        let mut hr_sum = 0u64;
        let mut lap_max_hr = 0u8;
        let mut lap_min_hr = u8::MAX;
        let mut lap_max_speed = 0.0f64;
        let mut hr_count = 0u64;
        for i in split.a..=split.b.min(sim.samples.len().saturating_sub(1)) {
            let s = &sim.samples[i];
            hr_sum += s.heart_rate as u64;
            if s.heart_rate > lap_max_hr {
                lap_max_hr = s.heart_rate;
            }
            if s.heart_rate > 0 && s.heart_rate < lap_min_hr {
                lap_min_hr = s.heart_rate;
            }
            if s.speed > lap_max_speed {
                lap_max_speed = s.speed;
            }
            hr_count += 1;
        }
        let lap_avg_hr = if hr_count > 0 {
            (hr_sum as f64 / hr_count as f64).round().clamp(0.0, 255.0) as u8
        } else {
            sim.avg_heart_rate
        };
        let lap_calories =
            ((sim.calories as f64) * (lap_dist / sim.total_distance_meters.max(1.0))).round() as u16;
        let lap_speed = lap_dist / lap_time;
        let eff_max_speed = if lap_max_speed > 0.0 { lap_max_speed } else { lap_speed };
        let lap_half_cad =
            (simulate_cadence(rng, lap_speed, sim.target_cadence, sim.height_cm) as f64 / 2.0)
                .round()
                .clamp(0.0, 254.0) as u8;
        let lap_cycles = (((lap_half_cad as f64) * 2.0 * lap_time) / 60.0)
            .round()
            .max(1.0) as u32;

        w.begin_data(3);
        w.u32(ms_to_fit_timestamp(
            sim.start_date_ms + (split.end_time * 1000.0).round() as i64,
        ));
        w.u32(ms_to_fit_timestamp(
            sim.start_date_ms + (split.start_time * 1000.0).round() as i64,
        ));
        w.u32((lap_time * 1000.0).round() as u32);
        w.u32((lap_time * 1000.0).round() as u32);
        w.u32((lap_dist * 100.0).round() as u32);
        w.u32(lap_cycles);
        w.u16(lap_calories);
        w.u16((lap_speed * 1000.0).round().clamp(0.0, 65534.0) as u16);
        w.u16((eff_max_speed * 1000.0).round().clamp(0.0, 65534.0) as u16);
        w.u8(lap_half_cad);
        w.u8(9); // lap
        w.u8(1); // stop
        w.u8(2); // distance
        w.u8(1); // running
        w.u8(0); // generic
        w.u32((lap_speed * 1000.0).round() as u32);
        w.u32((eff_max_speed * 1000.0).round() as u32);
        if sim.include_hr {
            w.u8(lap_avg_hr);
            w.u8(if lap_max_hr > 0 { lap_max_hr } else { lap_avg_hr });
            w.u8(if lap_min_hr < u8::MAX { lap_min_hr } else { lap_avg_hr });
        }
    }

    // 5. SESSION (local 4)
    let mut sess_fields: Vec<(u8, u8, u8)> = vec![
        (253, 4, BASE_UINT32), // timestamp
        (2, 4, BASE_UINT32),   // start_time
        (7, 4, BASE_UINT32),   // total_elapsed_time (scale 1000)
        (8, 4, BASE_UINT32),   // total_timer_time (scale 1000)
        (9, 4, BASE_UINT32),   // total_distance (scale 100)
        (10, 4, BASE_UINT32),  // total_cycles
        (11, 2, BASE_UINT16),  // total_calories
        (5, 1, BASE_ENUM),     // sport = running (1)
        (6, 1, BASE_ENUM),     // sub_sport = generic (0)
        (14, 2, BASE_UINT16),  // avg_speed (scale 1000)
        (15, 2, BASE_UINT16),  // max_speed (scale 1000)
        (18, 1, BASE_UINT8),   // avg_cadence (half spm)
        (22, 2, BASE_UINT16),  // total_ascent
        (0, 1, BASE_ENUM),     // event = lap (9)
        (1, 1, BASE_ENUM),     // event_type = stop (1)
        (28, 1, BASE_ENUM),    // trigger = activity_end (0)
        (124, 4, BASE_UINT32), // enhanced_avg_speed
        (125, 4, BASE_UINT32), // enhanced_max_speed
    ];
    if sim.include_hr {
        sess_fields.push((16, 1, BASE_UINT8)); // avg_heart_rate
        sess_fields.push((17, 1, BASE_UINT8)); // max_heart_rate
        sess_fields.push((64, 1, BASE_UINT8)); // min_heart_rate
    }
    let write_sess_power = sim.include_power && sim.avg_power > 0;
    if write_sess_power {
        sess_fields.push((20, 2, BASE_UINT16)); // avg_power
    }
    w.write_definition(4, MESG_SESSION, &sess_fields);

    w.begin_data(4);
    w.u32(end_ts);
    w.u32(start_ts);
    w.u32((sim.total_duration_sec * 1000.0).round() as u32);
    w.u32((sim.total_duration_sec * 1000.0).round() as u32);
    w.u32((sim.total_distance_meters * 100.0).round() as u32);
    w.u32(total_cycles);
    w.u16(sim.calories.min(u16::MAX as u32) as u16);
    w.u8(1); // running
    w.u8(0); // generic
    w.u16((sim.avg_speed * 1000.0).round().clamp(0.0, 65534.0) as u16);
    w.u16((sim.max_speed * 1000.0).round().clamp(0.0, 65534.0) as u16);
    w.u8((sim.avg_cadence as f64 / 2.0).round().clamp(0.0, 254.0) as u8);
    w.u16(if sim.include_ascent { sim.total_ascent } else { 0 });
    w.u8(9); // lap
    w.u8(1); // stop
    w.u8(0); // activity_end
    w.u32((sim.avg_speed * 1000.0).round() as u32);
    w.u32((sim.max_speed * 1000.0).round() as u32);
    if sim.include_hr {
        w.u8(sim.avg_heart_rate);
        w.u8(sim.max_heart_rate);
        w.u8(sim.min_heart_rate);
    }
    if write_sess_power {
        w.u16(sim.avg_power);
    }

    // 6. ACTIVITY (local 5)
    w.write_definition(
        5,
        MESG_ACTIVITY,
        &[
            (253, 4, BASE_UINT32), // timestamp
            (0, 4, BASE_UINT32),   // total_timer_time (scale 1000)
            (1, 2, BASE_UINT16),   // num_sessions = 1
            (2, 1, BASE_ENUM),     // type = manual (0)
        ],
    );
    w.begin_data(5);
    w.u32(end_ts);
    w.u32((sim.total_duration_sec * 1000.0).round() as u32);
    w.u16(1);
    w.u8(0);

    // 7. RECORDs (local 6)
    let mut rec_fields: Vec<(u8, u8, u8)> = vec![
        (253, 4, BASE_UINT32), // timestamp
        (0, 4, BASE_SINT32),   // position_lat
        (1, 4, BASE_SINT32),   // position_long
        (5, 4, BASE_UINT32),   // distance (scale 100)
        (6, 2, BASE_UINT16),   // speed (scale 1000)
        (73, 4, BASE_UINT32),  // enhanced_speed (scale 1000)
        (4, 1, BASE_UINT8),    // cadence (half spm)
        (87, 2, BASE_UINT16),  // cycle_length16 (scale 100 -> cm)
        (19, 4, BASE_UINT32),  // total_cycles
    ];
    if sim.include_hr {
        rec_fields.push((3, 1, BASE_UINT8)); // heart_rate
    }
    if sim.include_power {
        rec_fields.push((7, 2, BASE_UINT16)); // power
    }
    if sim.include_dynamics {
        rec_fields.push((41, 2, BASE_UINT16)); // stance_time (scale 10)
        rec_fields.push((39, 2, BASE_UINT16)); // vertical_oscillation (scale 10)
    }
    w.write_definition(6, MESG_RECORD, &rec_fields);

    let mut acc_cycles = 0.0;
    for (i, sample) in sim.samples.iter().enumerate() {
        let point = sim
            .cleaned_points
            .get(i)
            .copied()
            .unwrap_or(crate::geo::LatLng {
                lat: sample.lat,
                lng: sample.lng,
            });
        let ts = ms_to_fit_timestamp(sim.start_date_ms + (sample.time_sec * 1000.0).round() as i64);
        let cadence_spm = simulate_cadence(rng, sample.speed, sim.target_cadence, sim.height_cm);
        let stride_cm = ((sample.speed / (cadence_spm as f64 / 60.0)) * 100.0)
            .round()
            .clamp(40.0, 300.0) as u16;
        let power = ((sim.avg_power as f64)
            + (sample.speed - sim.avg_speed) * 55.0
            + (rng.next_f64() - 0.5) * 24.0)
            .round()
            .clamp(90.0, 2000.0) as u16;
        let stance_time = (300.0 - sample.speed * 22.0 + (rng.next_f64() - 0.5) * 20.0)
            .round()
            .clamp(180.0, 600.0);
        let vertical_osc = (105.0 - (sample.speed - 2.5) * 8.0 + (rng.next_f64() - 0.5) * 12.0)
            .round()
            .clamp(60.0, 250.0);
        let dt = if i > 0 {
            (sample.time_sec - sim.samples[i - 1].time_sec).max(0.2)
        } else {
            1.0
        };
        acc_cycles += (cadence_spm as f64 / 60.0) * dt;

        w.begin_data(6);
        w.u32(ts);
        w.i32(to_semicircles(point.lat));
        w.i32(to_semicircles(point.lng));
        w.u32((sample.distance * 100.0).round() as u32);
        w.u16((sample.speed * 1000.0).round().clamp(0.0, 65534.0) as u16);
        w.u32((sample.speed * 1000.0).round() as u32);
        w.u8((cadence_spm as f64 / 2.0).round().clamp(0.0, 254.0) as u8);
        w.u16(stride_cm);
        w.u32(acc_cycles.round() as u32);
        if sim.include_hr {
            w.u8(sample.heart_rate);
        }
        if sim.include_power {
            w.u16(power);
        }
        if sim.include_dynamics {
            w.u16((stance_time * 10.0).round() as u16);
            w.u16((vertical_osc * 10.0).round() as u16);
        }
    }

    // 8. EVENT stop (reuses local 2)
    w.begin_data(2);
    w.u32(end_ts);
    w.u8(0); // timer
    w.u8(1); // stop
    w.u32(0);
    w.u8(0);

    w.finish()
}
