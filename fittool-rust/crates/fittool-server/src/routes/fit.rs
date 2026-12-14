use crate::archive::archive_fit_file;
use crate::routes::is_loopback_addr;
use crate::AppState;
use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use chrono::{Datelike, Local, TimeZone};
use fittool_core::fit::{encode_fit_buffer, simulate_run, SimRequest};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use url::form_urlencoded;

fn encode_uri_component(s: &str) -> String {
    form_urlencoded::byte_serialize(s.as_bytes())
        .collect::<String>()
        .replace('+', "%20")
}

async fn api_preview(Json(req): Json<SimRequest>) -> Response {
    match simulate_run(&req) {
        Ok(sim) => Json(json!({
            "totalDistanceMeters": sim.total_distance_meters,
            "totalDurationSec": sim.total_duration_sec,
            "samples": sim.samples,
            "calories": sim.calories,
            "avgHeartRate": sim.avg_heart_rate,
            "avgCadence": sim.avg_cadence,
            "totalAscent": sim.total_ascent,
            "avgPower": sim.avg_power,
            "lapsUsed": sim.laps_used,
            "lapMeters": sim.lap_meters,
            "includeHr": sim.include_hr,
            "includeAscent": sim.include_ascent,
            "includePower": sim.include_power,
            "includeDynamics": sim.include_dynamics,
        }))
        .into_response(),
        Err(err) => {
            let status = StatusCode::from_u16(err.status_code()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            (status, Json(json!({ "error": err.to_string() }))).into_response()
        }
    }
}

async fn api_generate_fit(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<SimRequest>,
) -> Response {
    let variant_index = req
        .variant_index
        .filter(|v| v.is_finite() && *v > 0.0)
        .map(|v| v.floor() as u32)
        .unwrap_or(1);

    let sim = match simulate_run(&req) {
        Ok(s) => s,
        Err(err) => {
            let status = StatusCode::from_u16(err.status_code()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            return (status, Json(json!({ "error": err.to_string() }))).into_response();
        }
    };

    let fit_buffer = encode_fit_buffer(&sim);
    let km_label = ((sim.total_distance_meters / 1000.0).round() as i64).max(1);
    let local_dt = Local
        .timestamp_millis_opt(sim.start_date_ms)
        .single()
        .unwrap_or_else(Local::now);
    let date_prefix = format!("{}月{}号", local_dt.month(), local_dt.day());
    let file_name = if variant_index > 1 {
        format!("{date_prefix} {km_label}km({variant_index}).fit")
    } else {
        format!("{date_prefix} {km_label}km.fit")
    };

    let mut headers = HeaderMap::new();
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/vnd.ant.fit"));
    headers.insert("X-Real-Distance", HeaderValue::from_str(&sim.total_distance_meters.round().to_string()).unwrap());
    headers.insert("X-Used-Laps", HeaderValue::from_str(&sim.laps_used.to_string()).unwrap());
    headers.insert("X-Duration", HeaderValue::from_str(&sim.total_duration_sec.round().to_string()).unwrap());
    headers.insert("X-Avg-Hr", HeaderValue::from_str(&sim.avg_heart_rate.to_string()).unwrap());
    headers.insert("X-Avg-Cadence", HeaderValue::from_str(&sim.avg_cadence.to_string()).unwrap());
    headers.insert("X-Ascent", HeaderValue::from_str(&sim.total_ascent.to_string()).unwrap());
    headers.insert("X-Avg-Power", HeaderValue::from_str(&sim.avg_power.to_string()).unwrap());
    headers.insert("X-Calories", HeaderValue::from_str(&sim.calories.to_string()).unwrap());
    let encoded_name = encode_uri_component(&file_name);
    if let Ok(v) = HeaderValue::from_str(&encoded_name) {
        headers.insert("X-File-Name", v);
    }
    if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{encoded_name}")) {
        headers.insert(header::CONTENT_DISPOSITION, v);
    }

    // Security: only archive to local disk (especially custom saveRoot) for loopback requests
    if is_loopback_addr(peer) {
        let cloud_only = state.config.cloud_only;
        let campuses = state.config.campuses.clone();
        let buf_clone = fit_buffer.clone();
        let fname_clone = file_name.clone();
        let pts_clone = sim.looped_points.clone();
        let total_dist = sim.total_distance_meters;
        let start_ms = sim.start_date_ms;
        let save_root = req.save_root.clone();
        let save_mode = req.save_mode.clone();

        if let Ok(Some(archived)) = tokio::task::spawn_blocking(move || {
            archive_fit_file(
                cloud_only,
                &campuses,
                &buf_clone,
                &fname_clone,
                &pts_clone,
                total_dist,
                start_ms,
                save_root.as_deref(),
                save_mode.as_deref(),
            )
        })
        .await
        {
            if let Ok(v) = HeaderValue::from_str(&encode_uri_component(&archived)) {
                headers.insert("X-File-Path", v);
            }
        }
    }

    (StatusCode::OK, headers, Body::from(fit_buffer)).into_response()
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/preview", post(api_preview))
        .route("/api/generate-fit", post(api_generate_fit))
}
