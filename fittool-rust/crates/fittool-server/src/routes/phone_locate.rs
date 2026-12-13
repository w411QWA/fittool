use crate::{serve_embedded_path, AppState};
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::Utc;
use fittool_core::geo::gcj2wgs;
use fittool_core::rng::fill_secure_random;
use hyper_util::rt::TokioIo;
use hyper_util::service::TowerToHyperService;
use qrcode::render::svg;
use qrcode::QrCode;
use rcgen::{CertificateParams, DnType, ExtendedKeyUsagePurpose, KeyPair, KeyUsagePurpose, SanType};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex, RwLock};
use tokio::net::TcpListener;
use tokio::sync::Mutex as AsyncMutex;
use tokio_rustls::TlsAcceptor;

const SESSION_TTL_MS: i64 = 2 * 60 * 60 * 1000;

#[derive(Debug, Clone, Serialize)]
pub struct LanIpInfo {
    pub ip: String,
    pub name: String,
    pub score: i32,
    pub label: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PhoneSession {
    pub sid: String,
    pub created_at: i64,
    pub connected: bool,
    pub ready: bool,
    pub seq: u64,
    pub lat: Option<f64>,
    pub lon: Option<f64>,
    pub acc: Option<f64>,
    pub source: Option<String>,
    pub updated_at: Option<i64>,
}

pub struct PhoneLocateState {
    pub sessions: Mutex<HashMap<String, PhoneSession>>,
    https_lock: AsyncMutex<()>,
    https_port: RwLock<Option<u16>>,
    cert_ips: RwLock<HashSet<String>>,
    tls_config: RwLock<Option<Arc<rustls::ServerConfig>>>,
    router_holder: RwLock<Option<Router>>,
}

impl Default for PhoneLocateState {
    fn default() -> Self {
        Self {
            sessions: Mutex::new(HashMap::new()),
            https_lock: AsyncMutex::new(()),
            https_port: RwLock::new(None),
            cert_ips: RwLock::new(HashSet::new()),
            tls_config: RwLock::new(None),
            router_holder: RwLock::new(None),
        }
    }
}

impl PhoneLocateState {
    pub fn set_router(&self, router: Router) {
        if let Ok(mut guard) = self.router_holder.write() {
            *guard = Some(router);
        }
    }
}

fn score_interface(name: &str, ip: &str) -> i32 {
    if ip.starts_with("169.254.") {
        return -100;
    }
    let low = name.to_lowercase();
    let is_virtual = [
        "vethernet", "wsl", "hyper-v", "vmware", "vbox", "virtualbox", "virtual",
        "tap", "tun", "tailscale", "zerotier", "clash", "mihomo", "sing-box",
        "docker", "loopback", "npcap",
    ]
    .iter()
    .any(|k| low.contains(k))
        || ip.starts_with("198.18.");

    let mut score = if is_virtual {
        -60
    } else if low.contains("wlan") || low.contains("wi-fi") || low.contains("wifi") || low.contains("wireless") || name.contains("无线") {
        45
    } else if low.contains("ethernet") || name.contains("以太网") || low.starts_with("eth") || low.starts_with("en") {
        35
    } else {
        10
    };

    if ip.starts_with("192.168.") {
        score += 25;
    } else if ip.starts_with("172.") {
        if let Some(oct2) = ip.split('.').nth(1).and_then(|s| s.parse::<u8>().ok()) {
            if (16..=31).contains(&oct2) {
                score += 18;
            }
        }
    } else if ip.starts_with("10.") {
        score += 15;
    }
    score
}

pub fn list_lan_ips() -> Vec<LanIpInfo> {
    let mut candidates = Vec::new();
    if let Ok(ifaces) = local_ip_address::list_afinet_netifas() {
        for (name, ip) in ifaces {
            if let IpAddr::V4(v4) = ip {
                if v4.is_loopback() || v4.is_link_local() || v4.is_unspecified() {
                    continue;
                }
                let ip_str = v4.to_string();
                let score = score_interface(&name, &ip_str);
                candidates.push(LanIpInfo {
                    label: format!("{ip_str} ({name})"),
                    ip: ip_str,
                    name,
                    score,
                });
            }
        }
    }
    candidates.sort_by(|a, b| b.score.cmp(&a.score));
    if candidates.is_empty() {
        candidates.push(LanIpInfo {
            ip: "127.0.0.1".into(),
            name: "本机".into(),
            score: 0,
            label: "127.0.0.1 (未检测到局域网网卡)".into(),
        });
    }
    candidates
}

fn render_qr_svg(text: &str) -> Result<String, String> {
    let code = QrCode::new(text.as_bytes()).map_err(|e| format!("生成二维码失败: {e}"))?;
    Ok(code
        .render::<svg::Color>()
        .min_dimensions(220, 220)
        .dark_color(svg::Color("#0f172a"))
        .light_color(svg::Color("#ffffff"))
        .build())
}

fn build_tls_server_config(ip_list: &[String]) -> Result<Arc<rustls::ServerConfig>, String> {
    let mut params = CertificateParams::default();
    params.distinguished_name.push(DnType::CommonName, "FitTool Local HTTPS");
    params.key_usages = vec![
        KeyUsagePurpose::DigitalSignature,
        KeyUsagePurpose::KeyEncipherment,
    ];
    params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    params.subject_alt_names = vec![
        SanType::DnsName("localhost".try_into().map_err(|e| format!("{e}"))?),
        SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST)),
    ];
    let mut seen = HashSet::new();
    seen.insert("127.0.0.1".to_string());
    for ip_s in ip_list {
        if seen.insert(ip_s.clone()) {
            if let Ok(ip) = ip_s.parse::<IpAddr>() {
                params.subject_alt_names.push(SanType::IpAddress(ip));
            }
        }
    }

    let key_pair = KeyPair::generate().map_err(|e| format!("生成证书密钥失败: {e}"))?;
    let cert = params
        .self_signed(&key_pair)
        .map_err(|e| format!("签发自签名证书失败: {e}"))?;

    let cert_der = CertificateDer::from(cert.der().to_vec());
    let key_der = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(key_pair.serialize_der()));

    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS 协议配置失败: {e}"))?
        .with_no_client_auth()
        .with_single_cert(vec![cert_der], key_der)
        .map_err(|e| format!("TLS 证书加载失败: {e}"))?;

    Ok(Arc::new(cfg))
}

