use fittool_core::fit::decode_fit;
use fittool_server::start_server;
use serde_json::{json, Value};

#[tokio::test]
async fn embedded_server_e2e_without_web_pwa() {
    let tmp_dir = std::env::temp_dir().join(format!("pacelab-e2e-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();
    std::env::set_var("FIT_DATA_DIR", &tmp_dir);

    let (port, handle) = start_server("127.0.0.1", 0).await.expect("start loopback server");
    let base = format!("http://127.0.0.1:{port}");
    let client = reqwest::Client::new();

    // 1. Version endpoint
    let ver: Value = client
        .get(format!("{base}/api/app-version"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ver["version"], "3.20.80");
    assert_eq!(ver["engine"], "rust");

    // 2. Desktop pages served, web/PWA pages removed (404)
    for p in ["/", "/keep-upload.html", "/codoon-upload.html", "/p"] {
        let resp = client.get(format!("{base}{p}")).send().await.unwrap();
        assert_eq!(resp.status(), 200, "expected 200 for {p}");
    }
    for removed in ["/draw", "/draw.html", "/m.html", "/api/ios-pwa/qr"] {
        let resp = client.get(format!("{base}{removed}")).send().await.unwrap();
        assert_eq!(resp.status(), 404, "web/PWA path {removed} must be removed");
    }

    // 3. Preview endpoint
    let pts = json!([
        { "lat": 30.5920, "lng": 114.3050 },
        { "lat": 30.5930, "lng": 114.3050 },
        { "lat": 30.5930, "lng": 114.3065 },
        { "lat": 30.5920, "lng": 114.3065 },
        { "lat": 30.5920, "lng": 114.3050 }
    ]);
    let prev: Value = client
        .post(format!("{base}/api/preview"))
        .json(&json!({
            "startTime": "2026-12-13T08:00:00.000Z",
            "points": pts,
            "paceSecondsPerKm": 360,
            "lapCount": 2.3,
            "includeHr": false,
            "includeAscent": false,
            "includePower": false,
            "includeDynamics": false
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prev["lapsUsed"], 2.3);
    assert_eq!(prev["avgHeartRate"], 0);

    // 4. Generate FIT + decode roundtrip
    let gen_resp = client
        .post(format!("{base}/api/generate-fit"))
        .json(&json!({
            "startTime": "2026-12-13T08:00:00.000Z",
            "points": pts,
            "paceSecondsPerKm": 360,
            "lapCount": 2.0,
            "saveRoot": tmp_dir.join("out").to_string_lossy(),
            "saveMode": "zip"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(gen_resp.status(), 200);
    let fit_bytes = gen_resp.bytes().await.unwrap();
    let decoded = decode_fit(&fit_bytes).expect("valid FIT binary");
    assert!(decoded.records.len() >= 8);

    // 5. Phone GPS locate helper & Keep progress / UI-BG
    let sess: Value = client
        .post(format!("{base}/api/phone-locate/session"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(sess["sid"].as_str().unwrap_or("").len() == 8);
    assert!(sess["qrSvg"].as_str().unwrap_or("").contains("<svg"));

    let prog: Value = client
        .get(format!("{base}/api/keep/upload_progress?jobId=none"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(prog["ok"], false);

    let bg: Value = client
        .get(format!("{base}/api/ui-bg/info"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(bg["ok"], true);

    // 6. Security regression: LAN HTTPS phone-locate listener must ONLY serve phone-locate routes!
    let https_port = sess["httpsPort"].as_u64().unwrap();
    let https_client = reqwest::Client::builder()
        .danger_accept_invalid_certs(true)
        .build()
        .unwrap();
    let p_resp = https_client
        .get(format!("https://127.0.0.1:{https_port}/p?s={}", sess["sid"].as_str().unwrap()))
        .send()
        .await
        .unwrap();
    assert_eq!(p_resp.status(), 200);
    for blocked in ["/", "/api/app-version", "/api/locate-windows", "/api/ui-bg/info", "/keep-upload.html"] {
        let r = https_client
            .get(format!("https://127.0.0.1:{https_port}{blocked}"))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 404, "LAN HTTPS must NOT expose {blocked}");
    }

    handle.abort();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
