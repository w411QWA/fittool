use crate::AppState;
use axum::extract::State;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine;
use chrono::Utc;
use fittool_core::codoon::{
    build_api_headers, build_codoon_package, build_login_query, build_refresh_query,
    build_token_request, is_token_invalid_json, CodoonBuildOpts, CODOON_HOST,
};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use url::Url;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct CachedCodoonAuth {
    #[serde(default)]
    refresh_token: String,
    #[serde(default)]
    user_id: String,
    #[serde(default)]
    expire_at: i64,
}

#[derive(Debug, Deserialize)]
struct LoginReq {
    phone: Option<String>,
    password: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UploadFileItem {
    name: Option<String>,
    data: Option<String>,
}

#[derive(Debug, Deserialize)]
struct UploadReq {
    token: Option<String>,
    uid: Option<String>,
    sport: Option<Value>,
    cadence: Option<Value>,
    start: Option<String>,
    files: Option<Vec<UploadFileItem>>,
}

fn to_reqwest_headers(map: &BTreeMap<String, String>) -> HeaderMap {
    let mut out = HeaderMap::new();
    for (k, v) in map {
        if let (Ok(hn), Ok(hv)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            out.insert(hn, hv);
        }
    }
    out
}

async fn request_codoon_token(client: &reqwest::Client, query: &str) -> Result<(String, String, String, i64), String> {
    let (url, hdrs) = build_token_request(query).map_err(|e| e.to_string())?;
    let resp = client
        .get(&url)
        .headers(to_reqwest_headers(&hdrs))
        .send()
        .await
        .map_err(|e| format!("无法连接咕咚服务：{e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().await.unwrap_or_default();
    let val: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    let access_token = val
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if access_token.is_empty() {
        let preview: String = text.chars().take(120).collect();
        return Err(format!("咕咚登录取 token 失败 ({status})：{preview}"));
    }
    let refresh_tok = val
        .get("refresh_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let uid = val
        .get("user_id")
        .and_then(Value::as_str)
        .map(String::from)
        .or_else(|| val.get("user_id").and_then(Value::as_i64).map(|n| n.to_string()))
        .unwrap_or_default();
    let raw_exp = val
        .get("expire_in")
        .or_else(|| val.get("expires_in"))
        .and_then(Value::as_i64)
        .unwrap_or(0);
    let expires_in = if raw_exp > 1_000_000_000 {
        (raw_exp - Utc::now().timestamp()).max(0)
    } else if raw_exp > 0 {
        raw_exp
    } else {
        7200
    };
    Ok((access_token, refresh_tok, uid, expires_in))
}

async fn read_cached_auth(path: &Path) -> CachedCodoonAuth {
    tokio::fs::read_to_string(path)
        .await
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

async fn write_cached_auth(path: &Path, auth: &CachedCodoonAuth) {
    if let Some(parent) = path.parent() {
        let _ = tokio::fs::create_dir_all(parent).await;
    }
    if let Ok(s) = serde_json::to_string_pretty(auth) {
        let _ = tokio::fs::write(path, s).await;
    }
}

enum UploadZipError {
    TokenExpired(String),
    Other(String),
}

async fn upload_zip_once(
    client: &reqwest::Client,
    zip_buf: &[u8],
    token: &str,
) -> Result<(String, Value), UploadZipError> {
    let apply_body = serde_json::to_string(&json!({
        "bucket": "tmp-sport-data",
        "file_ext": "",
        "content_type": "application/json",
        "business": "sport"
    }))
    .unwrap();
    let apply_hdrs = build_api_headers(
        "/v2/cds/apply_upload_oss_signature",
        &apply_body,
        Some("application/json; charset=utf-8"),
        token,
    )
    .map_err(|e| UploadZipError::Other(e.to_string()))?;

    let apply_resp = client
        .post(format!("{CODOON_HOST}/v2/cds/apply_upload_oss_signature"))
        .headers(to_reqwest_headers(&apply_hdrs))
        .body(apply_body)
        .send()
        .await
        .map_err(|e| UploadZipError::Other(format!("申请 OSS 签名网络失败：{e}")))?;
    let apply_status = apply_resp.status().as_u16();
    let apply_text = apply_resp.text().await.unwrap_or_default();
    let apply_json: Value = serde_json::from_str(&apply_text)
        .map_err(|_| UploadZipError::Other(format!("apply 返回非 JSON：{}", &apply_text.chars().take(120).collect::<String>())))?;

    // FIXED: detect expired/invalid token at step 1 (apply_upload_oss_signature), not only step 3!
    if apply_status == 401 || is_token_invalid_json(&apply_json) {
        return Err(UploadZipError::TokenExpired(
            format!("apply token 失效：{}", apply_json.to_string().chars().take(120).collect::<String>()),
        ));
    }
    let oss = apply_json
        .get("data")
        .filter(|v| v.is_object())
        .ok_or_else(|| {
            UploadZipError::Other(format!(
                "apply 失败：{}",
                apply_json.to_string().chars().take(160).collect::<String>()
            ))
        })?;

    let upload_url = oss["upload_url"]
        .as_str()
        .ok_or_else(|| UploadZipError::Other("OSS upload_url 缺失".into()))?;
    let oss_key = Url::parse(upload_url)
        .map_err(|_| UploadZipError::Other("OSS upload_url 无效".into()))?
        .path()
        .trim_start_matches('/')
        .to_string();

    let mut put_hdrs = HeaderMap::new();
    for (k, field) in [
        ("Content-Type", "content_type"),
        ("x-oss-date", "date"),
        ("Date", "date"),
        ("Authorization", "signature"),
    ] {
        if let Some(val) = oss[field].as_str() {
            if let (Ok(hn), Ok(hv)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(val)) {
                put_hdrs.insert(hn, hv);
            }
        }
    }

    let put_resp = client
        .put(upload_url)
        .headers(put_hdrs)
        .body(zip_buf.to_vec())
        .send()
        .await
        .map_err(|e| UploadZipError::Other(format!("OSS PUT 网络失败：{e}")))?;
    if !put_resp.status().is_success() {
        let st = put_resp.status().as_u16();
        let body = put_resp.text().await.unwrap_or_default();
        return Err(UploadZipError::Other(format!(
            "OSS PUT 失败：{st} {}",
            body.chars().take(80).collect::<String>()
        )));
    }

    let encoded_key: String = url::form_urlencoded::byte_serialize(oss_key.as_bytes()).collect();
    let post_body = format!("oss_key={encoded_key}");
    let post_hdrs = build_api_headers(
        "/api/post_sport_oss",
        &post_body,
        Some("application/x-www-form-urlencoded"),
        token,
    )
    .map_err(|e| UploadZipError::Other(e.to_string()))?;

    let post_resp = client
        .post(format!("{CODOON_HOST}/api/post_sport_oss"))
        .headers(to_reqwest_headers(&post_hdrs))
        .body(post_body)
        .send()
        .await
        .map_err(|e| UploadZipError::Other(format!("post_sport_oss 网络失败：{e}")))?;
    let post_status = post_resp.status().as_u16();
    let post_text = post_resp.text().await.unwrap_or_default();
    let post_json: Value = serde_json::from_str(&post_text).map_err(|_| {
        UploadZipError::Other(format!(
            "post_sport_oss 返回非 JSON：{}",
            post_text.chars().take(120).collect::<String>()
        ))
    })?;
    if post_status == 401 || is_token_invalid_json(&post_json) {
        return Err(UploadZipError::TokenExpired("post_sport_oss token 失效".into()));
    }
    Ok((oss_key, post_json))
}

async fn api_codoon_login(State(state): State<Arc<AppState>>, Json(req): Json<LoginReq>) -> Response {
    let phone = req.phone.unwrap_or_default();
    let password = req.password.unwrap_or_default();
    let query = match build_login_query(&phone, &password) {
        Ok(q) => q,
        Err(e) => return Json(json!({ "ok": false, "msg": e.to_string() })).into_response(),
    };
    match request_codoon_token(&state.http, &query).await {
        Ok((token, refresh_tok, uid, expires_in)) => {
            // Security fix: store only refresh_token & user_id (never plaintext password!)
            write_cached_auth(
                &state.config.codoon_auth_file,
                &CachedCodoonAuth {
                    refresh_token: refresh_tok,
                    user_id: uid.clone(),
                    expire_at: Utc::now().timestamp_millis() + expires_in * 1000,
                },
            )
            .await;
            Json(json!({
                "ok": true,
                "token": token,
                "uid": uid,
                "expiresIn": expires_in,
            }))
            .into_response()
        }
        Err(msg) => Json(json!({ "ok": false, "msg": msg })).into_response(),
    }
}

async fn api_codoon_upload(State(state): State<Arc<AppState>>, Json(req): Json<UploadReq>) -> Response {
    let mut token = req.token.unwrap_or_default().trim().to_string();
    let mut uid = req.uid.unwrap_or_default().trim().to_string();
    let files = req.files.unwrap_or_default();

    if token.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少咕咚 Token，请先在「账号登录」页登录" })).into_response();
    }
    if uid.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少 uid，请在「账号登录」页重新登录一次" })).into_response();
    }
    if files.is_empty() {
        return Json(json!({ "ok": false, "msg": "请先选择要上传的文件" })).into_response();
    }
    if files.len() > 30 {
        return Json(json!({ "ok": false, "msg": "一次最多 30 个文件" })).into_response();
    }

    let sport = req
        .sport
        .as_ref()
        .and_then(|v| v.as_u64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
        .unwrap_or(1) as u32;
    let cadence = match req.cadence.as_ref() {
        None => 176,
        Some(Value::Null) => 176,
        Some(Value::String(s)) if s.trim().is_empty() => 176,
        Some(v) => v
            .as_u64()
            .or_else(|| v.as_str().and_then(|s| s.parse().ok()))
            .unwrap_or(0) as u32,
    };

    let mut results = Vec::with_capacity(files.len());
    let mut success = 0usize;
    let mut refreshed_token: Option<String> = None;

    for file in files {
        let name = file.name.unwrap_or_default();
        let data_raw = file.data.unwrap_or_default();
        let res_item = async {
            if name.is_empty() || data_raw.is_empty() {
                return Err("文件内容为空".to_string());
            }
            if name.to_lowercase().ends_with(".zip") {
                return Err("不支持 ZIP，请直接上传 .fit / .gpx / .tcx / .json".to_string());
            }
            let b64 = match data_raw.find(',') {
                Some(idx) if data_raw.starts_with("data:") => &data_raw[idx + 1..],
                _ => data_raw.as_str(),
            };
            let buf = B64_STD
                .decode(b64.trim())
                .map_err(|_| "文件 Base64 解码失败".to_string())?;
            if buf.len() < 20 {
                return Err("文件内容为空".to_string());
            }

            let opts = CodoonBuildOpts {
                uid: uid.clone(),
                sport,
                cadence,
                start: req.start.clone(),
            };
            let built = build_codoon_package(&name, &buf, &opts).map_err(|e| e.to_string())?;

            let upload_res = match upload_zip_once(&state.http, &built.zip, &token).await {
                Ok(ok) => Ok(ok),
                Err(UploadZipError::TokenExpired(_)) => {
                    // Only auto-refresh when the cached refresh_token belongs to the SAME uid!
                    let cached = read_cached_auth(&state.config.codoon_auth_file).await;
                    if !cached.refresh_token.is_empty()
                        && !cached.user_id.is_empty()
                        && cached.user_id == uid
                    {
                        let q = build_refresh_query(&cached.refresh_token);
                        if let Ok((new_tok, new_ref, new_uid, exp)) =
                            request_codoon_token(&state.http, &q).await
                        {
                            token = new_tok.clone();
                            refreshed_token = Some(new_tok);
                            if !new_uid.is_empty() {
                                uid = new_uid;
                            }
                            write_cached_auth(
                                &state.config.codoon_auth_file,
                                &CachedCodoonAuth {
                                    refresh_token: if new_ref.is_empty() {
                                        cached.refresh_token
                                    } else {
                                        new_ref
                                    },
                                    user_id: uid.clone(),
                                    expire_at: Utc::now().timestamp_millis() + exp * 1000,
                                },
                            )
                            .await;
                            upload_zip_once(&state.http, &built.zip, &token)
                                .await
                                .map_err(|e| match e {
                                    UploadZipError::TokenExpired(m) | UploadZipError::Other(m) => m,
                                })
                        } else {
                            Err("咕咚 Token 已失效且自动续期失败，请重新登录".to_string())
                        }
                    } else {
                        Err("咕咚 Token 已失效，请重新登录".to_string())
                    }
                }
                Err(UploadZipError::Other(m)) => Err(m),
            }?;

            let post_json = upload_res.1;
            let ok = post_json.get("code").and_then(Value::as_i64) == Some(0)
                || post_json.get("status").and_then(Value::as_str) == Some("OK");
            if !ok {
                let reason = post_json
                    .get("description")
                    .or_else(|| post_json.get("msg"))
                    .or_else(|| post_json.get("status"))
                    .and_then(Value::as_str)
                    .unwrap_or("未知错误");
                return Err(format!("咕咚入库失败：{}", reason.chars().take(120).collect::<String>()));
            }
            let route_id = post_json
                .get("data")
                .and_then(|d| d.get("route_id"))
                .and_then(|v| v.as_str().map(String::from).or_else(|| v.as_i64().map(|n| n.to_string())))
                .unwrap_or_default();
            Ok((route_id, built.summary))
        }
        .await;

        match res_item {
            Ok((route_id, sum)) => {
                success += 1;
                results.push(json!({
                    "name": name,
                    "ok": true,
                    "routeId": route_id,
                    "distance": sum.distance,
                    "duration": sum.duration,
                    "pace": sum.pace,
                    "points": sum.points,
                    "startText": sum.start_text,
                }));
            }
            Err(msg) => {
                results.push(json!({
                    "name": name,
                    "ok": false,
                    "msg": msg,
                }));
            }
        }
    }

    let failed = results.len() - success;
    let mut resp = json!({
        "ok": true,
        "success": success,
        "failed": failed,
        "results": results,
    });
    if let Some(new_tok) = refreshed_token {
        resp["refreshedToken"] = json!(new_tok);
        resp["refreshedUid"] = json!(uid);
    }
    Json(resp).into_response()
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/codoon/login", post(api_codoon_login))
        .route("/api/codoon/upload", post(api_codoon_upload))
}