async fn ensure_https_server(state: Arc<AppState>) -> Result<(u16, Vec<LanIpInfo>), String> {
    let _guard = state.phone.https_lock.lock().await;
    let ips = list_lan_ips();
    let ip_strings: Vec<String> = ips.iter().map(|x| x.ip.clone()).collect();

    if let Some(port) = *state.phone.https_port.read().unwrap() {
        let missing_ip = {
            let set = state.phone.cert_ips.read().unwrap();
            ip_strings.iter().any(|ip| !set.contains(ip))
        };
        if missing_ip {
            let new_cfg = build_tls_server_config(&ip_strings)?;
            *state.phone.tls_config.write().unwrap() = Some(new_cfg);
            let mut set = state.phone.cert_ips.write().unwrap();
            set.clear();
            set.insert("127.0.0.1".into());
            for ip in &ip_strings {
                set.insert(ip.clone());
            }
        }
        return Ok((port, ips));
    }

    let tls_cfg = build_tls_server_config(&ip_strings)?;
    *state.phone.tls_config.write().unwrap() = Some(tls_cfg);
    {
        let mut set = state.phone.cert_ips.write().unwrap();
        set.insert("127.0.0.1".into());
        for ip in &ip_strings {
            set.insert(ip.clone());
        }
    }

    let mut bound_listener = None;
    for port in 3443..=3460u16 {
        if let Ok(l) = TcpListener::bind(("0.0.0.0", port)).await {
            bound_listener = Some(l);
            break;
        }
    }
    let listener = match bound_listener {
        Some(l) => l,
        None => TcpListener::bind(("0.0.0.0", 0))
            .await
            .map_err(|e| format!("绑定 HTTPS 端口失败: {e}"))?,
    };
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    *state.phone.https_port.write().unwrap() = Some(port);

    let state_bg = state.clone();
    tokio::spawn(async move {
        loop {
            let Ok((tcp, _peer)) = listener.accept().await else { continue };
            let cfg_opt = state_bg.phone.tls_config.read().unwrap().clone();
            let router_opt = state_bg.phone.router_holder.read().unwrap().clone();
            let (Some(cfg), Some(router)) = (cfg_opt, router_opt) else { continue };
            let acceptor = TlsAcceptor::from(cfg);
            tokio::spawn(async move {
                if let Ok(tls_stream) = acceptor.accept(tcp).await {
                    let io = TokioIo::new(tls_stream);
                    let service = TowerToHyperService::new(router);
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(io, service)
                        .await;
                }
            });
        }
    });

    Ok((port, ips))
}

fn prune_sessions(map: &mut HashMap<String, PhoneSession>) {
    let cutoff = Utc::now().timestamp_millis() - SESSION_TTL_MS;
    map.retain(|_, s| s.created_at >= cutoff);
}

async fn page_phone_locate() -> Response {
    serve_embedded_path("phone-locate.html")
}

async fn https_info(State(state): State<Arc<AppState>>) -> Response {
    match ensure_https_server(state).await {
        Ok((port, ips)) => Json(json!({ "httpsPort": port, "ips": ips })).into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    }
}

