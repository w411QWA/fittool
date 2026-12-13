use serde::Deserialize;
use std::path::{Path, PathBuf};

pub const DEFAULT_TIANDITU_KEY: &str = "41687b357b8bc0819b20475a76adf150";

#[derive(Debug, Clone, Deserialize)]
pub struct Campus {
    pub name: String,
    pub lat: f64,
    pub lng: f64,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct AppConfigFile {
    #[serde(default)]
    campuses: Vec<Campus>,
}

#[derive(Debug, Clone)]
pub struct ServerConfig {
    pub data_dir: PathBuf,
    pub tile_cache_dir: PathBuf,
    pub keep_template_dir: PathBuf,
    pub codoon_auth_file: PathBuf,
    pub ui_bg_dir: PathBuf,
    pub tianditu_key: String,
    pub cloud_only: bool,
    pub save_keep_token_desktop: bool,
    pub campuses: Vec<Campus>,
    pub http_port: u16,
}

impl ServerConfig {
    pub fn load(http_port: u16) -> Self {
        let data_dir = std::env::var("FIT_DATA_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                dirs::data_dir()
                    .map(|d| d.join("FitTool"))
                    .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
            });
        let _ = std::fs::create_dir_all(&data_dir);

        let tile_cache_dir = data_dir.join("tile-cache");
        let keep_template_dir = std::env::var("KEEP_TEMPLATE_DIR")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("keep-templates"));
        let _ = std::fs::create_dir_all(&keep_template_dir);

        let codoon_auth_file = data_dir.join("codoon-auth.json");
        let ui_bg_dir = data_dir.join("userbg");
        let tianditu_key = std::env::var("TIANDITU_KEY")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_TIANDITU_KEY.to_string());
        let cloud_only = std::env::var("FIT_CLOUD_ONLY").ok().as_deref() == Some("1");
        // Security hardening: default OFF unless user explicitly opts in via FIT_SAVE_TOKEN_DESKTOP=1
        let save_keep_token_desktop =
            std::env::var("FIT_SAVE_TOKEN_DESKTOP").ok().as_deref() == Some("1");

        let campuses = load_campuses(&data_dir);

        Self {
            data_dir,
            tile_cache_dir,
            keep_template_dir,
            codoon_auth_file,
            ui_bg_dir,
            tianditu_key,
            cloud_only,
            save_keep_token_desktop,
            campuses,
            http_port,
        }
    }
}

pub fn desktop_dir() -> PathBuf {
    if let Some(d) = dirs::desktop_dir() {
        if d.is_dir() {
            return d;
        }
    }
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("."));
    for rel in [
        PathBuf::from("Desktop"),
        PathBuf::from("OneDrive").join("Desktop"),
        PathBuf::from("OneDrive").join("桌面"),
        PathBuf::from("桌面"),
    ] {
        let p = home.join(rel);
        if p.is_dir() {
            return p;
        }
    }
    home.join("Desktop")
}

fn load_campuses(data_dir: &Path) -> Vec<Campus> {
    let candidates = [
        data_dir.join("config.json"),
        PathBuf::from("config.json"),
    ];
    for p in candidates {
        if let Ok(raw) = std::fs::read_to_string(&p) {
            let clean = raw.trim_start_matches('\u{feff}');
            if let Ok(cfg) = serde_json::from_str::<AppConfigFile>(clean) {
                return cfg.campuses;
            }
        }
    }
    Vec::new()
}
