use serde::{Deserialize, Serialize};

pub const EARTH_RADIUS_M: f64 = 6_371_000.0;
pub const METERS_PER_DEG_LAT: f64 = 111_320.0;
pub const SEMICIRCLE_FACTOR: f64 = 2_147_483_648.0 / 180.0;

const GCJ_PI: f64 = std::f64::consts::PI;
const GCJ_A: f64 = 6_378_245.0;
const GCJ_EE: f64 = 0.006_693_421_622_965_943;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
pub struct LatLng {
    pub lat: f64,
    pub lng: f64,
}

#[inline]
pub fn to_semicircles(deg: f64) -> i32 {
    if !deg.is_finite() {
        return 0;
    }
    if deg >= 180.0 {
        return i32::MIN;
    }
    let scaled = (deg * SEMICIRCLE_FACTOR).round();
    if scaled >= (i32::MAX as f64) {
        i32::MAX - 1
    } else if scaled <= (i32::MIN as f64) {
        i32::MIN
    } else {
        scaled as i32
    }
}

#[inline]
pub fn from_semicircles(semi: i32) -> f64 {
    (semi as f64) * (180.0 / 2_147_483_648.0)
}

#[inline]
pub fn haversine_distance(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    let to_rad = |deg: f64| deg * std::f64::consts::PI / 180.0;
    let d_lat = to_rad(lat2 - lat1);
    let d_lng = to_rad(lng2 - lng1);
    let s1 = (d_lat * 0.5).sin();
    let s2 = (d_lng * 0.5).sin();
    let a = s1 * s1 + to_rad(lat1).cos() * to_rad(lat2).cos() * s2 * s2;
    let a_clamped = a.clamp(0.0, 1.0);
    EARTH_RADIUS_M * 2.0 * a_clamped.sqrt().atan2((1.0 - a_clamped).sqrt())
}

#[inline]
pub fn offset_point_meters(pt: LatLng, d_north_meters: f64, d_east_meters: f64) -> LatLng {
    let meters_per_deg_lng = (pt.lat * std::f64::consts::PI / 180.0).cos().max(0.2) * METERS_PER_DEG_LAT;
    LatLng {
        lat: pt.lat + d_north_meters / METERS_PER_DEG_LAT,
        lng: pt.lng + d_east_meters / meters_per_deg_lng,
    }
}

/// Unified mainland China bounding check for GCJ-02 transform.
#[inline]
pub fn gcj_out_of_china(lat: f64, lng: f64) -> bool {
    !(72.004..=137.8347).contains(&lng) || !(0.8293..=55.8271).contains(&lat)
}

fn gcj_transform_lat(x: f64, y: f64) -> f64 {
    let mut ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * x.abs().sqrt();
    ret += ((20.0 * (6.0 * x * GCJ_PI).sin() + 20.0 * (2.0 * x * GCJ_PI).sin()) * 2.0) / 3.0;
    ret += ((20.0 * (y * GCJ_PI).sin() + 40.0 * ((y / 3.0) * GCJ_PI).sin()) * 2.0) / 3.0;
    ret += ((160.0 * ((y / 12.0) * GCJ_PI).sin() + 320.0 * ((y * GCJ_PI) / 30.0).sin()) * 2.0) / 3.0;
    ret
}

fn gcj_transform_lng(x: f64, y: f64) -> f64 {
    let mut ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * x.abs().sqrt();
    ret += ((20.0 * (6.0 * x * GCJ_PI).sin() + 20.0 * (2.0 * x * GCJ_PI).sin()) * 2.0) / 3.0;
    ret += ((20.0 * (x * GCJ_PI).sin() + 40.0 * ((x / 3.0) * GCJ_PI).sin()) * 2.0) / 3.0;
    ret += ((150.0 * ((x / 12.0) * GCJ_PI).sin() + 300.0 * ((x / 30.0) * GCJ_PI).sin()) * 2.0) / 3.0;
    ret
}

pub fn wgs2gcj(lat: f64, lng: f64) -> LatLng {
    if gcj_out_of_china(lat, lng) {
        return LatLng { lat, lng };
    }
    let mut d_lat = gcj_transform_lat(lng - 105.0, lat - 35.0);
    let mut d_lng = gcj_transform_lng(lng - 105.0, lat - 35.0);
    let rad_lat = (lat / 180.0) * GCJ_PI;
    let mut magic = rad_lat.sin();
    magic = 1.0 - GCJ_EE * magic * magic;
    let sqrt_magic = magic.sqrt();
    d_lat = (d_lat * 180.0) / (((GCJ_A * (1.0 - GCJ_EE)) / (magic * sqrt_magic)) * GCJ_PI);
    d_lng = (d_lng * 180.0) / ((GCJ_A / sqrt_magic) * rad_lat.cos() * GCJ_PI);
    LatLng {
        lat: lat + d_lat,
        lng: lng + d_lng,
    }
}

pub fn gcj2wgs(lat: f64, lng: f64) -> LatLng {
    if gcj_out_of_china(lat, lng) {
        return LatLng { lat, lng };
    }
    let mut w_lat = lat;
    let mut w_lng = lng;
    for _ in 0..4 {
        let g = wgs2gcj(w_lat, w_lng);
        let d_lat = lat - g.lat;
        let d_lng = lng - g.lng;
        w_lat += d_lat;
        w_lng += d_lng;
        if d_lat.abs() < 1e-10 && d_lng.abs() < 1e-10 {
            break;
        }
    }
    LatLng {
        lat: w_lat,
        lng: w_lng,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_gcj_wgs_accuracy() {
        let orig = LatLng {
            lat: 30.592849,
            lng: 114.305539,
        };
        let gcj = wgs2gcj(orig.lat, orig.lng);
        assert!((gcj.lat - orig.lat).abs() > 1e-4 || (gcj.lng - orig.lng).abs() > 1e-4);
        let back = gcj2wgs(gcj.lat, gcj.lng);
        assert!(haversine_distance(orig.lat, orig.lng, back.lat, back.lng) < 0.01);
    }

    #[test]
    fn out_of_china_noop() {
        let nyc = wgs2gcj(40.7128, -74.0060);
        assert_eq!(nyc.lat, 40.7128);
        assert_eq!(nyc.lng, -74.0060);
    }
}
