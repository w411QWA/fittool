use crate::routes::is_loopback_addr;
use crate::AppState;
use axum::body::Body;
use axum::extract::{ConnectInfo, Query, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::header::{HeaderMap, ACCEPT, REFERER, USER_AGENT};
use serde::Deserialize;
use serde_json::{json, Value};
use sha1::{Digest, Sha1};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::sync::Semaphore;
use url::Url;

const CACHE_TTL: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const MAX_TILE_BYTES: usize = 5 * 1024 * 1024; // 5 MB safety limit per tile
const MAX_CACHE_BYTES: u64 = 200 * 1024 * 1024; // 200 MB disk cap

pub struct MapRuntimeState {
    pub tile_sem: Arc<Semaphore>,
}

impl Default for MapRuntimeState {
    fn default() -> Self {
        Self {
            tile_sem: Arc::new(Semaphore::new(6)),
        }
    }
}

fn tile_cache_path(dir: &Path, key: &str) -> PathBuf {
    let hash = hex::encode(Sha1::digest(key.as_bytes()));
    dir.join(&hash[..2]).join(format!("{hash}.bin"))
}

async fn read_tile_cache(dir: &Path, key: &str) -> Option<Vec<u8>> {
    let file = tile_cache_path(dir, key);
    let meta = tokio::fs::metadata(&file).await.ok()?;
    let modified = meta.modified().ok()?;
    if SystemTime::now().duration_since(modified).unwrap_or_default() > CACHE_TTL {
        let _ = tokio::fs::remove_file(&file).await;
        return None;
    }
    tokio::fs::read(&file).await.ok()
}

async fn write_tile_cache(dir: &Path, key: &str, data: &[u8]) {
    let file = tile_cache_path(dir, key);
    if let Some(parent) = file.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = file.with_extension(format!("tmp.{nanos}"));
    if tokio::fs::write(&tmp, data).await.is_ok() {
        if tokio::fs::rename(&tmp, &file).await.is_err() {
            let _ = tokio::fs::remove_file(&file).await;
            if tokio::fs::rename(&tmp, &file).await.is_err() {
                let _ = tokio::fs::remove_file(&tmp).await;
            }
        }
    }
}

/// Background async cache pruning: remove expired tiles and enforce 200 MB cap (oldest first).
pub async fn prune_tile_cache(dir: PathBuf) {
    let mut entries: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let Ok(mut top) = tokio::fs::read_dir(&dir).await else { return };
    let now = SystemTime::now();
    let mut total_bytes = 0u64;

    while let Ok(Some(sub)) = top.next_entry().await {
        let Ok(mut rd) = tokio::fs::read_dir(sub.path()).await else { continue };
        while let Ok(Some(ent)) = rd.next_entry().await {
            let p = ent.path();
            if let Ok(meta) = ent.metadata().await {
                if !meta.is_file() {
                    continue;
                }
                let mtime = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                if now.duration_since(mtime).unwrap_or_default() > CACHE_TTL {
                    let _ = tokio::fs::remove_file(&p).await;
                    continue;
                }
                total_bytes += meta.len();
                entries.push((p, meta.len(), mtime));
            }
        }
    }

    if total_bytes > MAX_CACHE_BYTES {
        entries.sort_by_key(|(_, _, t)| *t);
        for (p, len, _) in entries {
            if total_bytes <= (MAX_CACHE_BYTES * 8) / 10 {
                break;
            }
            if tokio::fs::remove_file(&p).await.is_ok() {
                total_bytes = total_bytes.saturating_sub(len);
            }
        }
    }
}

fn is_valid_image(buf: &[u8]) -> bool {
    if buf.len() < 16 {
        return false;
    }
    let is_png = buf[0] == 0x89 && buf[1] == 0x50;
    let is_jpg = buf[0] == 0xff && buf[1] == 0xd8;
    let is_webp = buf.len() > 11 && buf[8] == 0x57 && buf[9] == 0x45;
    let is_gif = buf[0] == 0x47 && buf[1] == 0x49;
    is_png || is_jpg || is_webp || is_gif
}

fn detect_image_ct(buf: &[u8]) -> &'static str {
    if buf.len() > 3 && buf[0] == 0x89 && buf[1] == 0x50 {
        return "image/png";
    }
    if buf.len() > 2 && buf[0] == 0xff && buf[1] == 0xd8 {
        return "image/jpeg";
    }
    if buf.len() > 11 && buf[8] == 0x57 && buf[9] == 0x45 {
        return "image/webp";
    }
    if buf.len() > 5 && buf[0] == 0x47 && buf[1] == 0x49 {
        return "image/gif";
    }
    "image/jpeg"
}

