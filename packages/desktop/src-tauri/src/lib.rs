#[cfg(target_os = "android")]
mod android_service;
mod service;

use service::ServiceProcess;
use std::{
    path::PathBuf,
    process::Stdio,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};
#[cfg(desktop)]
use tauri::ipc::CapabilityBuilder;
#[cfg(desktop)]
use tauri::WindowEvent;
#[cfg(desktop)]
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Default)]
struct ServiceState {
    process: Mutex<Option<ServiceProcess>>,
    stopping: AtomicBool,
}

#[cfg(desktop)]
fn titlebar_script(origin: &str) -> String {
    let css = include_str!("../../ui/titlebar.css");
    let js = include_str!("../../ui/titlebar.js");
    format!(
        "if(location.origin === {}) {{ const mount = () => {{ const style=document.createElement('style'); style.textContent={}; document.head.appendChild(style); {} }}; if(document.readyState==='loading') document.addEventListener('DOMContentLoaded',mount,{{once:true}}); else mount(); }}",
        serde_json::to_string(origin).unwrap(),
        serde_json::to_string(css).unwrap(),
        js,
    )
}

struct ServiceLaunch {
    node: PathBuf,
    host: PathBuf,
    data_dir: PathBuf,
    environment: Vec<(&'static str, PathBuf)>,
    stderr: Stdio,
    log: Option<PathBuf>,
}

#[cfg(target_os = "android")]
fn service_launch(app: &tauri::AppHandle) -> Result<ServiceLaunch, String> {
    let prepared = android_service::prepare(app)?;
    let log = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&prepared.log)
        .map_err(|_| "无法创建 Android 服务日志")?;
    let library = prepared
        .node
        .parent()
        .ok_or("Node 运行时路径无效")?
        .to_path_buf();
    Ok(ServiceLaunch {
        node: prepared.node,
        host: prepared.host,
        data_dir: prepared.data_dir,
        environment: vec![
            ("LD_LIBRARY_PATH", library),
            ("SSL_CERT_FILE", prepared.certificate),
            ("HOME", prepared.home),
            ("TMPDIR", prepared.tmp),
        ],
        stderr: Stdio::from(log),
        log: Some(prepared.log),
    })
}

#[cfg(not(target_os = "android"))]
fn service_launch(app: &tauri::AppHandle) -> Result<ServiceLaunch, String> {
    let resources = if cfg!(debug_assertions) {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources")
    } else {
        app.path().resource_dir().map_err(|_| "无法定位安装资源")?
    };
    let node = std::env::var_os("OFM_NODE_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            resources
                .join("runtime")
                .join(if cfg!(windows) { "node.exe" } else { "node" })
        });
    let host = resources.join("service/packages/desktop/service-host.mjs");
    if !node.is_file() {
        return Err("安装资源不完整，请重新安装桌面程序".into());
    }
    if !host.is_file() {
        return Err("安装资源不完整，请重新安装桌面程序".into());
    }
    let data_dir = std::env::var_os("OFM_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".our-free-model")))
        .ok_or("无法确定服务数据目录")?;
    Ok(ServiceLaunch {
        node,
        host,
        data_dir,
        environment: Vec::new(),
        stderr: Stdio::null(),
        log: None,
    })
}

fn diagnostics(log: &Option<PathBuf>) -> Option<String> {
    let bytes = std::fs::read(log.as_ref()?).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let tail = if text.len() > 1800 {
        let start = text.len() - 1800;
        let start = text
            .char_indices()
            .find(|(index, _)| *index >= start)
            .map(|(index, _)| index)
            .unwrap_or(text.len());
        &text[start..]
    } else {
        text
    };
    Some(tail.to_owned())
}

fn start_service(app: &tauri::AppHandle) -> Result<String, String> {
    let ServiceLaunch {
        node,
        host,
        data_dir,
        environment,
        stderr,
        log,
    } = service_launch(app)?;
    let state = app.state::<ServiceState>();
    // 与退出共用锁：退出必须等正在启动的子进程完成交接后再清理。
    let mut guard = state.process.lock().map_err(|_| "服务状态不可用")?;
    if state.stopping.load(Ordering::SeqCst) {
        return Err("应用正在退出".into());
    }
    let process = ServiceProcess::start_with(&node, &host, &data_dir, stderr, |command| {
        for (key, value) in &environment {
            command.env(key, value);
        }
    })
    .map_err(|error| match diagnostics(&log) {
        Some(tail) => format!("{error}\n\n服务日志：\n{tail}"),
        None => error,
    })?;
    if state.stopping.load(Ordering::SeqCst) {
        return Err("应用正在退出".into());
    }
    let address = process.management_url.clone();
    *guard = Some(process);
    Ok(address)
}

fn stop_service(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<ServiceState>() {
        if let Ok(mut guard) = state.process.lock() {
            if let Some(mut process) = guard.take() {
                process.stop();
            }
        }
    }
}

