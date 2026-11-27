mod external;
mod service;
mod update;

use service::ServiceProcess;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Mutex,
};
use std::time::Duration;
use tauri::{
    ipc::CapabilityBuilder,
    menu::{CheckMenuItem, IsMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent, Wry,
};

/// Bounded retries for the panel rebuild: a destroyed label stays registered
/// until the event loop delivers its `Destroyed` event.
const PANEL_REBUILD_ATTEMPTS: u32 = 100;

#[derive(Default)]
struct ServiceState {
    process: Mutex<Option<ServiceProcess>>,
    stopping: AtomicBool,
    updating: AtomicBool,
    reopening: AtomicBool,
    /// 轻量模式：用户要求只保留托盘与服务，不保留 WebView2。
    lightweight: AtomicBool,
    lightweight_item: Mutex<Option<CheckMenuItem<Wry>>>,
    /// 已授权的面板 origin，重建窗口时避免重复累积运行时 ACL 条目。
    panel_origin: Mutex<Option<String>>,
}

#[tauri::command]
async fn install_desktop_update(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    if !cfg!(windows) { return Err("当前仅支持 Windows 桌面安装更新".into()); }
    let data_dir = {
        let state = app.state::<ServiceState>();
        let guard = state.process.lock().map_err(|_| "服务状态不可用")?;
        let process = guard.as_ref().ok_or("桌面服务未启动")?;
        let expected: tauri::Url = process.management_url.parse().map_err(|_| "管理地址无效")?;
        let actual = window.url().map_err(|_| "无法确认调用窗口")?;
        if window.label() != "main" || actual.origin() != expected.origin() { return Err("仅允许当前桌面管理窗口安装更新".into()); }
        process.data_dir().to_owned()
    };
    if app.state::<ServiceState>().updating.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() { return Err("安装交接已在进行".into()); }
    let owned = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let verified = update::prepare(&data_dir, env!("CARGO_PKG_VERSION"))?;
        stop_service(&owned);
        if let Err(error) = update::handoff(verified) {
            if let Ok(address) = start_service(&owned) {
                if let Some(window) = owned.get_webview_window("main") {
                    if let Ok(url) = address.parse() { let _ = window.navigate(url); }
                }
            }
            return Err(error);
        }
        owned.exit(0);
        Ok(())
    }).await.unwrap_or_else(|_| Err("安装交接任务未完成".to_string()));
    if result.is_err() { app.state::<ServiceState>().updating.store(false, Ordering::SeqCst); }
    result
}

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