fn is_private_host(host: &str) -> bool {
    let h = host.trim_matches(|c| c == '[' || c == ']').to_lowercase();
    if h == "localhost" || h == "0.0.0.0" || h == "::1" || h.ends_with(".local") {
        return true;
    }
    if let Ok(ip) = h.parse::<std::net::IpAddr>() {
        return match ip {
            std::net::IpAddr::V4(v4) => {
                v4.is_loopback()
                    || v4.is_private()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.octets()[0] == 100 && (v4.octets()[1] & 0xc0) == 64
            }
            std::net::IpAddr::V6(v6) => {
                v6.is_loopback() || v6.is_unspecified() || (v6.segments()[0] & 0xfe00) == 0xfc00
            }
        };
    }
    false
}

async fn fetch_tile_upstream(
    state: &AppState,
    url: &str,
    headers: HeaderMap,
) -> Result<Vec<u8>, u16> {
    let mut last_status = 502u16;
    for attempt in 0..3u64 {
        let _permit = state.map.tile_sem.acquire().await.map_err(|_| 502u16)?;
        let req = state
            .http
            .get(url)
            .headers(headers.clone())
            .timeout(Duration::from_secs(12));
        match req.send().await {
            Ok(resp) => {
                let st = resp.status().as_u16();
                if resp.status().is_success() {
                    if resp.content_length().unwrap_or(0) > MAX_TILE_BYTES as u64 {
                        return Err(502);
                    }
                    if let Ok(bytes) = resp.bytes().await {
                        if bytes.len() <= MAX_TILE_BYTES && is_valid_image(&bytes) {
                            return Ok(bytes.to_vec());
                        }
                    }
                    return Err(502);
                }
                last_status = st;
                if st != 403 && st != 429 && st < 500 {
                    return Err(st);
                }
            }
            Err(_) => {
                last_status = 502;
            }
        }
        drop(_permit);
        tokio::time::sleep(Duration::from_millis(250 * (attempt + 1))).await;
    }
    Err(last_status)
}

fn tile_response(buf: Vec<u8>, hit: bool) -> Response {
    let ct = detect_image_ct(&buf);
    (
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, HeaderValue::from_static(ct)),
            (header::CACHE_CONTROL, HeaderValue::from_static("public, max-age=604800")),
            (
                header::HeaderName::from_static("x-tile-cache"),
                HeaderValue::from_static(if hit { "hit" } else { "miss" }),
            ),
        ],
        Body::from(buf),
    )
        .into_response()
}

#[derive(Deserialize)]
struct TileProxyQuery {
    x: Option<i64>,
    y: Option<i64>,
    z: Option<i64>,
    layer: Option<String>,
}

async fn api_tile_proxy(State(state): State<Arc<AppState>>, Query(q): Query<TileProxyQuery>) -> Response {
    let (Some(x), Some(y), Some(z)) = (q.x, q.y, q.z) else {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "bad tile coords" }))).into_response();
    };
    if x < 0 || y < 0 || !(0..=22).contains(&z) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "tile coords out of range" }))).into_response();
    }
    let layer = match q.layer.as_deref() {
        Some("cia") => "cia",
        Some("vec") => "vec",
        Some("cva") => "cva",
        _ => "img",
    };
    let key = format!("tdt:{layer}:{z}:{x}:{y}");
    if let Some(cached) = read_tile_cache(&state.config.tile_cache_dir, &key).await {
        return tile_response(cached, true);
    }

    let sub = (x.unsigned_abs() + y.unsigned_abs()) % 7;
    let url = format!(
        "http://t{sub}.tianditu.gov.cn/{layer}_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER={layer}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk={}",
        state.config.tianditu_key
    );
    let mut hdrs = HeaderMap::new();
    hdrs.insert(USER_AGENT, HeaderValue::from_static("FitTool-TileCache/2.0"));
    hdrs.insert(ACCEPT, HeaderValue::from_static("image/avif,image/webp,image/*,*/*;q=0.8"));

    match fetch_tile_upstream(&state, &url, hdrs).await {
        Ok(buf) => {
            write_tile_cache(&state.config.tile_cache_dir, &key, &buf).await;
            tile_response(buf, false)
        }
        Err(st) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": "tile fetch failed", "upstream": st }))).into_response(),
    }
}

#[derive(Deserialize)]
struct TileUrlQuery {
    u: Option<String>,
}

