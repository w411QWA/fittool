use crate::routes::is_loopback_addr;
use crate::AppState;
use axum::body::Body;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine;
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UiBgMeta {
    #[serde(default = "default_opacity")]
    opacity: f64,
    #[serde(default = "default_fit")]
    fit: String,
    #[serde(default)]
    offset_x: f64,
    #[serde(default)]
    offset_y: f64,
    #[serde(default)]
    version: i64,
}

fn default_opacity() -> f64 {
    60.0
}
fn default_fit() -> String {
    "cover".into()
}

impl Default for UiBgMeta {
    fn default() -> Self {
        Self {
            opacity: 60.0,
            fit: "cover".into(),
            offset_x: 0.0,
            offset_y: 0.0,
            version: 0,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveUiBgReq {
    data_url: Option<String>,
    opacity: Option<f64>,
    fit: Option<String>,
    offset_x: Option<f64>,
    offset_y: Option<f64>,
}

async fn ui_bg_info(State(state): State<Arc<AppState>>) -> Response {
    let meta_path = state.config.ui_bg_dir.join("ui-bg.json");
    let img_path = state.config.ui_bg_dir.join("ui-bg.png");
    let meta: UiBgMeta = tokio::fs::read_to_string(&meta_path)
        .await
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();

    Json(json!({
        "ok": true,
        "hasImage": img_path.exists(),
        "opacity": if meta.opacity > 0.0 { meta.opacity } else { 60.0 },
        "fit": if meta.fit == "contain" { "contain" } else { "cover" },
        "offsetX": meta.offset_x,
        "offsetY": meta.offset_y,
        "version": meta.version,
        "dir": state.config.ui_bg_dir.to_string_lossy(),
    }))
    .into_response()
}

async fn ui_bg_image(State(state): State<Arc<AppState>>) -> Response {
    let img_path = state.config.ui_bg_dir.join("ui-bg.png");
    match tokio::fs::read(&img_path).await {
        Ok(bytes) => {
            let ct = if bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] == 0xd8 {
                "image/jpeg"
            } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
                "image/webp"
            } else if bytes.len() >= 6 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
                "image/gif"
            } else {
                "image/png"
            };
            (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, HeaderValue::from_static(ct)),
                    (header::CACHE_CONTROL, HeaderValue::from_static("no-store")),
                ],
                Body::from(bytes),
            )
                .into_response()
        }
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn ui_bg_save(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<SaveUiBgReq>,
) -> Response {
    if !is_loopback_addr(peer) {
        return (StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": "仅允许本机修改界面背景" })))
            .into_response();
    }
    if let Err(e) = tokio::fs::create_dir_all(&state.config.ui_bg_dir).await {
        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": e.to_string() })))
            .into_response();
    }
    let img_path = state.config.ui_bg_dir.join("ui-bg.png");
    let meta_path = state.config.ui_bg_dir.join("ui-bg.json");

    if let Some(du) = req.data_url.as_deref() {
        if du.starts_with("data:image/") {
            if let Some(comma) = du.find(',') {
                if let Ok(raw) = B64_STD.decode(&du[comma + 1..]) {
                    if let Err(e) = tokio::fs::write(&img_path, raw).await {
                        return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": e.to_string() })))
                            .into_response();
                    }
                }
            }
        }
    }

    let meta = UiBgMeta {
        opacity: req.opacity.filter(|v| v.is_finite() && *v > 0.0).unwrap_or(60.0),
        fit: if req.fit.as_deref() == Some("contain") {
            "contain".into()
        } else {
            "cover".into()
        },
        offset_x: req.offset_x.filter(|v| v.is_finite()).unwrap_or(0.0),
        offset_y: req.offset_y.filter(|v| v.is_finite()).unwrap_or(0.0),
        version: Utc::now().timestamp_millis(),
    };
    if let Ok(s) = serde_json::to_string(&meta) {
        let _ = tokio::fs::write(&meta_path, s).await;
    }

    Json(json!({
        "ok": true,
        "dir": state.config.ui_bg_dir.to_string_lossy(),
        "opacity": meta.opacity,
        "fit": meta.fit,
        "offsetX": meta.offset_x,
        "offsetY": meta.offset_y,
        "version": meta.version,
    }))
    .into_response()
}

async fn ui_bg_clear(
    State(state): State<Arc<AppState>>,
    peer: Option<ConnectInfo<SocketAddr>>,
) -> Response {
    if !is_loopback_addr(peer) {
        return (StatusCode::FORBIDDEN, Json(json!({ "ok": false, "error": "仅允许本机操作" })))
            .into_response();
    }
    let _ = tokio::fs::remove_file(state.config.ui_bg_dir.join("ui-bg.png")).await;
    let _ = tokio::fs::remove_file(state.config.ui_bg_dir.join("ui-bg.json")).await;
    Json(json!({ "ok": true })).into_response()
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/ui-bg/info", get(ui_bg_info))
        .route("/api/ui-bg/image", get(ui_bg_image))
        .route("/api/ui-bg/save", post(ui_bg_save))
        .route("/api/ui-bg/clear", post(ui_bg_clear))
}
