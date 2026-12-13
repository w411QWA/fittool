use fittool_server::start_server;

#[tokio::main]
async fn main() {
    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3000);
    let host = std::env::var("HOST").unwrap_or_else(|_| "0.0.0.0".into());

    match start_server(&host, port).await {
        Ok((_actual_port, handle)) => {
            let _ = handle.await;
        }
        Err(err) => {
            eprintln!("[FitTool-Rust] 启动失败: {err}");
            std::process::exit(1);
        }
    }
}