async fn api_tile(State(state): State<Arc<AppState>>, Query(q): Query<TileUrlQuery>) -> Response {
    let raw = q.u.unwrap_or_default();
    let parsed = match Url::parse(&raw) {
        Ok(u) if u.scheme() == "http" || u.scheme() == "https" => u,
        _ => return (StatusCode::BAD_REQUEST, "bad tile url").into_response(),
    };
    let host = parsed.host_str().unwrap_or("");
    if host.is_empty() || is_private_host(host) {
        return (StatusCode::FORBIDDEN, "forbidden host").into_response();
    }

    let key = format!("url:{parsed}");
    if let Some(cached) = read_tile_cache(&state.config.tile_cache_dir, &key).await {
        return tile_response(cached, true);
    }

    let host_low = host.to_lowercase();
    let mut hdrs = HeaderMap::new();
    if host_low.contains("tianditu") {
        hdrs.insert(USER_AGENT, HeaderValue::from_static("FitTool-TileCache/2.0"));
        hdrs.insert(ACCEPT, HeaderValue::from_static("image/avif,image/webp,image/*,*/*;q=0.8"));
    } else {
        hdrs.insert(
            USER_AGENT,
            HeaderValue::from_static("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"),
        );
        hdrs.insert(ACCEPT, HeaderValue::from_static("image/avif,image/webp,image/*,*/*;q=0.8"));
        let referer = if host_low.contains("autonavi") || host_low.contains("amap") {
            "https://www.amap.com/".to_string()
        } else {
            format!("{}://{}/", parsed.scheme(), host)
        };
        if let Ok(v) = HeaderValue::from_str(&referer) {
            hdrs.insert(REFERER, v);
        }
    }

    match fetch_tile_upstream(&state, parsed.as_str(), hdrs).await {
        Ok(buf) => {
            write_tile_cache(&state.config.tile_cache_dir, &key, &buf).await;
            tile_response(buf, false)
        }
        Err(_) => (StatusCode::BAD_GATEWAY, "tile fetch failed").into_response(),
    }
}

const WIN_LOCATE_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskOp = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
$asTaskAct = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction' })[0]
function AwaitOp($WinRtTask, $ResultType, $TimeoutMs = 14000) {
    $asTask = $asTaskOp.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    if (-not $netTask.Wait($TimeoutMs)) { throw "WinRT operation timed out" }
    return $netTask.Result
}
function AwaitAct($WinRtAction, $TimeoutMs = 5000) {
    $netTask = $asTaskAct.Invoke($null, @($WinRtAction))
    $netTask.Wait($TimeoutMs) | Out-Null
}
$wifiAdapters = 0; $wifiScanned = 0
try {
    $null = [Windows.Devices.WiFi.WiFiAdapter, Windows.Devices.WiFi, ContentType=WindowsRuntime]
    $listType = [System.Collections.Generic.IReadOnlyList[Windows.Devices.WiFi.WiFiAdapter]]
    $adapters = AwaitOp ([Windows.Devices.WiFi.WiFiAdapter]::FindAllAdaptersAsync()) $listType 4000
    if ($adapters -and $adapters.Count -gt 0) {
        $wifiAdapters = $adapters.Count
        foreach ($ad in $adapters) { try { AwaitAct ($ad.ScanAsync()) 5000; $wifiScanned++ } catch {} }
    }
} catch {}
Write-Output ("WIFI_ADAPTERS=" + $wifiAdapters)
Write-Output ("WIFI_SCANNED=" + $wifiScanned)
$null = [Windows.Devices.Geolocation.Geolocator, Windows.Devices.Geolocation, ContentType=WindowsRuntime]
$null = [Windows.Devices.Geolocation.Geoposition, Windows.Devices.Geolocation, ContentType=WindowsRuntime]
$null = [Windows.Devices.Geolocation.GeolocationAccessStatus, Windows.Devices.Geolocation, ContentType=WindowsRuntime]
$access = 'Unknown'
try {
    $accessVal = AwaitOp ([Windows.Devices.Geolocation.Geolocator]::RequestAccessAsync()) ([Windows.Devices.Geolocation.GeolocationAccessStatus]) 4000
    $access = $accessVal.ToString()
} catch {}
Write-Output ("ACCESS=" + $access)
$geolocator = New-Object Windows.Devices.Geolocation.Geolocator
$geolocator.DesiredAccuracy = [Windows.Devices.Geolocation.PositionAccuracy]::High
$geolocator.DesiredAccuracyInMeters = [uint32]10
Write-Output ("STATUS_INIT=" + $geolocator.LocationStatus.ToString())
$geoposition = $null
try {
    $geoposition = AwaitOp ($geolocator.GetGeopositionAsync([TimeSpan]::FromSeconds(1), [TimeSpan]::FromSeconds(12))) ([Windows.Devices.Geolocation.Geoposition]) 14000
} catch {
    try {
        $geoposition = AwaitOp ($geolocator.GetGeopositionAsync()) ([Windows.Devices.Geolocation.Geoposition]) 6000
    } catch { Write-Output ("ERR=" + $_.Exception.Message) }
}
Write-Output ("STATUS=" + $geolocator.LocationStatus.ToString())
if ($geoposition -ne $null) {
    $pos = $geoposition.Coordinate.Point.Position
    Write-Output ("LAT=" + $pos.Latitude)
    Write-Output ("LON=" + $pos.Longitude)
    Write-Output ("ACC=" + $geoposition.Coordinate.Accuracy)
    Write-Output ("SRC=" + $geoposition.Coordinate.PositionSource.ToString())
}
"#;