fn start_service(app: &tauri::AppHandle) -> Result<String, String> {
    let resources = if cfg!(debug_assertions) {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources")
    } else {
        app.path().resource_dir().map_err(|_| "无法定位安装资源")?
    };
    let node = if cfg!(target_os = "windows") {
        resources.join("runtime/node.exe")
    } else {
        resources.join("runtime/node")
    };
    let host = resources.join("service/packages/desktop/service-host.mjs");
    if !node.is_file() || !host.is_file() {
        return Err("安装资源不完整，请重新安装桌面程序".into());
    }
    let data_dir = std::env::var_os("OFM_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".our-free-model")))
        .ok_or("无法确定服务数据目录")?;
    let state = app.state::<ServiceState>();
    // 与退出共用锁：退出必须等正在启动的子进程完成交接后再清理。
    let mut guard = state.process.lock().map_err(|_| "服务状态不可用")?;
    if state.stopping.load(Ordering::SeqCst) {
        return Err("应用正在退出".into());
    }
    let process = ServiceProcess::start(&node, &host, &data_dir)?;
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

/// Fit the main window into the monitor's work area at the current scale.
///
/// The builder's sizes are logical pixels, while `work_area` is physical. At
/// 150–200% scaling a 1280×800 window can be taller than a 1920×1200 screen
/// once the taskbar is removed; `center()` then places the bottom under the
/// taskbar and the sidebar footer is cut off (issue #766). Clamp both the
/// initial size and the minimum to the logical work area so the window can
/// always fit.
fn fit_window_to_work_area(
    work: (u32, u32),
    scale: f64,
    desired: (f64, f64),
    minimum: (f64, f64),
) -> ((f64, f64), (f64, f64)) {
    let scale = if scale.is_finite() && scale > 0.0 { scale } else { 1.0 };
    let work_width = (work.0 as f64 / scale).max(1.0);
    let work_height = (work.1 as f64 / scale).max(1.0);
    let min_width = minimum.0.min(work_width);
    let min_height = minimum.1.min(work_height);
    let width = desired.0.min(work_width).max(min_width);
    let height = desired.1.min(work_height).max(min_height);
    ((width, height), (min_width, min_height))
}

/// Hide or show the WebView2 child together with the window.
///
/// `WebviewWindow::hide()` only hides the native window; the WebView2
/// controller keeps `IsVisible(true)` and keeps compositing the page's
/// infinite CSS animations (issue #804). `Webview::hide()` reaches
/// `ICoreWebView2Controller::SetIsVisible(false)` through wry, so the GPU
/// process can go idle while the app stays in the tray.
fn set_main_webview_visible(app: &tauri::AppHandle, visible: bool) {
    if let Some(window) = app.get_webview_window("main") {
        let webview = window.as_ref();
        let _ = if visible { webview.show() } else { webview.hide() };
    }
}

fn show_main(app: &tauri::AppHandle, address: &str) -> tauri::Result<()> {
    let url: tauri::Url = address.parse().expect("服务握手已校验 URL");
    let origin = url.origin().ascii_serialization();
    // 重建窗口时同一 origin 已经授权过：重复 add_capability 会不断累积 ACL
    // 条目（运行时按 identifier 追加），因此只在新 origin 或首次创建时注册。
    let mut known_origin = None;
    if let Some(state) = app.try_state::<ServiceState>() {
        if let Ok(known) = state.panel_origin.lock() {
            known_origin = known.clone();
        }
    }
    if known_origin.as_deref() != Some(origin.as_str()) {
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
            "core:window:allow-close",
            "core:window:allow-start-dragging",
            "allow-install-desktop-update",
            "allow-enter-lightweight-mode",
        ] {
            capability = capability.permission(permission);
        }
        app.add_capability(capability)?;
        // 只有注册成功才记下 origin：失败时下次仍会重新授权。
        if let Some(state) = app.try_state::<ServiceState>() {
            if let Ok(mut known) = state.panel_origin.lock() {
                *known = Some(origin.clone());
            }
        }
    }
    let ((width, height), (min_width, min_height)) = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|monitor| {
            let work = monitor.work_area().size;
            fit_window_to_work_area(
                (work.width, work.height),
                monitor.scale_factor(),
                (1280.0, 800.0),
                (960.0, 560.0),
            )
        })
        .unwrap_or(((1280.0, 800.0), (960.0, 560.0)));
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Our Free Model")
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .prevent_overflow()
        .center()
        .decorations(false)
        .initialization_script(titlebar_script(&origin))
        .on_navigation(move |url| {
            if url.origin().ascii_serialization() == origin { return true; }
            if let Err(message) = external::open_external(url) { eprintln!("{message}"); }
            false
        })
        .on_new_window(|url, _| {
            if let Err(message) = external::open_external(&url) { eprintln!("{message}"); }
            tauri::webview::NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

/// Whether an `ExitRequested` from the runtime must be blocked.
///
/// Destroying the only window makes tao request an exit with `code == None`,
/// which would end the shell while the user asked for lightweight mode. A real
/// quit always carries a code: the tray menu and the desktop-update handoff
/// both call `AppHandle::exit`.
fn keep_running_on_exit_request(code: Option<i32>, lightweight: bool) -> bool {
    code.is_none() && lightweight
}

fn set_lightweight_item(app: &tauri::AppHandle, checked: bool) {
    if let Some(state) = app.try_state::<ServiceState>() {
        if let Ok(item) = state.lightweight_item.lock() {
            if let Some(item) = item.as_ref() {
                let _ = item.set_checked(checked);
            }
        }
    }
}

/// Ask the tray checkmark to follow whatever set lightweight mode.
fn set_lightweight(app: &tauri::AppHandle, lightweight: bool) {
    // 状态读取与托盘改动分开：状态表的借用不跨越对托盘项的加锁。
    let changed = {
        let state = app.state::<ServiceState>();
        if state.stopping.load(Ordering::SeqCst) || state.updating.load(Ordering::SeqCst) {
            return;
        }
        state.lightweight.swap(lightweight, Ordering::SeqCst) != lightweight
    };
    if changed {
        set_lightweight_item(app, lightweight);
    }
}

// Native tray/second-instance action only. No webview command or event can
// request a new login capability, including a same-origin or sandboxed frame.
fn refresh_management_login(app: &tauri::AppHandle) {
    let state = app.state::<ServiceState>();
    if state.stopping.load(Ordering::SeqCst) || state.updating.load(Ordering::SeqCst)
        || state.reopening.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err()
    {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let result = (|| {
            let state = handle.state::<ServiceState>();
            let mut guard = state.process.lock().map_err(|_| "Desktop service state is unavailable")?;
            if state.stopping.load(Ordering::SeqCst) || state.updating.load(Ordering::SeqCst) {
                return Err("Desktop service is stopping".to_string());
            }
            guard.as_mut().ok_or("Desktop service has not started")?.bootstrap()
        })();
        match result {
            Ok(address) => {
                let window_handle = handle.clone();
                let scheduled = handle.run_on_main_thread(move || {
                    let state = window_handle.state::<ServiceState>();
                    if !state.stopping.load(Ordering::SeqCst) && !state.updating.load(Ordering::SeqCst) {
                        if let Some(window) = window_handle.get_webview_window("main") {
                            if let Ok(url) = address.parse() { let _ = window.navigate(url); }
                        }
                    }
                    state.reopening.store(false, Ordering::SeqCst);
                });
                if scheduled.is_err() {
                    handle.state::<ServiceState>().reopening.store(false, Ordering::SeqCst);
                }
            }
            Err(message) => {
                eprintln!("{message}");
                handle.state::<ServiceState>().reopening.store(false, Ordering::SeqCst);
            }
        }
    });
}

fn show_existing(app: &tauri::AppHandle) {
    // 先读完标志并释放状态表，再进入可能再次访问状态表的路径。
    let lightweight = { app.state::<ServiceState>().lightweight.load(Ordering::SeqCst) };
    // 轻量模式下点托盘或再次启动程序都表示「要面板」：重建（或在销毁生效前
    // 直接取消销毁），而不是只把一个即将被销毁的窗口显示出来。
    if lightweight {
        reopen_main(app);
        return;
    }
    if let Some(window) = app
        .get_webview_window("main")
        .or_else(|| app.get_webview_window("splash"))
    {
        let _ = window.unminimize();
        let _ = window.show();
        set_main_webview_visible(app, true);
        let _ = window.set_focus();
        if window.label() == "main" { refresh_management_login(app); }
        return;
    }
    // 面板已因轻量模式销毁，但没有勾选标记（例如启动期间退出到托盘）。
    reopen_main(app);
}

/// Rebuild the panel after lightweight mode destroyed it.
///
/// The one-time login address is consumed by the first exchange, so a reopened
/// panel needs a fresh `bootstrap` over the private parent pipe. The destroyed
/// label keeps its slot until the event loop delivers `Destroyed`, so the build
/// is retried instead of racing the removal.
fn reopen_main(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        // 面板还在（轻量模式的销毁尚未生效，或刚被取消）：先撤掉轻量标记，
        // 让待执行的销毁放弃，再把窗口带到前台。
        set_lightweight(app, false);
        let _ = window.unminimize();
        let _ = window.show();
        set_main_webview_visible(app, true);
        let _ = window.set_focus();
        refresh_management_login(app);
        return;
    }
    let busy = {
        let state = app.state::<ServiceState>();
        if state.stopping.load(Ordering::SeqCst) || state.updating.load(Ordering::SeqCst) {
            return;
        }
        state.reopening.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err()
    };
    if busy {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        let bootstrapped = (|| {
            let state = handle.state::<ServiceState>();
            let mut guard = state.process.lock().map_err(|_| "Desktop service state is unavailable")?;
            if state.stopping.load(Ordering::SeqCst) || state.updating.load(Ordering::SeqCst) {
                return Err("Desktop service is stopping".to_string());
            }
            guard.as_mut().ok_or("Desktop service has not started")?.bootstrap()
        })();
        let rebuilt = bootstrapped.and_then(|address| {
            for _ in 0..PANEL_REBUILD_ATTEMPTS {
                // The destroyed label lingers until its Destroyed event lands.
                if handle.get_webview_window("main").is_some() {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                }
                let worker = handle.clone();
                let url = address.clone();
                let (sender, receiver) = std::sync::mpsc::channel();
                if handle
                    .run_on_main_thread(move || {
                        let _ = sender.send(show_main(&worker, &url).map_err(|_| "无法打开管理窗口".to_string()));
                    })
                    .is_err()
                {
                    break;
                }
                match receiver.recv_timeout(Duration::from_secs(10)) {
                    Ok(Ok(())) => return Ok(()),
                    Ok(Err(_)) => std::thread::sleep(Duration::from_millis(20)),
                    Err(_) => break,
                }
            }
            Err("无法打开管理窗口".to_string())
        });
        match rebuilt {
            Ok(()) => set_lightweight(&handle, false),
            // 重建失败时保持轻量模式：托盘勾选退回「已勾选」，用户可再试一次。
            Err(message) => {
                set_lightweight_item(&handle, true);
                eprintln!("{message}");
            }
        }
        handle.state::<ServiceState>().reopening.store(false, Ordering::SeqCst);
    });
}

