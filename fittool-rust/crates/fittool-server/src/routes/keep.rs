use crate::config::desktop_dir;
use crate::AppState;
use axum::extract::{Query, State};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine;
use chrono::{Local, TimeZone, Utc};
use fittool_core::keep::{
    build_payload, cbc_decrypt, device_id_for, fit_to_activity, legacy_request_signature,
    login_body, normalize_phone, strip_bearer, token_claims, Enigma, KEEP_BASE_URL,
    KEEP_ENCRYPT_VERSION,
};
use fittool_core::zip_util::unzip_buffer;
use reqwest::header::{HeaderMap, HeaderValue};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, Clone)]
pub struct UploadJobProgress {
    pub total: usize,
    pub done: usize,
    pub name: String,
    pub phase: String,
    pub updated_at: Instant,
}

#[derive(Default)]
pub struct KeepRuntimeState {
    pub upload_jobs: Mutex<HashMap<String, UploadJobProgress>>,
    pub sms_sent_at: Mutex<HashMap<String, Instant>>,
    pub sms_cooldown_until: Mutex<Option<Instant>>,
}

impl KeepRuntimeState {
    fn update_job(&self, job_id: &str, total: usize, done: usize, name: impl Into<String>, phase: &str) {
        if job_id.is_empty() {
            return;
        }
        if let Ok(mut map) = self.upload_jobs.lock() {
            map.insert(
                job_id.to_string(),
                UploadJobProgress {
                    total,
                    done,
                    name: name.into(),
                    phase: phase.to_string(),
                    updated_at: Instant::now(),
                },
            );
            if map.len() > 100 {
                let now = Instant::now();
                map.retain(|_, v| now.duration_since(v.updated_at) < Duration::from_secs(600));
            }
        }
    }

    fn remove_job(&self, job_id: &str) {
        if job_id.is_empty() {
            return;
        }
        if let Ok(mut map) = self.upload_jobs.lock() {
            map.remove(job_id);
        }
    }
}

struct KeepHttpClient<'a> {
    http: &'a reqwest::Client,
    device_id: String,
    token: String,
    uid: String,
}

impl<'a> KeepHttpClient<'a> {
    fn unauthenticated(http: &'a reqwest::Client, identity: &str) -> Self {
        Self {
            http,
            device_id: device_id_for(identity),
            token: String::new(),
            uid: String::new(),
        }
    }

    fn from_token(http: &'a reqwest::Client, raw_token: &str) -> Result<Self, String> {
        let tok = strip_bearer(raw_token);
        let claims = token_claims(tok).map_err(|_| {
            "Keep 会话无效，请粘贴正确的 JWT Token（可在「账号登录」页获取）".to_string()
        })?;
        // Per-account device_id derived from UID instead of hardcoded shared phone!
        Ok(Self {
            http,
            device_id: device_id_for(&claims.uid),
            token: tok.to_string(),
            uid: claims.uid,
        })
    }

