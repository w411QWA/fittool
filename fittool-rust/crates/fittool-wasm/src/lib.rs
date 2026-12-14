use base64::engine::general_purpose::STANDARD as B64_STD;
use base64::Engine;
use chrono::{Datelike, FixedOffset, TimeZone};
use fittool_core::codoon::{
    build_api_headers, build_codoon_package, build_login_query, build_refresh_query,
    build_token_request, CodoonBuildOpts,
};
use fittool_core::fit::{encode_fit_buffer, simulate_run, SimRequest};
use fittool_core::keep::{
    build_payload, cbc_decrypt, device_id_for, fit_to_activity, legacy_request_signature,
    login_body, token_claims, Enigma,
};
use fittool_core::zip_util::unzip_buffer;
use serde_json::{json, Value};
use std::alloc::{alloc, dealloc, Layout};

#[no_mangle]
pub extern "C" fn fittool_alloc(len: usize) -> *mut u8 {
    let size = len.max(1);
    let Ok(layout) = Layout::from_size_align(size, 1) else {
        return std::ptr::null_mut();
    };
    unsafe { alloc(layout) }
}

#[no_mangle]
pub extern "C" fn fittool_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let size = len.max(1);
    let Ok(layout) = Layout::from_size_align(size, 1) else {
        return;
    };
    unsafe { dealloc(ptr, layout) }
}

