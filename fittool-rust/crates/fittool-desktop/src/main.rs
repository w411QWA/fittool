#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc;
use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Icon as TaoIcon, Window, WindowBuilder, WindowId};
use tray_icon::menu::{Menu, MenuEvent, MenuItem};
use tray_icon::{Icon as TrayIconImg, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use url::Url;
use wry::{WebView, WebViewBuilder};

const EMBEDDED_ICO: &[u8] = include_bytes!("../../../public/icon.ico");

#[derive(Debug, Clone)]
enum UserEvent {
    OpenUrl(String),
    TrayShowAll,
    TrayQuit,
}

#[derive(Debug, Clone)]
struct SecondarySpec {
    key: String,
    title: String,
    width: f64,
    height: f64,
    min_width: f64,
    min_height: f64,
    url: String,
    is_upload: bool,
}

enum RouteTarget {
    External(String),
    Main,
    Secondary(SecondarySpec),
}

fn classify_url(raw_url: &str, server_port: u16) -> RouteTarget {
    let base = format!("http://127.0.0.1:{server_port}/");
    let parsed = match Url::parse(raw_url).or_else(|_| Url::parse(&base).and_then(|b| b.join(raw_url))) {
        Ok(u) => u,
        Err(_) => return RouteTarget::External(raw_url.to_string()),
    };
    let host = parsed.host_str().unwrap_or("");
    let is_local = host == "127.0.0.1" || host == "localhost";
    let same_port = parsed.port().unwrap_or(server_port) == server_port;
    if !is_local || !same_port {
        return RouteTarget::External(parsed.to_string());
    }

    let pathname = parsed.path().trim_end_matches('/').to_lowercase();
    if pathname.is_empty() || pathname == "/index.html" {
        return RouteTarget::Main;
    }

    let spec = match pathname.as_str() {
        "/keep-upload.html" => SecondarySpec {
            key: "keep-upload".into(),
            title: "Keep 上传工具 · 迹步".into(),
            width: 1080.0,
            height: 740.0,
            min_width: 820.0,
            min_height: 580.0,
            url: parsed.to_string(),
            is_upload: true,
        },
        "/codoon-upload.html" => SecondarySpec {
            key: "codoon-upload".into(),
            title: "咕咚上传工具 · 迹步".into(),
            width: 1080.0,
            height: 740.0,
            min_width: 820.0,
            min_height: 580.0,
            url: parsed.to_string(),
            is_upload: true,
        },
        "/draw" => SecondarySpec {
            key: "draw".into(),
            title: "迹步 · 手机画线预览".into(),
            width: 440.0,
            height: 840.0,
            min_width: 375.0,
            min_height: 640.0,
            url: parsed.to_string(),
            is_upload: false,
        },
        "/m.html" => SecondarySpec {
            key: "mobile-keep".into(),
            title: "Keep 移动工具 · 迹步".into(),
            width: 440.0,
            height: 840.0,
            min_width: 375.0,
            min_height: 640.0,
            url: parsed.to_string(),
            is_upload: true,
        },
        "/phone-locate.html" => SecondarySpec {
            key: "phone-locate".into(),
            title: "手机定位协同 · 迹步".into(),
            width: 440.0,
            height: 760.0,
            min_width: 360.0,
            min_height: 560.0,
            url: parsed.to_string(),
            is_upload: false,
        },
        _ => SecondarySpec {
            key: pathname,
            title: "迹步 · PaceLab".into(),
            width: 1020.0,
            height: 720.0,
            min_width: 720.0,
            min_height: 520.0,
            url: parsed.to_string(),
            is_upload: false,
        },
    };
    RouteTarget::Secondary(spec)
}

fn load_icon_rgba() -> Option<(Vec<u8>, u32, u32)> {
    let img = image::load_from_memory(EMBEDDED_ICO).ok()?.to_rgba8();
    let (w, h) = img.dimensions();
    Some((img.into_raw(), w, h))
}

fn make_tao_icon() -> Option<TaoIcon> {
    let (rgba, w, h) = load_icon_rgba()?;
    TaoIcon::from_rgba(rgba, w, h).ok()
}

fn make_tray_icon_img() -> Option<TrayIconImg> {
    let (rgba, w, h) = load_icon_rgba()?;
    TrayIconImg::from_rgba(rgba, w, h).ok()
}

#[cfg(test)]
mod tests {
    use super::load_icon_rgba;

    #[test]
    fn embedded_ico_decodes_cleanly() {
        let (rgba, w, h) = load_icon_rgba().expect("embedded icon.ico must decode");
        assert!(w >= 16 && h >= 16);
        assert_eq!(rgba.len(), (w * h * 4) as usize);
    }
}

#[cfg(target_os = "windows")]
fn acquire_single_instance_or_focus() -> Option<isize> {
    use windows_sys::Win32::Foundation::{GetLastError, ERROR_ALREADY_EXISTS};
    use windows_sys::Win32::System::Threading::CreateMutexW;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        FindWindowW, SetForegroundWindow, ShowWindow, SW_RESTORE,
    };

    let name: Vec<u16> = "Global\\FitTool_Rust_Desktop_SingleInstance_v3\0"
        .encode_utf16()
        .collect();
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 1, name.as_ptr());
        if handle.is_null() {
            return None;
        }
        if GetLastError() == ERROR_ALREADY_EXISTS {
            let title: Vec<u16> = "迹步 · PaceLab\0".encode_utf16().collect();
            let hwnd = FindWindowW(std::ptr::null(), title.as_ptr());
            if !hwnd.is_null() {
                ShowWindow(hwnd, SW_RESTORE);
                SetForegroundWindow(hwnd);
            }
            return None;
        }
        Some(handle as isize)
    }
}