/// Drop the panel so WebView2 is released while the service stays in the tray.
fn enter_lightweight(app: &tauri::AppHandle) {
    set_lightweight(app, true);
    let handle = app.clone();
    // 不在 IPC 或菜单回调栈里直接销毁窗口：那会重入本次事件分发，
    // 还会打断尚未发出的 IPC 响应。交给主线程在本次分发结束后处理。
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(50));
        let worker = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            // 期间用户可能已经从托盘点开面板：那时必须放弃销毁，否则
            // 刚恢复的窗口会被这次延迟销毁带走。
            let still_lightweight = { worker.state::<ServiceState>().lightweight.load(Ordering::SeqCst) };
            if !still_lightweight {
                return;
            }
            if let Some(window) = worker.get_webview_window("main") {
                // `destroy` skips CloseRequested, so the tray-hide handler is
                // not involved; the freed WebView2 is what the mode is after.
                let _ = window.destroy();
            }
        });
    });
}

fn handle_lightweight_menu(app: &tauri::AppHandle) {
    // CheckMenuItem 是翻转式勾选：平台刚把勾选状态改掉，因此以桌面壳的
    // 权威标志决定动作。最终勾选状态由动作的真实结果写回：重建成功才取消勾选，
    // 重建失败时保持勾选，让用户知道服务仍在轻量模式。
    let lightweight = { app.state::<ServiceState>().lightweight.load(Ordering::SeqCst) };
    if lightweight {
        reopen_main(app);
    } else {
        enter_lightweight(app);
    }
}