async fn api_locate_windows(peer: Option<ConnectInfo<SocketAddr>>) -> Response {
    if !is_loopback_addr(peer) {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "仅允许本机调用系统定位" }))).into_response();
    }
    #[cfg(not(target_os = "windows"))]
    {
        return (StatusCode::NOT_IMPLEMENTED, Json(json!({ "error": "windows location only available on win32" }))).into_response();
    }
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let script_path = std::env::temp_dir().join(format!(
            "fittool-locate-{}.ps1",
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        ));
        if tokio::fs::write(&script_path, WIN_LOCATE_SCRIPT).await.is_err() {
            return (StatusCode::BAD_GATEWAY, Json(json!({ "error": "无法创建临时定位脚本", "reason": "exec_error" }))).into_response();
        }
        let mut cmd = tokio::process::Command::new("powershell.exe");
        cmd.args([
            "-NoProfile",
            "-NonInteractive",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            &script_path.to_string_lossy(),
        ])
        .kill_on_drop(true)
        .creation_flags(CREATE_NO_WINDOW);

        let output = tokio::time::timeout(Duration::from_secs(25), cmd.output()).await;
        let _ = tokio::fs::remove_file(&script_path).await;

        let stdout = match output {
            Ok(Ok(out)) => String::from_utf8_lossy(&out.stdout).into_owned(),
            _ => {
                return (StatusCode::BAD_GATEWAY, Json(json!({ "error": "windows location timeout or failed", "reason": "exec_error" }))).into_response();
            }
        };

        let pick = |key: &str| -> String {
            let prefix = format!("{key}=");
            stdout
                .lines()
                .find_map(|l| l.trim().strip_prefix(&prefix).map(str::trim))
                .unwrap_or("")
                .to_string()
        };
        let lat = pick("LAT").parse::<f64>().ok();
        let lon = pick("LON").parse::<f64>().ok();
        let acc = pick("ACC").parse::<f64>().ok();
        let position_source = {
            let s = pick("SRC");
            if s.is_empty() { "Unknown".into() } else { s }
        };
        let access = {
            let s = pick("ACCESS");
            if s.is_empty() { "Unknown".into() } else { s }
        };
        let status = {
            let s = pick("STATUS");
            if !s.is_empty() { s } else {
                let s0 = pick("STATUS_INIT");
                if s0.is_empty() { "Unknown".into() } else { s0 }
            }
        };
        let wifi_adapters = pick("WIFI_ADAPTERS").parse::<i64>().unwrap_or(0);
        let wifi_scanned = pick("WIFI_SCANNED").parse::<i64>().unwrap_or(0);
        let err_msg = pick("ERR");

        match (lat, lon) {
            (Some(la), Some(lo)) if la.is_finite() && lo.is_finite() => Json(json!({
                "lat": la,
                "lon": lo,
                "acc": acc,
                "source": "windows",
                "positionSource": position_source,
                "access": access,
                "status": status,
                "wifiAdapters": wifi_adapters,
                "wifiScanned": wifi_scanned,
            }))
            .into_response(),
            _ => {
                let denied = access == "Denied" || status == "Disabled";
                let error = if denied {
                    "Windows 位置服务未开启或权限被拒绝".to_string()
                } else if !err_msg.is_empty() {
                    err_msg
                } else {
                    "Windows 系统定位未获取到结果".to_string()
                };
                let reason = if denied {
                    "permission_denied"
                } else if wifi_adapters == 0 {
                    "no_wifi_adapter"
                } else {
                    "unavailable"
                };
                (
                    StatusCode::BAD_GATEWAY,
                    Json(json!({
                        "error": error,
                        "reason": reason,
                        "access": access,
                        "status": status,
                        "wifiAdapters": wifi_adapters,
                        "wifiScanned": wifi_scanned,
                    })),
                )
                    .into_response()
            }
        }
    }
}

