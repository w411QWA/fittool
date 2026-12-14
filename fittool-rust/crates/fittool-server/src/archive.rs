use crate::config::{desktop_dir, Campus};
use chrono::{DateTime, Datelike, Duration, Local, TimeZone, Timelike};
use fittool_core::geo::{haversine_distance, LatLng};
use fittool_core::zip_util::{unzip_buffer, zip_store, ZipEntry};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

static ZIP_ARCHIVE_LOCK: Mutex<()> = Mutex::new(());

fn write_file_atomic(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = target.with_extension(format!("tmp.{}.{nanos}", std::process::id()));
    std::fs::write(&tmp, bytes)?;
    if std::fs::rename(&tmp, target).is_err() {
        let _ = std::fs::remove_file(target);
        if let Err(err) = std::fs::rename(&tmp, target) {
            let _ = std::fs::remove_file(&tmp);
            return Err(err);
        }
    }
    Ok(())
}

pub fn classify_distance(distance_meters: f64) -> String {
    let km = ((distance_meters / 1000.0).floor() as i64).max(2);
    format!("{km}km跑步数据")
}

pub fn match_campus(lat: f64, lng: f64, campuses: &[Campus]) -> String {
    let mut best: Option<(&str, f64)> = None;
    for c in campuses {
        if !c.lat.is_finite() || !c.lng.is_finite() {
            continue;
        }
        let d = haversine_distance(lat, lng, c.lat, c.lng);
        if best.map(|(_, bd)| d < bd).unwrap_or(true) {
            best = Some((c.name.as_str(), d));
        }
    }
    match best {
        Some((name, dist)) if dist <= 5000.0 => name.to_string(),
        _ => "校园跑".to_string(),
    }
}

pub fn week_folder(dt: DateTime<Local>) -> String {
    let monday_offset = dt.weekday().num_days_from_monday() as i64;
    let mon = dt - Duration::days(monday_offset);
    let sun = mon + Duration::days(6);
    format!(
        "{}月{}日-{}月{}日",
        mon.month(),
        mon.day(),
        sun.month(),
        sun.day()
    )
}

pub fn archive_fit_file(
    cloud_only: bool,
    campuses: &[Campus],
    buffer: &[u8],
    file_name: &str,
    points: &[LatLng],
    distance_meters: f64,
    start_date_ms: i64,
    save_root: Option<&str>,
    save_mode: Option<&str>,
) -> Option<String> {
    if cloud_only || points.is_empty() {
        return None;
    }
    let root_dir = save_root
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| desktop_dir().join("跑步文件夹"));

    let (sum_lat, sum_lng) = points
        .iter()
        .fold((0.0, 0.0), |(la, lo), p| (la + p.lat, lo + p.lng));
    let avg_lat = sum_lat / points.len() as f64;
    let avg_lng = sum_lng / points.len() as f64;

    let start_dt = Local
        .timestamp_millis_opt(start_date_ms)
        .single()
        .unwrap_or_else(Local::now);
    let campus = match_campus(avg_lat, avg_lng, campuses);
    let dist_folder = classify_distance(distance_meters);
    let week = week_folder(start_dt);

    if save_mode == Some("zip") {
        let _lock = ZIP_ARCHIVE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        std::fs::create_dir_all(&root_dir).ok()?;
        let zip_path = root_dir.join("PaceLab-导出.zip");
        let mut entries = if zip_path.exists() {
            std::fs::read(&zip_path)
                .ok()
                .and_then(|b| unzip_buffer(&b).ok())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut entry_name = format!("{campus}/{dist_folder}/{week}/{file_name}");
        if entries.iter().any(|e| e.name == entry_name) {
            let p = Path::new(file_name);
            let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("run");
            let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("fit");
            let hhmm = format!("{:02}{:02}", start_dt.hour(), start_dt.minute());
            let mut candidate = format!("{campus}/{dist_folder}/{week}/{stem}_{hhmm}.{ext}");
            let mut seq = 2u32;
            while entries.iter().any(|e| e.name == candidate) {
                candidate = format!("{campus}/{dist_folder}/{week}/{stem}_{hhmm}_{seq}.{ext}");
                seq += 1;
            }
            entry_name = candidate;
        }
        entries.push(ZipEntry {
            name: entry_name,
            data: buffer.to_vec(),
        });
        let zipped = zip_store(&entries);
        write_file_atomic(&zip_path, &zipped).ok()?;
        return Some(zip_path.to_string_lossy().into_owned());
    }

    let target_dir = root_dir.join(&campus).join(&dist_folder).join(&week);
    std::fs::create_dir_all(&target_dir).ok()?;
    let mut file_path = target_dir.join(file_name);
    if file_path.exists() {
        let p = Path::new(file_name);
        let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or("run");
        let ext = p.extension().and_then(|s| s.to_str()).unwrap_or("fit");
        let hhmm = format!("{:02}{:02}", start_dt.hour(), start_dt.minute());
        let mut candidate = target_dir.join(format!("{stem}_{hhmm}.{ext}"));
        let mut seq = 2u32;
        while candidate.exists() {
            candidate = target_dir.join(format!("{stem}_{hhmm}_{seq}.{ext}"));
            seq += 1;
        }
        file_path = candidate;
    }
    write_file_atomic(&file_path, buffer).ok()?;
    Some(file_path.to_string_lossy().into_owned())
}