    fn base_headers(&self) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("User-Agent", HeaderValue::from_static("Keep/9.1.80 (RunningHelper Desktop)"));
        h.insert("x-version-name", HeaderValue::from_static("9.1.80"));
        h.insert("x-version-code", HeaderValue::from_static("50178"));
        h.insert("x-os", HeaderValue::from_static("Android"));
        h.insert("x-app-platform", HeaderValue::from_static("keepapp"));
        h.insert("x-locale", HeaderValue::from_static("zh-Hans-CN"));
        h.insert("x-keep-timezone", HeaderValue::from_static("Asia/Shanghai"));
        h.insert("x-is-guest", HeaderValue::from_static("N"));
        h.insert("x-encrypt-code", HeaderValue::from_static(KEEP_ENCRYPT_VERSION));
        if let Ok(v) = HeaderValue::from_str(&self.device_id) {
            h.insert("x-device-id", v);
        }
        if let Ok(v) = HeaderValue::from_str(&Utc::now().timestamp_millis().to_string()) {
            h.insert("x-timestamp", v);
        }
        h
    }

    async fn request(
        &mut self,
        method: reqwest::Method,
        endpoint: &str,
        params: Option<&[(&str, &str)]>,
        body: Option<&Value>,
        encrypted: bool,
        authenticated: bool,
    ) -> Result<Value, String> {
        let mut headers = self.base_headers();
        if authenticated {
            if self.token.is_empty() {
                return Err("请先登录 Keep".into());
            }
            let claims = token_claims(&self.token).map_err(|e| e.to_string())?;
            let exp = claims.exp.unwrap_or(0);
            if exp <= Utc::now().timestamp() {
                return Err("Keep 会话已过期，请重新登录".into());
            }
            headers.insert(
                "Authorization",
                HeaderValue::from_str(&format!("Bearer {}", self.token))
                    .map_err(|_| "Token 包含非法字符".to_string())?,
            );
        }

        let mut url = url::Url::parse(&format!("{KEEP_BASE_URL}{endpoint}"))
            .map_err(|e| format!("URL 错误: {e}"))?;
        if let Some(ps) = params {
            let mut pairs = url.query_pairs_mut();
            for (k, v) in ps {
                pairs.append_pair(k, v);
            }
        }
        let url_str = url.to_string();

        let mut payload_bytes: Option<Vec<u8>> = None;
        if let Some(b) = body {
            let mut json_str = serde_json::to_string(b).map_err(|e| e.to_string())?;
            if encrypted {
                let enigma = Enigma::new(&self.token).map_err(|e| e.to_string())?;
                let enc = enigma.encrypt(&json_str).map_err(|e| e.to_string())?;
                json_str = serde_json::to_string(&json!({ "enkzip": enc })).unwrap();
                headers.insert("x-encrypt-code", HeaderValue::from_static(KEEP_ENCRYPT_VERSION));
                let sig = enigma
                    .request_signature(&url_str, &json_str)
                    .map_err(|e| e.to_string())?;
                if let Ok(v) = HeaderValue::from_str(&sig) {
                    headers.insert("x-sign", v);
                }
            } else if method == reqwest::Method::POST {
                let sig = legacy_request_signature(&url_str, &json_str).map_err(|e| e.to_string())?;
                if let Ok(v) = HeaderValue::from_str(&sig) {
                    headers.insert("sign", v);
                }
            }
            headers.insert("Content-Type", HeaderValue::from_static("application/json; charset=UTF-8"));
            payload_bytes = Some(json_str.into_bytes());
        }

        let mut req_builder = self.http.request(method, &url_str).headers(headers);
        if let Some(bytes) = payload_bytes {
            req_builder = req_builder.body(bytes);
        }

        let resp = req_builder
            .send()
            .await
            .map_err(|_| "无法连接 Keep，请检查网络或稍后重试".to_string())?;
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        if text.len() > 16_777_216 {
            return Err("Keep 响应过大，已停止解析".into());
        }

        let mut val: Value = serde_json::from_str(&text)
            .map_err(|_| format!("Keep 返回了非 JSON 响应（HTTP {status}）"))?;

        let err_code = val
            .get("errorCode")
            .map(|v| v.as_str().map(String::from).unwrap_or_else(|| v.to_string()))
            .unwrap_or_default();
        let msg = val
            .get("text")
            .or_else(|| val.get("message"))
            .and_then(Value::as_str)
            .unwrap_or("Keep 未接受本次请求")
            .chars()
            .take(240)
            .collect::<String>();

        if status == 401 || err_code == "100010" || err_code == "100020" {
            return Err(msg);
        }
        if status == 429 {
            return Err("Keep 限制了请求频率，请稍后再试".into());
        }
        if status >= 500 {
            return Err("Keep 服务暂时异常，请先核验结果；程序不会自动重发".into());
        }
        if endpoint == "/account/v3/login/sms" && err_code == "100008" {
            return Err(format!("Keep 拒绝了本次验证码登录（100008）：{msg}"));
        }
        if !(200..300).contains(&status) || val.get("ok") == Some(&Value::Bool(false)) {
            return Err(msg);
        }
        if val.get("ok") != Some(&Value::Bool(true)) {
            return Err("Keep 未返回明确的受理结果".into());
        }

        if let Some(enk) = val.get("enkzip").and_then(Value::as_str) {
            let plain = Enigma::new(&self.token)
                .and_then(|e| e.decrypt(enk))
                .map_err(|_| "Keep 加密响应无法验证或解码".to_string())?;
            let decoded: Value =
                serde_json::from_str(&plain).map_err(|_| "Keep 加密响应 JSON 无效".to_string())?;
            val["data"] = decoded;
        } else if let Some(data_str) = val.get("data").and_then(Value::as_str) {
            if !data_str.is_empty() {
                let raw = cbc_decrypt(data_str).map_err(|_| "Keep CBC 响应解密失败".to_string())?;
                let decoded: Value =
                    serde_json::from_slice(&raw).map_err(|_| "Keep CBC 响应 JSON 无效".to_string())?;
                val["data"] = decoded;
            }
        }

        Ok(val)
    }

    async fn get_records_raw(&mut self) -> Result<Value, String> {
        self.request(
            reqwest::Method::GET,
            "/pd/v3/stats/detail",
            Some(&[("dateUnit", "all"), ("type", "running"), ("lastDate", "0")]),
            None,
            false,
            true,
        )
        .await
    }

    async fn adopt_login(&mut self, resp: Value) -> Result<(String, String), String> {
        let token = resp
            .get("data")
            .and_then(|d| d.get("token"))
            .and_then(Value::as_str)
            .ok_or_else(|| "Keep 登录未返回 Token".to_string())?
            .to_string();
        let uid = token_claims(&token).map_err(|e| e.to_string())?.uid;
        self.token = token.clone();
        self.uid = uid.clone();
        self.get_records_raw().await?;
        let profile = self
            .request(
                reqwest::Method::GET,
                &format!("/account/v2/userBriefInfo/{uid}"),
                None,
                None,
                false,
                true,
            )
            .await?;
        if profile.get("data").and_then(|d| d.get("id")).and_then(Value::as_str) != Some(uid.as_str()) {
            return Err("Keep 查询返回的用户身份不一致".into());
        }
        Ok((token, uid))
    }

    async fn fetch_import_records(&mut self) -> Result<Vec<Value>, String> {
        let resp = self.get_records_raw().await?;
        let mut out = Vec::new();
        if let Some(groups) = resp.get("data").and_then(|d| d.get("records")).and_then(Value::as_array) {
            for g in groups {
                let Some(logs) = g.get("logs").and_then(Value::as_array) else { continue };
                for log in logs {
                    if log.get("type").and_then(Value::as_str) != Some("stats") {
                        continue;
                    }
                    let Some(stats) = log.get("stats") else { continue };
                    let Some(start_ms) = stats.get("startTime").and_then(Value::as_i64) else { continue };
                    let Some(dist) = stats.get("distance").and_then(Value::as_f64) else { continue };
                    let vendor = stats.get("vendor").cloned().unwrap_or(Value::Null);
                    let model = vendor.get("deviceModel").and_then(Value::as_str).unwrap_or("");
                    let source = vendor.get("source").and_then(Value::as_str).unwrap_or("");
                    if source == "thirdParty" || model.contains("DataImport") || model.contains("文件导入") {
                        let dt = Local
                            .timestamp_millis_opt(start_ms)
                            .single()
                            .unwrap_or_else(Local::now);
                        out.push(json!({
                            "id": stats.get("id").cloned().unwrap_or(Value::Null),
                            "date": dt.format("%Y-%m-%d %H:%M").to_string(),
                            "distance": format!("{:.2}公里", dist / 1000.0),
                            "nameSuffix": stats.get("nameSuffix").and_then(Value::as_str).unwrap_or(""),
                            "vendor": model,
                        }));
                    }
                }
            }
        }
        Ok(out)
    }

    async fn fetch_server_starts(&mut self) -> Result<Vec<i64>, String> {
        let resp = self.get_records_raw().await?;
        let mut out = Vec::new();
        if let Some(groups) = resp.get("data").and_then(|d| d.get("records")).and_then(Value::as_array) {
            for g in groups {
                if let Some(logs) = g.get("logs").and_then(Value::as_array) {
                    for log in logs {
                        if let Some(st) = log.get("stats").and_then(|s| s.get("startTime")).and_then(Value::as_i64) {
                            out.push(st);
                        }
                    }
                }
            }
        }
        Ok(out)
    }

    async fn convert_record(&mut self, log_id: &str, shift_seconds: i64) -> Result<Value, String> {
        if log_id.is_empty()
            || log_id.len() > 128
            || !log_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            return Err("请输入有效的 Keep 记录 ID（logId）".into());
        }
        let resp = self
            .request(reqwest::Method::GET, &format!("/pd/v3/runninglog/{log_id}"), None, None, false, true)
            .await?;
        let mut data = resp.get("data").cloned().unwrap_or(Value::Null);
        let shift_ms = shift_seconds * 1000;
        if let Some(obj) = data.as_object_mut() {
            if let Some(st) = obj.get("startTime").and_then(Value::as_i64) {
                obj.insert("startTime".into(), json!(st - shift_ms));
            }
            if let Some(et) = obj.get("endTime").and_then(Value::as_i64) {
                obj.insert("endTime".into(), json!(et - shift_ms));
            }
            obj.insert(
                "vendor".into(),
                json!({
                    "source": "keep",
                    "manufacturer": "keep",
                    "genre": "App",
                    "deviceModel": "Keep App",
                    "vendorRecordId": null
                }),
            );
            for key in ["user", "id", "shareImg", "region"] {
                obj.remove(key);
            }
        }
        Ok(data)
    }

    async fn upload_payload(&mut self, payload: &Value) -> Result<bool, String> {
        let resp = self
            .request(reqwest::Method::POST, "/pd/v5/sportlog", None, Some(payload), true, true)
            .await?;
        Ok(resp.get("ok") == Some(&Value::Bool(true)))
    }
}