async fn api_open_win_settings(
    peer: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<Value>,
) -> Response {
    if !is_loopback_addr(peer) {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "仅允许本机操作" }))).into_response();
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = body;
        return (StatusCode::NOT_IMPLEMENTED, Json(json!({ "error": "仅支持 Windows 系统" }))).into_response();
    }
    #[cfg(target_os = "windows")]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let uri = match body.get("target").and_then(Value::as_str) {
            Some("location") => "ms-settings:privacy-location",
            Some("wifi") => "ms-settings:network-wifi",
            _ => return (StatusCode::BAD_REQUEST, Json(json!({ "error": "不支持的设置项" }))).into_response(),
        };
        let status = tokio::process::Command::new("cmd.exe")
            .args(["/c", "start", "", uri])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .await;
        match status {
            Ok(s) if s.success() => Json(json!({ "ok": true, "uri": uri })).into_response(),
            _ => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": "无法打开系统设置页面" }))).into_response(),
        }
    }
}

async fn api_locate_ip(State(state): State<Arc<AppState>>) -> Response {
    let providers = [
        ("ip-api", "http://ip-api.com/json/?lang=zh-CN&fields=status,lat,lon,city,regionName"),
        ("ipapi.co", "https://ipapi.co/json/"),
        ("ipinfo", "https://ipinfo.io/json/"),
    ];
    for (name, url) in providers {
        let resp = state
            .http
            .get(url)
            .header(USER_AGENT, "FitTool/2.0 (desktop ip-locate proxy)")
            .timeout(Duration::from_secs(8))
            .send()
            .await;
        let Ok(r) = resp else { continue };
        if !r.status().is_success() {
            continue;
        }
        let Ok(d) = r.json::<Value>().await else { continue };
        let parsed = match name {
            "ip-api" => {
                if d.get("status").and_then(Value::as_str) == Some("success") {
                    if let (Some(lat), Some(lon)) = (d["lat"].as_f64(), d["lon"].as_f64()) {
                        let city = d["city"].as_str().or_else(|| d["regionName"].as_str()).unwrap_or("");
                        Some(json!({ "lat": lat, "lon": lon, "city": city, "source": "ip-api" }))
                    } else { None }
                } else { None }
            }
            "ipapi.co" => {
                if let (Some(lat), Some(lon)) = (d["latitude"].as_f64(), d["longitude"].as_f64()) {
                    let city = d["city"].as_str().unwrap_or("");
                    Some(json!({ "lat": lat, "lon": lon, "city": city, "source": "ipapi.co" }))
                } else { None }
            }
            "ipinfo" => d["loc"].as_str().and_then(|loc| {
                let (la, lo) = loc.split_once(',')?;
                let lat = la.trim().parse::<f64>().ok()?;
                let lon = lo.trim().parse::<f64>().ok()?;
                let city = d["city"].as_str().unwrap_or("");
                Some(json!({ "lat": lat, "lon": lon, "city": city, "source": "ipinfo" }))
            }),
            _ => None,
        };
        if let Some(val) = parsed {
            return Json(val).into_response();
        }
    }
    (StatusCode::BAD_GATEWAY, Json(json!({ "error": "all ip location sources failed" }))).into_response()
}

#[derive(Deserialize)]
struct GeocodeQuery {
    q: Option<String>,
}

async fn api_geocode(State(state): State<Arc<AppState>>, Query(q): Query<GeocodeQuery>) -> Response {
    let query = q.q.unwrap_or_default();
    let query = query.trim();
    if query.is_empty() {
        return Json(json!({ "features": [] })).into_response();
    }
    let encoded: String = url::form_urlencoded::byte_serialize(query.as_bytes()).collect();
    let url = format!("https://photon.komoot.io/api/?q={encoded}&limit=5");
    match state
        .http
        .get(&url)
        .header(USER_AGENT, "FitTool/2.0 (desktop geocode proxy)")
        .timeout(Duration::from_secs(10))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(v) => Json(v).into_response(),
            Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e.to_string() }))).into_response(),
        },
        Ok(resp) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": format!("upstream {}", resp.status().as_u16()) }))).into_response(),
        Err(e) => (StatusCode::BAD_GATEWAY, Json(json!({ "error": e.to_string() }))).into_response(),
    }
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/tile-proxy", get(api_tile_proxy))
        .route("/api/tile", get(api_tile))
        .route("/api/locate-windows", get(api_locate_windows))
        .route("/api/locate-windows/open-settings", post(api_open_win_settings))
        .route("/api/locate-ip", get(api_locate_ip))
        .route("/api/geocode", get(api_geocode))
}