#[cfg(not(target_os = "windows"))]
fn acquire_single_instance_or_focus() -> Option<isize> {
    Some(1)
}

fn focus_window(win: &Window) {
    win.set_minimized(false);
    win.set_visible(true);
    win.set_focus();
}

fn build_webview(
    window: &Window,
    url: &str,
    proxy: EventLoopProxy<UserEvent>,
) -> wry::Result<WebView> {
    let downloads_dir = dirs::download_dir().unwrap_or_else(|| PathBuf::from("."));
    WebViewBuilder::new()
        .with_url(url)
        .with_new_window_req_handler(move |req_url| {
            let _ = proxy.send_event(UserEvent::OpenUrl(req_url));
            false
        })
        .with_download_started_handler(move |_url, dest| {
            let fname = dest
                .file_name()
                .map(|f| f.to_os_string())
                .unwrap_or_else(|| "PaceLab-export.fit".into());
            *dest = downloads_dir.join(fname);
            true
        })
        .build(window)
}

struct ManagedWindow {
    window: Window,
    webview: WebView,
    key: String,
    is_upload: bool,
    last_url: String,
}

fn create_tray(proxy: EventLoopProxy<UserEvent>) -> Option<TrayIcon> {
    let menu = Menu::new();
    let show_item = MenuItem::new("显示 迹步 · PaceLab", true, None);
    let quit_item = MenuItem::new("彻底退出 迹步 · PaceLab", true, None);
    let show_id = show_item.id().clone();
    let quit_id = quit_item.id().clone();
    let _ = menu.append(&show_item);
    let _ = menu.append(&quit_item);

    let icon = make_tray_icon_img()?;
    let tray = TrayIconBuilder::new()
        .with_menu(Box::new(menu))
        .with_tooltip("迹步 · PaceLab：上传工具仍在后台运行")
        .with_icon(icon)
        .build()
        .ok()?;

    let p_menu = proxy.clone();
    MenuEvent::set_event_handler(Some(move |ev: MenuEvent| {
        if ev.id == show_id {
            let _ = p_menu.send_event(UserEvent::TrayShowAll);
        } else if ev.id == quit_id {
            let _ = p_menu.send_event(UserEvent::TrayQuit);
        }
    }));

    let p_tray = proxy;
    TrayIconEvent::set_event_handler(Some(move |ev: TrayIconEvent| {
        if let TrayIconEvent::Click {
            button: MouseButton::Left,
            button_state: MouseButtonState::Up,
            ..
        }
        | TrayIconEvent::DoubleClick {
            button: MouseButton::Left,
            ..
        } = ev
        {
            let _ = p_tray.send_event(UserEvent::TrayShowAll);
        }
    }));

    Some(tray)
}

fn spawn_secondary_window(
    target: &EventLoopWindowTarget<UserEvent>,
    spec: &SecondarySpec,
    proxy: EventLoopProxy<UserEvent>,
) -> Option<ManagedWindow> {
    let mut wb = WindowBuilder::new()
        .with_title(&spec.title)
        .with_inner_size(LogicalSize::new(spec.width, spec.height))
        .with_min_inner_size(LogicalSize::new(spec.min_width, spec.min_height));
    if let Some(ic) = make_tao_icon() {
        wb = wb.with_window_icon(Some(ic));
    }
    let window = wb.build(target).ok()?;
    let webview = build_webview(&window, &spec.url, proxy).ok()?;
    Some(ManagedWindow {
        window,
        webview,
        key: spec.key.clone(),
        is_upload: spec.is_upload,
        last_url: spec.url.clone(),
    })
}