fn maybe_save_token_desktop(enabled: bool, token: &str, phone: &str, uid: &str) -> Option<String> {
    if !enabled {
        return None;
    }
    let dir = desktop_dir().join("账号token");
    std::fs::create_dir_all(&dir).ok()?;
    let sanitize = |s: &str| -> String {
        s.trim()
            .chars()
            .map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c })
            .collect()
    };
    let mut name = sanitize(phone);
    if name.is_empty() {
        name = sanitize(uid);
    }
    if name.is_empty() {
        name = "unknown".into();
    }
    let p = dir.join(format!("{name}.txt"));
    std::fs::write(&p, token).ok()?;
    Some(p.to_string_lossy().into_owned())
}

#[derive(Deserialize)]
struct ProgressQuery {
    #[serde(rename = "jobId")]
    job_id: Option<String>,
}

async fn upload_progress(State(state): State<Arc<AppState>>, Query(q): Query<ProgressQuery>) -> Response {
    let jid = q.job_id.unwrap_or_default();
    let jid = jid.trim();
    if jid.is_empty() {
        return Json(json!({ "ok": false })).into_response();
    }
    let st = state
        .keep
        .upload_jobs
        .lock()
        .ok()
        .and_then(|m| m.get(jid).cloned());
    match st {
        Some(job) => Json(json!({
            "ok": true,
            "total": job.total,
            "done": job.done,
            "name": job.name,
            "phase": job.phase,
        }))
        .into_response(),
        None => Json(json!({ "ok": false })).into_response(),
    }
}