/// Native-only command: the capability is bound to the panel window and origin.
#[tauri::command]
fn enter_lightweight_mode(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    {
        let state = app.state::<ServiceState>();
        let guard = state.process.lock().map_err(|_| "服务状态不可用")?;
        let process = guard.as_ref().ok_or("桌面服务未启动")?;
        let expected: tauri::Url = process.management_url.parse().map_err(|_| "管理地址无效")?;
        let actual = window.url().map_err(|_| "无法确认调用窗口")?;
        if window.label() != "main" || actual.origin() != expected.origin() {
            return Err("仅允许当前桌面管理窗口切换轻量模式".into());
        }
    }
    let leaving = {
        let state = app.state::<ServiceState>();
        state.stopping.load(Ordering::SeqCst) || state.updating.load(Ordering::SeqCst)
    };
    if leaving {
        return Err("应用正在退出".into());
    }
    enter_lightweight(&app);
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![install_desktop_update, enter_lightweight_mode])
        .plugin(tauri_plugin_single_instance::init(|app, _, _| show_existing(app)))
        .setup(|app| {
            app.manage(ServiceState::default());
            WebviewWindowBuilder::new(app, "splash", WebviewUrl::App("splash.html".into()))
                .title("Our Free Model").inner_size(400.0, 300.0).center()
                .resizable(false).decorations(false).always_on_top(true).skip_taskbar(true)
                .build()?;
            let show = MenuItem::with_id(app, "show", "打开面板", true, None::<&str>)?;
            let lightweight = CheckMenuItem::with_id(app, "lightweight", "轻量模式", true, false, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            // 普通菜单项与勾选项类型不同，需要统一成同一种 trait object。
            let items: [&dyn IsMenuItem<Wry>; 3] = [&show, &lightweight, &quit];
            let menu = Menu::with_items(app, &items)?;
            if let Ok(mut item) = app.state::<ServiceState>().lightweight_item.lock() {
                *item = Some(lightweight.clone());
            }
            TrayIconBuilder::new()
                .icon(app.default_window_icon().expect("已配置应用图标").clone())
                .menu(&menu).tooltip("Our Free Model")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_existing(app), "quit" => app.exit(0),
                    "lightweight" => handle_lightweight_menu(app), _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        let app = tray.app_handle();
                        match app.get_webview_window("main") {
                            Some(window) if window.is_visible().unwrap_or(false) => {
                                set_main_webview_visible(app, false);
                                let _ = window.hide();
                            }
                            _ => show_existing(app),
                        }
                    }
                }).build(app)?;
            // 后端握手放在后台，让启动窗口能继续绘制。
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                let result = start_service(&handle);
                let window_handle = handle.clone();
                // 在主线程串行处理窗口创建和退出，防止退出后重新创建窗口。
                let _ = handle.run_on_main_thread(move || {
                let handle = window_handle;
                if handle.state::<ServiceState>().stopping.load(Ordering::SeqCst) { return; }
                // 启动期间从托盘勾选轻量模式时，只保留服务与托盘。
                let lightweight = handle.state::<ServiceState>().lightweight.load(Ordering::SeqCst);
                let result = result.and_then(|address| {
                    if lightweight { return Ok(()); }
                    show_main(&handle, &address).map_err(|_| "无法打开管理窗口".into())
                });
                if let Err(message) = result {
                    stop_service(&handle);
                    let message = serde_json::to_string(&message).unwrap();
                    let _ = WebviewWindowBuilder::new(&handle, "main", WebviewUrl::App("error.html".into()))
                        .title("Our Free Model — 启动失败").inner_size(620.0, 300.0).center()
                        .initialization_script(format!("document.addEventListener('DOMContentLoaded',()=>{{document.getElementById('reason').textContent={message};}})"))
                        .build();
                }
                if let Some(splash) = handle.get_webview_window("splash") { let _ = splash.close(); }
                });
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    set_main_webview_visible(window.app_handle(), false);
                    let _ = window.hide();
                }
            }
        })
        .build(tauri::generate_context!()).expect("无法构建桌面应用")
        .run(|app, event| match event {
            // 销毁轻量模式下的唯一窗口会让 tao 请求无退出码的 ExitRequested；
            // 那里必须阻止退出，否则托盘与服务会一起消失。
            tauri::RunEvent::ExitRequested { code, api, .. } => {
                let lightweight = app.state::<ServiceState>().lightweight.load(Ordering::SeqCst);
                if keep_running_on_exit_request(code, lightweight) {
                    api.prevent_exit();
                    return;
                }
                app.state::<ServiceState>().stopping.store(true, Ordering::SeqCst);
                stop_service(app);
            }
            tauri::RunEvent::Exit => {
                app.state::<ServiceState>().stopping.store(true, Ordering::SeqCst);
                stop_service(app);
            }
            _ => {}
        });
}