fn main() {
    // 1. Single-instance lock
    let _instance_guard = match acquire_single_instance_or_focus() {
        Some(h) => h,
        None => return,
    };

    // 2. Start embedded Rust Axum server in dedicated Tokio thread
    let (port_tx, port_rx) = mpsc::channel::<u16>();
    std::thread::spawn(move || {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("build tokio runtime");
        rt.block_on(async move {
            let preferred: u16 = std::env::var("PORT")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(3000);
            match fittool_server::start_server("0.0.0.0", preferred).await {
                Ok((port, handle)) => {
                    let _ = port_tx.send(port);
                    let _ = handle.await;
                }
                Err(err) => {
                    eprintln!("[FitTool-Desktop] 本地服务启动失败: {err}");
                    let _ = port_tx.send(0);
                }
            }
        });
    });

    let server_port = port_rx.recv().unwrap_or(0);
    if server_port == 0 {
        return;
    }

    // 3. Build native window & WebView2 event loop
    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    let mut main_wb = WindowBuilder::new()
        .with_title("迹步 · PaceLab")
        .with_inner_size(LogicalSize::new(1440.0, 900.0))
        .with_min_inner_size(LogicalSize::new(1000.0, 640.0));
    if let Some(ic) = make_tao_icon() {
        main_wb = main_wb.with_window_icon(Some(ic));
    }
    let main_window = main_wb.build(&event_loop).expect("create main window");
    let main_id = main_window.id();
    let main_url = format!("http://127.0.0.1:{server_port}/");
    let _main_webview =
        build_webview(&main_window, &main_url, proxy.clone()).expect("create main webview");

    let mut main_visible = true;
    let mut tray: Option<TrayIcon> = None;
    let mut children: HashMap<WindowId, ManagedWindow> = HashMap::new();
    let mut key_to_id: HashMap<String, WindowId> = HashMap::new();

    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;

        match event {
            Event::UserEvent(UserEvent::OpenUrl(raw_url)) => {
                match classify_url(&raw_url, server_port) {
                    RouteTarget::External(u) => {
                        if u.starts_with("http://") || u.starts_with("https://") {
                            let _ = open::that(u);
                        }
                    }
                    RouteTarget::Main => {
                        focus_window(&main_window);
                        main_visible = true;
                    }
                    RouteTarget::Secondary(spec) => {
                        if let Some(&wid) = key_to_id.get(&spec.key) {
                            if let Some(child) = children.get_mut(&wid) {
                                focus_window(&child.window);
                                if let (Ok(cur), Ok(next)) =
                                    (Url::parse(&child.last_url), Url::parse(&spec.url))
                                {
                                    if next.query().is_some() && cur.query() != next.query() {
                                        let _ = child.webview.load_url(&spec.url);
                                        child.last_url = spec.url.clone();
                                    }
                                }
                                return;
                            }
                        }
                        if let Some(child) = spawn_secondary_window(target, &spec, proxy.clone()) {
                            let wid = child.window.id();
                            key_to_id.insert(spec.key.clone(), wid);
                            children.insert(wid, child);
                        }
                    }
                }
            }
            Event::UserEvent(UserEvent::TrayShowAll) => {
                focus_window(&main_window);
                main_visible = true;
                for child in children.values() {
                    focus_window(&child.window);
                }
            }
            Event::UserEvent(UserEvent::TrayQuit) => {
                tray = None;
                children.clear();
                *control_flow = ControlFlow::Exit;
            }
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested,
                ..
            } => {
                if window_id == main_id {
                    let has_upload = children.values().any(|c| c.is_upload);
                    if has_upload {
                        if tray.is_none() {
                            tray = create_tray(proxy.clone());
                        }
                        main_window.set_visible(false);
                        main_visible = false;
                    } else {
                        tray = None;
                        children.clear();
                        *control_flow = ControlFlow::Exit;
                    }
                } else if let Some(removed) = children.remove(&window_id) {
                    key_to_id.remove(&removed.key);
                    let has_upload = children.values().any(|c| c.is_upload);
                    if !main_visible && !has_upload {
                        focus_window(&main_window);
                        main_visible = true;
                        tray = None;
                    }
                }
            }
            _ => {}
        }
    });
}