#[cfg(mobile)]
fn show_main(app: &tauri::AppHandle, address: &str) -> tauri::Result<()> {
    let url: tauri::Url = address.parse().expect("服务握手已校验 URL");
    // 移动端每个 Activity 只有一个 webview，复用启动页窗口导航到服务地址。
    let window = app
        .get_webview_window("main")
        .ok_or(tauri::Error::WindowNotFound)?;
    window.navigate(url)
}

#[cfg(desktop)]
fn show_main(app: &tauri::AppHandle, address: &str) -> tauri::Result<()> {
    let url: tauri::Url = address.parse().expect("服务握手已校验 URL");
    let origin = url.origin().ascii_serialization();
    let mut capability = CapabilityBuilder::new("desktop-service-window")
        .window("main")
        .local(false)
        .remote(format!("{origin}/*"));
    for permission in [
        "core:window:allow-minimize",
        "core:window:allow-maximize",
        "core:window:allow-unmaximize",
        "core:window:allow-is-maximized",
        "core:window:allow-hide",
        "core:window:allow-start-dragging",
    ] {
        capability = capability.permission(permission);
    }
    app.add_capability(capability)?;
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Our Free Model")
        .inner_size(1280.0, 800.0)
        .min_inner_size(960.0, 600.0)
        .center()
        .decorations(false)
        .initialization_script(titlebar_script(&origin))
        .on_navigation(move |url| url.origin().ascii_serialization() == origin)
        .build()?;
    Ok(())
}

#[cfg(mobile)]
fn show_mobile_error(app: &tauri::AppHandle, message: &str) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let Ok(base) = window.url() else { return };
    let Ok(mut target) = base.join("error.html") else {
        return;
    };
    target.set_fragment(Some(message));
    let _ = window.navigate(target);
}

#[cfg(desktop)]
fn show_existing(app: &tauri::AppHandle) {
    if let Some(window) = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window("splash"))
    {
        #[cfg(desktop)]
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    // 单实例插件在 Android 上为空实现，桌面端之外不注册。
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        show_existing(app)
    }));
    builder
        .setup(|app| {
            app.manage(ServiceState::default());
            #[cfg(desktop)]
            {
            let splash = WebviewWindowBuilder::new(app, "splash", WebviewUrl::App("splash.html".into()))
                .title("Our Free Model").inner_size(400.0, 300.0).resizable(false)
                .always_on_top(true).skip_taskbar(true).center().decorations(false);
            splash.build()?;
            let show = MenuItem::with_id(app, "show", "打开面板", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().expect("已配置应用图标").clone())
                .menu(&menu).tooltip("Our Free Model")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_existing(app), "quit" => app.exit(0), _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        if let Some(window) = tray.app_handle().get_webview_window("main") {
                            if window.is_visible().unwrap_or(false) { let _ = window.hide(); }
                            else { show_existing(tray.app_handle()); }
                        }
                    }
                }).build(app)?;
            }
            #[cfg(mobile)]
            {
            // 移动端每次 Activity 只能挂一个 webview：先用主窗口显示启动页，
            // 服务就绪后 show_main 会把同一个窗口导航到管理页。
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("splash.html".into()))
                .title("Our Free Model")
                .build()?;
            }
            // 后端握手放在后台，让启动窗口能继续绘制。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let result = start_service(&handle);
                let window_handle = handle.clone();
                // 在主线程串行处理窗口创建和退出，防止退出后重新创建窗口。
                let _ = handle.run_on_main_thread(move || {
                let handle = window_handle;
                if handle.state::<ServiceState>().stopping.load(Ordering::SeqCst) { return; }
                let result = result.and_then(|address| show_main(&handle, &address).map_err(|_| "无法打开管理窗口".into()));
                if let Err(message) = result {
                    stop_service(&handle);
                    #[cfg(desktop)]
                    {
                    let message = serde_json::to_string(&message).unwrap();
                    let error = WebviewWindowBuilder::new(&handle, "main", WebviewUrl::App("error.html".into()))
                        .title("Our Free Model — 启动失败").inner_size(620.0, 300.0)
                        .center();
                    let _ = error
                        .initialization_script(format!("document.addEventListener('DOMContentLoaded',()=>{{document.getElementById('reason').textContent={message};}})"))
                        .build();
                    }
                    #[cfg(mobile)]
                    show_mobile_error(&handle, &message);
                }
                #[cfg(desktop)]
                if let Some(splash) = handle.get_webview_window("splash") { let _ = splash.close(); }
                });
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(desktop)]
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" { api.prevent_close(); let _ = window.hide(); }
            }
            #[cfg(mobile)]
            let _ = (window, event);
        })
        .build(tauri::generate_context!()).expect("无法构建桌面应用")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit) {
                app.state::<ServiceState>().stopping.store(true, Ordering::SeqCst);
                stop_service(app);
            }
        });
}