async fn login_pwd(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let phone = body.get("phone").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let password = body.get("password").and_then(Value::as_str).unwrap_or("").to_string();
    if phone.is_empty() || password.is_empty() {
        return Json(json!({ "ok": false, "msg": "请输入手机号和密码" })).into_response();
    }
    let mut client = KeepHttpClient::unauthenticated(&state.http, &phone);
    let payload = if phone.contains('@') {
        json!({ "email": phone, "password": password })
    } else {
        json!({
            "mobile": normalize_phone(&phone),
            "countryCode": "86",
            "password": password,
            "androidId": client.device_id,
            "oaid": ""
        })
    };
    let enc_body = match login_body(&payload) {
        Ok(b) => b,
        Err(e) => return Json(json!({ "ok": false, "msg": e.to_string() })).into_response(),
    };
    let res = async {
        let resp = client
            .request(reqwest::Method::POST, "/account/v4/login/password", None, Some(&enc_body), false, false)
            .await?;
        client.adopt_login(resp).await
    }
    .await;
    match res {
        Ok((token, uid)) => {
            let saved = maybe_save_token_desktop(state.config.save_keep_token_desktop, &token, &phone, &uid);
            Json(json!({ "ok": true, "token": token, "uid": uid, "saved": saved })).into_response()
        }
        Err(msg) => Json(json!({ "ok": false, "msg": msg })).into_response(),
    }
}

async fn send_sms(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let phone = body.get("phone").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if phone.is_empty() {
        return Json(json!({ "ok": false, "msg": "请输入手机号" })).into_response();
    }
    let normalized = normalize_phone(&phone);
    if let Ok(mut cd) = state.keep.sms_cooldown_until.lock() {
        if let Some(until) = *cd {
            if Instant::now() < until {
                return Json(json!({ "ok": false, "msg": "请等待 60 秒后再请求 Keep 验证码" })).into_response();
            }
        }
        *cd = Some(Instant::now() + Duration::from_secs(60));
    }

    let mut client = KeepHttpClient::unauthenticated(&state.http, &phone);
    let enc_body = match login_body(&json!({
        "countryCode": "86",
        "mobile": normalized,
        "countryName": "CHN",
        "time": Utc::now().timestamp_millis().to_string(),
        "type": "registerLogin"
    })) {
        Ok(b) => b,
        Err(e) => return Json(json!({ "ok": false, "msg": e.to_string() })).into_response(),
    };

    match client
        .request(reqwest::Method::POST, "/account/v2/sms", None, Some(&enc_body), false, false)
        .await
    {
        Ok(_) => {
            if let Ok(mut m) = state.keep.sms_sent_at.lock() {
                m.insert(normalized, Instant::now());
            }
            Json(json!({ "ok": true })).into_response()
        }
        Err(msg) => Json(json!({ "ok": false, "msg": msg })).into_response(),
    }
}