#[cfg(test)]
mod tests {
    use super::{fit_window_to_work_area, keep_running_on_exit_request};

    fn close(actual: (f64, f64), expected: (f64, f64)) {
        assert!((actual.0 - expected.0).abs() < 0.001, "{actual:?} != {expected:?}");
        assert!((actual.1 - expected.1).abs() < 0.001, "{actual:?} != {expected:?}");
    }

    #[test]
    fn a_destroyed_last_window_only_keeps_the_shell_alive_in_lightweight_mode() {
        assert!(keep_running_on_exit_request(None, true));
        assert!(!keep_running_on_exit_request(None, false));
    }

    #[test]
    fn an_explicit_quit_always_exits() {
        // Tray "quit" and the update handoff both call AppHandle::exit, which
        // carries a code; suppressing those would strand the process.
        assert!(!keep_running_on_exit_request(Some(0), true));
        assert!(!keep_running_on_exit_request(Some(0), false));
    }

    #[test]
    fn a_1920x1200_screen_at_200_percent_fits_above_the_taskbar() {
        let (inner, minimum) = fit_window_to_work_area(
            (1920, 1152), 2.0, (1280.0, 800.0), (960.0, 560.0),
        );
        close(inner, (960.0, 576.0));
        close(minimum, (960.0, 560.0));
    }

    #[test]
    fn a_1920x1200_screen_at_150_percent_uses_the_full_width() {
        let (inner, minimum) = fit_window_to_work_area(
            (1920, 1152), 1.5, (1280.0, 800.0), (960.0, 560.0),
        );
        close(inner, (1280.0, 768.0));
        close(minimum, (960.0, 560.0));
    }

    #[test]
    fn a_small_screen_shrinks_both_the_window_and_the_minimum() {
        let (inner, minimum) = fit_window_to_work_area(
            (1024, 560), 1.0, (1280.0, 800.0), (960.0, 560.0),
        );
        close(inner, (1024.0, 560.0));
        close(minimum, (960.0, 560.0));
        let (inner, minimum) = fit_window_to_work_area(
            (800, 560), 1.0, (1280.0, 800.0), (960.0, 560.0),
        );
        close(inner, (800.0, 560.0));
        close(minimum, (800.0, 560.0));
    }

    #[test]
    fn an_invalid_scale_falls_back_to_one() {
        let (inner, _) = fit_window_to_work_area(
            (1366, 728), 0.0, (1280.0, 800.0), (960.0, 560.0),
        );
        close(inner, (1280.0, 728.0));
    }
}