fn dispatch(op: &str, req: Value) -> Result<Value, String> {
    match op {
        "simulate_run" => {
            let sim_req: SimRequest =
                serde_json::from_value(req).map_err(|e| format!("参数解析失败: {e}"))?;
            let sim = simulate_run(&sim_req).map_err(|e| e.to_string())?;
            Ok(json!({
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
        }
        "generate_fit" => {
            let sim_req: SimRequest =
                serde_json::from_value(req).map_err(|e| format!("参数解析失败: {e}"))?;
            let variant_index = sim_req
                .variant_index
                .filter(|v| v.is_finite() && *v > 0.0)
                .map(|v| v.floor() as u32)
                .unwrap_or(1);
            let sim = simulate_run(&sim_req).map_err(|e| e.to_string())?;
            let fit_buf = encode_fit_buffer(&sim);

            let km_label = ((sim.total_distance_meters / 1000.0).round() as i64).max(1);
            let tz_cst = FixedOffset::east_opt(8 * 3600).unwrap();
            let dt = tz_cst
                .timestamp_millis_opt(sim.start_date_ms)
                .single()
                .unwrap_or_else(|| tz_cst.timestamp_opt(0, 0).unwrap());
            let date_prefix = format!("{}月{}号", dt.month(), dt.day());
            let file_name = if variant_index > 1 {
                format!("{date_prefix} {km_label}km({variant_index}).fit")
            } else {
                format!("{date_prefix} {km_label}km.fit")
            };

            Ok(json!({
                "fitBase64": B64_STD.encode(&fit_buf),
                "fileName": file_name,
                "totalDistanceMeters": sim.total_distance_meters,
                "totalDurationSec": sim.total_duration_sec,
                "lapsUsed": sim.laps_used,
                "avgHeartRate": sim.avg_heart_rate,
                "avgCadence": sim.avg_cadence,
                "totalAscent": sim.total_ascent,
                "avgPower": sim.avg_power,
                "calories": sim.calories,
            }))
        }
        "keep_token_claims" => {
            let tok = req.get("token").and_then(Value::as_str).unwrap_or("");
            let claims = token_claims(tok).map_err(|e| e.to_string())?;
            Ok(json!({ "uid": claims.uid, "exp": claims.exp, "raw": claims.raw }))
        }
        "keep_device_id" => {
            let id = req.get("identity").and_then(Value::as_str).unwrap_or("");
            Ok(json!({ "deviceId": device_id_for(id) }))
        }
        "keep_login_body" => login_body(&req).map_err(|e| e.to_string()),
        "keep_legacy_sign" => {
            let url = req.get("url").and_then(Value::as_str).unwrap_or("");
            let body = req.get("body").and_then(Value::as_str).unwrap_or("");
            let sign = legacy_request_signature(url, body).map_err(|e| e.to_string())?;
            Ok(json!({ "sign": sign }))
        }
        "keep_enigma_encrypt" => {
            let tok = req.get("token").and_then(Value::as_str).unwrap_or("");
            let plaintext = req.get("plaintext").and_then(Value::as_str).unwrap_or("");
            let url = req.get("url").and_then(Value::as_str).unwrap_or("");
            let enigma = Enigma::new(tok).map_err(|e| e.to_string())?;
            let enkzip = enigma.encrypt(plaintext).map_err(|e| e.to_string())?;
            let body_json = serde_json::to_string(&json!({ "enkzip": enkzip })).unwrap();
            let sign = enigma
                .request_signature(url, &body_json)
                .map_err(|e| e.to_string())?;
            Ok(json!({ "enkzip": enkzip, "bodyJson": body_json, "sign": sign }))
        }
        "keep_enigma_decrypt" => {
            let tok = req.get("token").and_then(Value::as_str).unwrap_or("");
            let env = req.get("envelope").and_then(Value::as_str).unwrap_or("");
            let enigma = Enigma::new(tok).map_err(|e| e.to_string())?;
            let plaintext = enigma.decrypt(env).map_err(|e| e.to_string())?;
            Ok(json!({ "plaintext": plaintext }))
        }
        "keep_cbc_decrypt" => {
            let data = req.get("data").and_then(Value::as_str).unwrap_or("");
            let raw = cbc_decrypt(data).map_err(|e| e.to_string())?;
            let plaintext = String::from_utf8(raw).map_err(|_| "UTF-8 解码失败".to_string())?;
            Ok(json!({ "plaintext": plaintext }))
        }
        "keep_fit_to_payload" => {
            let fit_b64 = req.get("fitBase64").and_then(Value::as_str).unwrap_or("");
            let uid = req.get("uid").and_then(Value::as_str).unwrap_or("");
            let fit_bytes = B64_STD
                .decode(fit_b64.trim())
                .map_err(|_| "FIT Base64 解码失败".to_string())?;
            let act = fit_to_activity(&fit_bytes).map_err(|e| e.to_string())?;
            let payload = build_payload(&act, uid).map_err(|e| e.to_string())?;
            let start_time = payload["startTime"].as_i64().unwrap_or(0);
            Ok(json!({ "payload": payload, "startTime": start_time }))
        }
        "zip_unzip" => {
            let zip_b64 = req.get("zipBase64").and_then(Value::as_str).unwrap_or("");
            let zip_bytes = B64_STD
                .decode(zip_b64.trim())
                .map_err(|_| "ZIP Base64 解码失败".to_string())?;
            let entries = unzip_buffer(&zip_bytes).map_err(|e| e.to_string())?;
            let out: Vec<Value> = entries
                .into_iter()
                .map(|e| json!({ "name": e.name, "dataBase64": B64_STD.encode(&e.data) }))
                .collect();
            Ok(json!({ "entries": out }))
        }
        "codoon_token_request" => {
            let mode = req.get("mode").and_then(Value::as_str).unwrap_or("login");
            let query = if mode == "refresh" {
                let rt = req.get("refreshToken").and_then(Value::as_str).unwrap_or("");
                build_refresh_query(rt)
            } else {
                let phone = req.get("phone").and_then(Value::as_str).unwrap_or("");
                let password = req.get("password").and_then(Value::as_str).unwrap_or("");
                build_login_query(phone, password).map_err(|e| e.to_string())?
            };
            let (url, headers) = build_token_request(&query).map_err(|e| e.to_string())?;
            Ok(json!({ "url": url, "headers": headers }))
        }
        "codoon_api_headers" => {
            let endpoint = req.get("endpoint").and_then(Value::as_str).unwrap_or("");
            let body = req.get("body").and_then(Value::as_str).unwrap_or("");
            let ct = req.get("contentType").and_then(Value::as_str);
            let token = req.get("token").and_then(Value::as_str).unwrap_or("");
            let headers = build_api_headers(endpoint, body, ct, token).map_err(|e| e.to_string())?;
            Ok(json!({ "headers": headers }))
        }
        "codoon_build_package" => {
            let file_name = req.get("fileName").and_then(Value::as_str).unwrap_or("run.fit");
            let file_b64 = req.get("fileBase64").and_then(Value::as_str).unwrap_or("");
            let uid = req.get("uid").and_then(Value::as_str).unwrap_or("").to_string();
            let sport = req.get("sport").and_then(Value::as_u64).unwrap_or(1) as u32;
            let cadence = req.get("cadence").and_then(Value::as_u64).unwrap_or(176) as u32;
            let start = req.get("start").and_then(Value::as_str).map(String::from);

            let file_bytes = B64_STD
                .decode(file_b64.trim())
                .map_err(|_| "文件 Base64 解码失败".to_string())?;
            let built = build_codoon_package(
                file_name,
                &file_bytes,
                &CodoonBuildOpts {
                    uid,
                    sport,
                    cadence,
                    start,
                },
            )
            .map_err(|e| e.to_string())?;
            Ok(json!({
                "zipBase64": B64_STD.encode(&built.zip),
                "summary": built.summary,
            }))
        }
        _ => Err(format!("未知 WASM 操作: {op}")),
    }
}

/// Invoke any Rust core operation via UTF-8 JSON.
/// Returns packed `u64`: high 32 bits = pointer, low 32 bits = byte length (caller must `fittool_dealloc`).
#[no_mangle]
pub extern "C" fn fittool_invoke(
    op_ptr: *const u8,
    op_len: usize,
    req_ptr: *const u8,
    req_len: usize,
) -> u64 {
    let op_bytes = if op_len == 0 {
        &[][..]
    } else if op_ptr.is_null() {
        return pack_bytes(b"{\"ok\":false,\"error\":\"op pointer is null\"}".to_vec());
    } else {
        unsafe { std::slice::from_raw_parts(op_ptr, op_len) }
    };
    let req_bytes = if req_len == 0 {
        &b"{}"[..]
    } else if req_ptr.is_null() {
        return pack_bytes(b"{\"ok\":false,\"error\":\"req pointer is null\"}".to_vec());
    } else {
        unsafe { std::slice::from_raw_parts(req_ptr, req_len) }
    };

    let resp_json = match (std::str::from_utf8(op_bytes), serde_json::from_slice::<Value>(req_bytes)) {
        (Ok(op), Ok(req)) => match dispatch(op, req) {
            Ok(data) => json!({ "ok": true, "data": data }),
            Err(err) => json!({ "ok": false, "error": err }),
        },
        (Err(_), _) => json!({ "ok": false, "error": "op UTF-8 无效" }),
        (_, Err(e)) => json!({ "ok": false, "error": format!("JSON 解析失败: {e}") }),
    };

    let bytes = serde_json::to_vec(&resp_json).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
    drop(resp_json);
    pack_bytes(bytes)
}

fn pack_bytes(bytes: Vec<u8>) -> u64 {
    let mut boxed = bytes.into_boxed_slice();
    let ptr = boxed.as_mut_ptr();
    let len = boxed.len();
    std::mem::forget(boxed);
    ((ptr as u64) << 32) | (len as u64)
}