async fn login_sms(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let phone = body.get("phone").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let code = body.get("code").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if phone.is_empty() || code.is_empty() {
        return Json(json!({ "ok": false, "msg": "请输入手机号和验证码" })).into_response();
    }
    if !(4..=8).contains(&code.len()) || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Json(json!({ "ok": false, "msg": "请输入收到的 Keep 短信验证码" })).into_response();
    }
    let normalized = normalize_phone(&phone);
    let sent_valid = state
        .keep
        .sms_sent_at
        .lock()
        .ok()
        .and_then(|m| m.get(&normalized).copied())
        .map(|t| Instant::now().duration_since(t) <= Duration::from_secs(600))
        .unwrap_or(false);
    if !sent_valid {
        return Json(json!({
            "ok": false,
            "msg": "请先获取验证码（该手机号需先在当前窗口点「发送验证码」）"
        }))
        .into_response();
    }

    let mut client = KeepHttpClient::unauthenticated(&state.http, &phone);
    let req_body = json!({
        "androidId": client.device_id,
        "captcha": code,
        "countryCode": "86",
        "countryName": "CHN",
        "mobile": normalized,
        "type": "login"
    });
    let res = async {
        let resp = client
            .request(reqwest::Method::POST, "/account/v3/login/sms", None, Some(&req_body), false, false)
            .await?;
        client.adopt_login(resp).await
    }
    .await;
    if let Ok(mut m) = state.keep.sms_sent_at.lock() {
        m.remove(&normalized);
    }
    match res {
        Ok((token, uid)) => {
            let saved = maybe_save_token_desktop(state.config.save_keep_token_desktop, &token, &phone, &uid);
            Json(json!({ "ok": true, "token": token, "uid": uid, "saved": saved })).into_response()
        }
        Err(msg) => Json(json!({ "ok": false, "msg": msg })).into_response(),
    }
}

async fn get_records(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let token = body.get("token").and_then(Value::as_str).unwrap_or("");
    if token.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少 Token" })).into_response();
    }
    let mut client = match KeepHttpClient::from_token(&state.http, token) {
        Ok(c) => c,
        Err(msg) => return Json(json!({ "ok": false, "msg": msg })).into_response(),
    };
    match client.fetch_import_records().await {
        Ok(records) => Json(json!({ "ok": true, "records": records })).into_response(),
        Err(msg) => Json(json!({ "ok": false, "msg": msg })).into_response(),
    }
}

async fn batch_convert(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let token = body.get("token").and_then(Value::as_str).unwrap_or("");
    let log_ids: Vec<String> = body
        .get("log_ids")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let shift = body
        .get("shift_seconds")
        .and_then(Value::as_i64)
        .unwrap_or(30)
        .max(30);
    if token.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少 Token" })).into_response();
    }
    if log_ids.is_empty() {
        return Json(json!({ "ok": false, "msg": "请先选择要转换的记录" })).into_response();
    }
    let mut client = match KeepHttpClient::from_token(&state.http, token) {
        Ok(c) => c,
        Err(msg) => return Json(json!({ "ok": false, "msg": msg })).into_response(),
    };
    let mut success = 0usize;
    let mut failed_ids = Vec::new();
    for id in log_ids {
        match client.convert_record(&id, shift).await {
            Ok(payload) => match client.upload_payload(&payload).await {
                Ok(true) => success += 1,
                _ => failed_ids.push(id),
            },
            Err(_) => failed_ids.push(id),
        }
    }
    Json(json!({
        "ok": true,
        "success": success,
        "failed": failed_ids.len(),
        "failedIds": failed_ids,
    }))
    .into_response()
}

