pub mod archive;
pub mod config;
pub mod routes;

use axum::body::Body;
use axum::extract::DefaultBodyLimit;
use axum::http::{header, HeaderValue, Method, Request, StatusCode, Uri};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use config::ServerConfig;
use fittool_core::APP_VERSION;
use routes::keep::KeepRuntimeState;
use routes::map::{prune_tile_cache, MapRuntimeState};
use routes::phone_locate::{list_lan_ips, PhoneLocateState};
use rust_embed::Embed;
use serde_json::json;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::net::TcpListener;

#[derive(Embed)]
#[folder = "../../../fittool-rewrite/public"]
struct PublicAssets;

pub struct AppState {
    pub config: ServerConfig,
    pub http: reqwest::Client,
    pub keep: KeepRuntimeState,
    pub map: MapRuntimeState,
    pub phone: PhoneLocateState,
}

pub fn serve_embedded_path(rel_path: &str) -> Response {
    let clean = rel_path.trim_start_matches('/');
    let path = if clean.is_empty() { "index.html" } else { clean };
    match PublicAssets::get(path) {
        Some(file) => {
            let mime = mime_guess::from_path(path).first_or_octet_stream();
            (
                StatusCode::OK,
                [(
                    header::CONTENT_TYPE,
                    HeaderValue::from_str(mime.as_ref())
                        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream")),
                )],
                Body::from(file.data.into_owned()),
            )
                .into_response()
        }
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn static_fallback(uri: Uri) -> Response {
    serve_embedded_path(uri.path())
}

async fn cors_middleware(req: Request<Body>, next: Next) -> Response {
    if req.method() == Method::OPTIONS {
        return (
            StatusCode::NO_CONTENT,
            [
                (header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*")),
                (
                    header::ACCESS_CONTROL_ALLOW_METHODS,
                    HeaderValue::from_static("GET,POST,PUT,DELETE,OPTIONS"),
                ),
                (
                    header::ACCESS_CONTROL_ALLOW_HEADERS,
                    HeaderValue::from_static("Content-Type, Authorization"),
                ),
            ],
        )
            .into_response();
    }
    let mut resp = next.run(req).await;
    let hdrs = resp.headers_mut();
    hdrs.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    hdrs.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET,POST,PUT,DELETE,OPTIONS"),
    );
    hdrs.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Authorization"),
    );
    resp
}

pub fn build_app(config: ServerConfig) -> (Router, Arc<AppState>) {
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("build reqwest client");

    let state = Arc::new(AppState {
        config,
        http,
        keep: KeepRuntimeState::default(),
        map: MapRuntimeState::default(),
        phone: PhoneLocateState::default(),
    });

    let router = Router::new()
        .route("/", get(|| async { serve_embedded_path("index.html") }))
        .route("/draw", get(|| async { serve_embedded_path("draw.html") }))
        .route("/api/app-version", get(|| async { Json(json!({ "version": APP_VERSION, "engine": "rust" })) }))
        .merge(routes::fit::router())
        .merge(routes::keep::router())
        .merge(routes::codoon::router())
        .merge(routes::map::router())
        .merge(routes::phone_locate::router())
        .merge(routes::ui_bg::router())
        .fallback(static_fallback)
        .layer(DefaultBodyLimit::max(50 * 1024 * 1024))
        .layer(middleware::from_fn(cors_middleware))
        .with_state(state.clone());

    state.phone.set_router(router.clone());
    (router, state)
}

pub async fn find_available_port(preferred: u16) -> u16 {
    if TcpListener::bind(("0.0.0.0", preferred)).await.is_ok() {
        return preferred;
    }
    for p in 3100..3200 {
        if TcpListener::bind(("0.0.0.0", p)).await.is_ok() {
            return p;
        }
    }
    0
}

pub async fn start_server(host: &str, preferred_port: u16) -> std::io::Result<(u16, tokio::task::JoinHandle<()>)> {
    let port = find_available_port(preferred_port).await;
    let listener = TcpListener::bind((host, port)).await?;
    let actual_port = listener.local_addr()?.port();

    let cfg = ServerConfig::load(actual_port);
    let cache_dir = cfg.tile_cache_dir.clone();
    let (router, _state) = build_app(cfg);

    // Background tile cache prune on startup (non-blocking)
    tokio::spawn(async move {
        prune_tile_cache(cache_dir).await;
    });

    let lan_ip = list_lan_ips()
        .first()
        .map(|i| i.ip.clone())
        .unwrap_or_else(|| "127.0.0.1".into());
    if lan_ip != "127.0.0.1" {
        println!("[FitTool-Rust] 服务已启动: http://127.0.0.1:{actual_port} | 局域网: http://{lan_ip}:{actual_port} (v{APP_VERSION})");
    } else {
        println!("[FitTool-Rust] 服务已启动: http://127.0.0.1:{actual_port} (v{APP_VERSION})");
    }

    let handle = tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    Ok((actual_port, handle))
}