async fn ios_pwa_qr(State(state): State<Arc<AppState>>) -> Response {
    match ensure_https_server(state).await {
        Ok((port, ips)) => {
            let primary = &ips[0].ip;
            let url = format!("https://{primary}:{port}/draw");
            match render_qr_svg(&url) {
                Ok(qr_svg) => Json(json!({ "ips": ips, "httpsPort": port, "url": url, "qrSvg": qr_svg })).into_response(),
                Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
            }
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": format!("启动 iOS PWA 扫码服务失败: {e}") }))).into_response(),
    }
}

async fn create_session(State(state): State<Arc<AppState>>) -> Response {
    let (port, ips) = match ensure_https_server(state.clone()).await {
        Ok(v) => v,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": format!("启动 HTTPS 定位服务失败: {e}") }))).into_response(),
    };
    let mut raw = [0u8; 4];
    fill_secure_random(&mut raw);
    let sid = hex::encode(raw);

    if let Ok(mut map) = state.phone.sessions.lock() {
        prune_sessions(&mut map);
        map.insert(
            sid.clone(),
            PhoneSession {
                sid: sid.clone(),
                created_at: Utc::now().timestamp_millis(),
                connected: false,
                ready: false,
                seq: 0,
                lat: None,
                lon: None,
                acc: None,
                source: None,
                updated_at: None,
            },
        );
    }
    let primary = &ips[0].ip;
    let url = format!("https://{primary}:{port}/p?s={sid}");
    let qr_svg = match render_qr_svg(&url) {
        Ok(s) => s,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e }))).into_response(),
    };

    Json(json!({
        "sid": sid,
        "ips": ips,
        "httpsPort": port,
        "httpPort": state.config.http_port,
        "url": url,
        "qrSvg": qr_svg,
    }))
    .into_response()
}

#[derive(Deserialize)]
struct QrQuery {
    u: Option<String>,
}

async fn render_qr(Query(q): Query<QrQuery>) -> Response {
    let u = q.u.unwrap_or_default();
    let u = u.trim();
    if u.is_empty() || u.len() > 200 {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "二维码链接无效或过长" }))).into_response();
    }
    match render_qr_svg(u) {
        Ok(qr_svg) => Json(json!({ "qrSvg": qr_svg })).into_response(),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e }))).into_response(),
    }
}

async fn ping_session(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let sid = body.get("sid").and_then(Value::as_str).unwrap_or("").trim();
    let Ok(mut map) = state.phone.sessions.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let Some(sess) = map.get_mut(sid) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "会话不存在或已过期" }))).into_response();
    };
    sess.connected = true;
    sess.updated_at = Some(Utc::now().timestamp_millis());
    Json(json!({ "ok": true })).into_response()
}

async fn report_location(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let sid = body.get("sid").and_then(Value::as_str).unwrap_or("").trim();
    let raw_lat = body.get("lat").and_then(Value::as_f64);
    let raw_lon = body.get("lon").and_then(Value::as_f64);
    let (Some(la), Some(lo)) = (raw_lat, raw_lon) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "经纬度无效" }))).into_response();
    };
    if !la.is_finite() || !lo.is_finite() || !(-90.0..=90.0).contains(&la) || !(-180.0..=180.0).contains(&lo) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "经纬度无效" }))).into_response();
    }

    let coord_type = body.get("coordType").and_then(Value::as_str).unwrap_or("wgs84");
    let (w_lat, w_lon) = if coord_type == "gcj02" {
        let w = gcj2wgs(la, lo);
        (w.lat, w.lng)
    } else {
        (la, lo)
    };
    let acc = body.get("acc").and_then(Value::as_f64).filter(|v| v.is_finite() && *v > 0.0);
    let source = if body.get("source").and_then(Value::as_str) == Some("manual") {
        "manual".to_string()
    } else {
        "gps".to_string()
    };

    let Ok(mut map) = state.phone.sessions.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let Some(sess) = map.get_mut(sid) else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "定位会话已过期，请在电脑端重新打开扫码窗口" })),
        )
            .into_response();
    };
    sess.connected = true;
    sess.ready = true;
    sess.seq += 1;
    sess.lat = Some(w_lat);
    sess.lon = Some(w_lon);
    sess.acc = acc;
    sess.source = Some(source);
    sess.updated_at = Some(Utc::now().timestamp_millis());
    Json(json!({ "ok": true, "seq": sess.seq })).into_response()
}

async fn get_session(State(state): State<Arc<AppState>>, AxumPath(sid): AxumPath<String>) -> Response {
    let Ok(map) = state.phone.sessions.lock() else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match map.get(sid.trim()) {
        Some(s) => Json(s.clone()).into_response(),
        None => (StatusCode::NOT_FOUND, Json(json!({ "error": "会话不存在" }))).into_response(),
    }
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/p", get(page_phone_locate))
        .route("/api/phone-locate/https-info", get(https_info))
        .route("/api/ios-pwa/qr", get(ios_pwa_qr))
        .route("/api/phone-locate/session", post(create_session))
        .route("/api/phone-locate/qr", get(render_qr))
        .route("/api/phone-locate/ping", post(ping_session))
        .route("/api/phone-locate/report", post(report_location))
        .route("/api/phone-locate/session/:sid", get(get_session))
}