async fn delete_records(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let token = body.get("token").and_then(Value::as_str).unwrap_or("");
    let log_ids: Vec<String> = body
        .get("log_ids")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    if token.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少 Token" })).into_response();
    }
    if log_ids.is_empty() {
        return Json(json!({ "ok": false, "msg": "请先选择要删除的记录" })).into_response();
    }
    let mut client = match KeepHttpClient::from_token(&state.http, token) {
        Ok(c) => c,
        Err(msg) => return Json(json!({ "ok": false, "msg": msg })).into_response(),
    };
    let mut deleted = Vec::new();
    let mut failed = Vec::new();
    for id in log_ids {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            failed.push(id);
            continue;
        }
        let ep = format!("/pd/v3/runninglog/{id}/stage");
        match client.request(reqwest::Method::PUT, &ep, None, None, false, true).await {
            Ok(resp) if resp.get("ok") == Some(&Value::Bool(true)) => deleted.push(id),
            _ => failed.push(id),
        }
    }
    Json(json!({
        "ok": true,
        "count": deleted.len(),
        "failedCount": failed.len(),
        "deleted": deleted,
        "failed": failed,
    }))
    .into_response()
}

fn user_template_dir(root: &PathBuf, uid: &str) -> PathBuf {
    let clean: String = uid
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let dir = root.join(if clean.is_empty() { "unknown" } else { &clean });
    let _ = std::fs::create_dir_all(&dir);
    dir
}

async fn save_template(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let token = body.get("token").and_then(Value::as_str).unwrap_or("");
    let log_ids: Vec<String> = body
        .get("log_ids")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    if token.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少 Token" })).into_response();
    }
    if log_ids.is_empty() {
        return Json(json!({ "ok": false, "msg": "请先选择要保存的记录" })).into_response();
    }
    let mut client = match KeepHttpClient::from_token(&state.http, token) {
        Ok(c) => c,
        Err(msg) => return Json(json!({ "ok": false, "msg": msg })).into_response(),
    };
    let dir = user_template_dir(&state.config.keep_template_dir, &client.uid);
    let mut count = 0usize;
    for id in log_ids {
        if let Ok(payload) = client.convert_record(&id, 0).await {
            let safe_id = id.replace(['/', '\\'], "_");
            if let Ok(s) = serde_json::to_string(&payload) {
                if std::fs::write(dir.join(format!("{safe_id}.json")), s).is_ok() {
                    count += 1;
                }
            }
        }
    }
    Json(json!({ "ok": true, "count": count })).into_response()
}

async fn upload_template_to_client(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let client_token = body.get("client_token").and_then(Value::as_str).unwrap_or("");
    let src_token = body.get("src_token").and_then(Value::as_str).unwrap_or("");
    if client_token.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少客户 Token" })).into_response();
    }
    if src_token.is_empty() {
        return Json(json!({
            "ok": false,
            "msg": "缺少源账号 Token：模板已按账号隔离，必须指定从哪个账号的模板里取"
        }))
        .into_response();
    }
    let src_uid = match KeepHttpClient::from_token(&state.http, src_token) {
        Ok(c) => c.uid,
        Err(msg) => return Json(json!({ "ok": false, "msg": msg })).into_response(),
    };
    let mut target = match KeepHttpClient::from_token(&state.http, client_token) {
        Ok(c) => c,
        Err(msg) => return Json(json!({ "ok": false, "msg": msg })).into_response(),
    };
    let dir = user_template_dir(&state.config.keep_template_dir, &src_uid);
    let mut files: Vec<PathBuf> = std::fs::read_dir(&dir)
        .ok()
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok().map(|x| x.path()))
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    files.sort();
    let total = files.len();
    let mut count = 0usize;
    for f in files {
        if let Ok(raw) = std::fs::read_to_string(&f) {
            if let Ok(tpl) = serde_json::from_str::<Value>(&raw) {
                if let Ok(true) = target.upload_payload(&tpl).await {
                    count += 1;
                }
            }
        }
    }
    Json(json!({ "ok": true, "count": count, "total": total })).into_response()
}

struct UploadedFitPayload {
    fit_name: String,
    start: i64,
    payload: Value,
}

async fn upload_fit(State(state): State<Arc<AppState>>, Json(body): Json<Value>) -> Response {
    let client_token = body.get("client_token").and_then(Value::as_str).unwrap_or("");
    let job_id = body.get("jobId").and_then(Value::as_str).unwrap_or("").trim().to_string();
    let files = match body.get("files").and_then(Value::as_array) {
        Some(a) if !a.is_empty() => a,
        _ => return Json(json!({ "ok": false, "msg": "请先选择 FIT 或 ZIP 文件" })).into_response(),
    };
    if client_token.is_empty() {
        return Json(json!({ "ok": false, "msg": "缺少客户 Token" })).into_response();
    }

    let mut client = match KeepHttpClient::from_token(&state.http, client_token) {
        Ok(c) => c,
        Err(msg) => {
            state.keep.remove_job(&job_id);
            return Json(json!({ "ok": false, "msg": msg })).into_response();
        }
    };
    let uid = client.uid.clone();

    let mut parsed_files: Vec<(String, Vec<(String, Vec<u8>)>)> = Vec::new();
    let mut results: Vec<Value> = Vec::new();
    let mut result_payloads: Vec<Vec<UploadedFitPayload>> = Vec::new();
    let mut total_fits = 0usize;

    for f in files {
        let name = f.get("name").and_then(Value::as_str).unwrap_or("unnamed").to_string();
        let data_b64 = f.get("data").and_then(Value::as_str).unwrap_or("");
        let parse_res: Result<Vec<(String, Vec<u8>)>, String> = (|| {
            let raw = B64_STD
                .decode(data_b64.trim())
                .map_err(|_| "文件 Base64 解码失败".to_string())?;
            if raw.is_empty() {
                return Err(
                    "文件内容为空（0 字节）：如果是从压缩包里直接拖出来的文件，请先解压到文件夹，或直接上传整个 ZIP"
                        .into(),
                );
            }
            let lower = name.to_lowercase();
            if lower.ends_with(".zip") {
                let entries = unzip_buffer(&raw).map_err(|e| e.to_string())?;
                let fits: Vec<(String, Vec<u8>)> = entries
                    .into_iter()
                    .filter(|e| e.name.to_lowercase().ends_with(".fit"))
                    .map(|e| (e.name, e.data))
                    .collect();
                if fits.is_empty() {
                    return Err("ZIP 中未找到 .fit 文件".into());
                }
                Ok(fits)
            } else if lower.ends_with(".fit") {
                Ok(vec![(name.clone(), raw)])
            } else {
                Err("仅支持 .fit 或 .zip 文件".into())
            }
        })();

        match parse_res {
            Ok(fits) => {
                total_fits += fits.len();
                parsed_files.push((name, fits));
            }
            Err(msg) => {
                results.push(json!({ "name": name, "ok": false, "msg": msg }));
                result_payloads.push(Vec::new());
            }
        }
    }

    state.keep.update_job(&job_id, total_fits, 0, "解析完成，开始上传", "upload");

    let mut done_fits = 0usize;
    let mut any_uploaded = false;

    for (item_name, fit_bufs) in parsed_files {
        let mut uploaded = 0usize;
        let mut starts_json = Vec::new();
        let mut item_payloads = Vec::new();
        let mut item_err: Option<String> = None;

        for (fit_name, fit_data) in &fit_bufs {
            state.keep.update_job(&job_id, total_fits, done_fits, fit_name.clone(), "upload");
            let step_res: Result<Option<UploadedFitPayload>, String> = async {
                let act = fit_to_activity(fit_data).map_err(|e| e.to_string())?;
                let payload = build_payload(&act, &uid).map_err(|e| e.to_string())?;
                let ok = client.upload_payload(&payload).await?;
                if !ok {
                    return Ok(None);
                }
                let start_num = payload["startTime"].as_i64().unwrap_or(0);
                Ok(Some(UploadedFitPayload {
                    fit_name: fit_name.clone(),
                    start: start_num,
                    payload,
                }))
            }
            .await;

            done_fits += 1;
            state.keep.update_job(&job_id, total_fits, done_fits, fit_name.clone(), "upload");

            match step_res {
                Ok(Some(up)) => {
                    any_uploaded = true;
                    uploaded += 1;
                    starts_json.push(json!({ "fit": up.fit_name, "start": up.start }));
                    item_payloads.push(up);
                }
                Ok(None) => {}
                Err(e) => {
                    item_err = Some(e);
                    break;
                }
            }
        }

        if let Some(msg) = item_err {
            if uploaded > 0 {
                results.push(json!({
                    "name": item_name,
                    "ok": false,
                    "uploaded": uploaded,
                    "fits": fit_bufs.len(),
                    "starts": starts_json,
                    "skipped": [],
                    "msg": format!("已上传 {uploaded}/{} 条后中断：{msg}", fit_bufs.len()),
                }));
                result_payloads.push(item_payloads);
            } else {
                results.push(json!({ "name": item_name, "ok": false, "msg": msg }));
                result_payloads.push(Vec::new());
            }
        } else {
            let mut obj = json!({
                "name": item_name,
                "ok": uploaded > 0,
                "uploaded": uploaded,
                "fits": fit_bufs.len(),
                "starts": starts_json,
                "skipped": [],
            });
            if uploaded == 0 {
                obj["msg"] = json!("Keep 未受理（可能限流），可稍后补传");
            }
            results.push(obj);
            result_payloads.push(item_payloads);
        }
    }

    let mut auto_retried = 0usize;
    let mut verify_unknown = false;

    if any_uploaded {
        state.keep.update_job(&job_id, total_fits, total_fits, "等待 2 秒回查 Keep 账号记录…", "verify");
        tokio::time::sleep(Duration::from_secs(2)).await;

        let mut server_starts = match client.fetch_server_starts().await {
            Ok(s) => Some(s),
            Err(_) => {
                verify_unknown = true;
                None
            }
        };

        if let Some(ref starts) = server_starts {
            let mut missing: Vec<&UploadedFitPayload> = Vec::new();
            for list in &result_payloads {
                for s in list {
                    if !starts.iter().any(|&t| (t - s.start).abs() <= 5000) {
                        missing.push(s);
                    }
                }
            }
            if !missing.is_empty() {
                state.keep.update_job(
                    &job_id,
                    total_fits,
                    total_fits,
                    format!("自动原样补传 {} 条未查到的记录…", missing.len()),
                    "retry",
                );
                for m in missing {
                    if let Ok(true) = client.upload_payload(&m.payload).await {
                        auto_retried += 1;
                    }
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
                match client.fetch_server_starts().await {
                    Ok(s) => server_starts = Some(s),
                    Err(_) => verify_unknown = true,
                }
            }
        }

        if !verify_unknown {
            if let Some(ref starts) = server_starts {
                for r in &mut results {
                    let Some(r_starts) = r.get("starts").and_then(Value::as_array) else { continue };
                    if r_starts.is_empty() {
                        continue;
                    }
                    let total_s = r_starts.len();
                    let verified = r_starts
                        .iter()
                        .filter(|s| {
                            let st = s.get("start").and_then(Value::as_i64).unwrap_or(0);
                            starts.iter().any(|&t| (t - st).abs() <= 5000)
                        })
                        .count();
                    r["verified"] = json!(verified);
                    if verified < total_s {
                        r["verifyFailed"] = json!(true);
                        r["msg"] = json!(if verified == 0 {
                            "重复导入后账号里仍查不到，属「未确认」：请自行到 Keep 账号核对，缺的可以再补传".to_string()
                        } else {
                            format!("只查到 {verified}/{total_s} 条，其余属「未确认」，请核对后补传")
                        });
                    }
                }
            }
        }
    }

    if !job_id.is_empty() {
        let st_clone = state.clone();
        let jid_clone = job_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(30)).await;
            st_clone.keep.remove_job(&jid_clone);
        });
    }

    let success: usize = results
        .iter()
        .map(|r| {
            if r.get("ok") == Some(&Value::Bool(true)) {
                r.get("starts")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or_else(|| r.get("uploaded").and_then(Value::as_u64).unwrap_or(0) as usize)
            } else {
                0
            }
        })
        .sum();
    let failed = results
        .iter()
        .filter(|r| r.get("ok") != Some(&Value::Bool(true)))
        .count();

    Json(json!({
        "ok": true,
        "received": total_fits,
        "success": success,
        "failed": failed,
        "autoRetried": auto_retried,
        "verifyUnknown": verify_unknown,
        "results": results,
    }))
    .into_response()
}

pub fn router() -> Router<Arc<AppState>> {
    Router::new()
        .route("/api/keep/upload_progress", get(upload_progress))
        .route("/api/keep/login_pwd", post(login_pwd))
        .route("/api/keep/send_sms", post(send_sms))
        .route("/api/keep/login_sms", post(login_sms))
        .route("/api/keep/get_records", post(get_records))
        .route("/api/keep/batch_convert", post(batch_convert))
        .route("/api/keep/delete_records", post(delete_records))
        .route("/api/keep/save_template", post(save_template))
        .route("/api/keep/upload_template_to_client", post(upload_template_to_client))
        .route("/api/keep/upload_fit", post(upload_fit))
}
