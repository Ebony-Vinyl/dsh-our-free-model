#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::{
    fs,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

pub struct ServiceProcess {
    child: Child,
    data_dir: PathBuf,
    input: Option<mpsc::SyncSender<String>>,
    responses: mpsc::Receiver<serde_json::Value>,
    next_request_id: u64,
    pub management_url: String,
}

// Never trust diagnostic text from the child, even for a known protocol.
// Both the splash page and the desktop log receive only this closed vocabulary.
fn startup_failure(value: &serde_json::Value) -> String {
    let code = value["code"].as_str().unwrap_or_default();
    let reason = match code {
        "MODULE_LOAD_FAILED" => "无法加载内置服务模块，请检查安装资源是否完整",
        "ARGUMENTS_FAILED" | "SERVICE_CONFIG_FAILED" => "服务启动参数或配置无效",
        "DATA_DIRECTORY_CREATE_FAILED" => "无法创建服务数据目录，请检查权限和磁盘空间",
        "DATA_DIRECTORY_IN_USE" => "数据目录已被服务占用，请先停止已有独立服务；不会删除它的锁文件",
        "DATA_DIRECTORY_LOCK_FAILED" => "无法锁定服务数据目录，请检查目录权限",
        "SERVICE_STORAGE_FAILED" => "无法打开或保存服务配置，请检查数据目录权限、安全软件拦截、磁盘空间及配置文件是否损坏或被占用",
        "RUNTIME_INIT_FAILED" => "服务运行环境初始化失败",
        "CHANNEL_INIT_FAILED" => "渠道初始化失败",
        "LOCAL_HUB_STORAGE_FAILED" => "无法打开 Local Hub 存储，请检查目录权限和占用情况",
        "LOCAL_HUB_INIT_FAILED" => "Local Hub 初始化失败",
        "MANAGEMENT_INIT_FAILED" => "管理服务初始化失败",
        "PORT_BIND_FAILED" => "无法监听本地服务端口，请检查端口占用和系统限制",
        "SERVICE_FINALIZE_FAILED" => "服务监听后的初始化失败",
        _ => return "后端服务启动失败，请检查安装资源和数据目录权限 [START_FAILED]".into(),
    };
    let cause = value["cause"].as_str().unwrap_or_default();
    match cause {
        "ERR_MODULE_NOT_FOUND" | "MODULE_NOT_FOUND" | "ERR_DLOPEN_FAILED" | "ERR_UNKNOWN_FILE_EXTENSION"
        | "EACCES" | "EPERM" | "EBUSY" | "EEXIST" | "ENOENT" | "ENOTDIR" | "EISDIR" | "ENOSPC"
        | "EROFS" | "EIO" | "EMFILE" | "ENFILE" | "EINVAL" | "EXDEV" | "UNKNOWN" | "EADDRINUSE"
        | "EADDRNOTAVAIL" | "EAFNOSUPPORT" | "ETIMEDOUT" | "SETTINGS_WRITE_FAILED"
        | "HELPER_STORAGE_UNSAFE" | "HELPER_STORAGE_FAILED" | "HELPER_RECOVERY_REQUIRED"
        | "HELPER_MANAGER_LOCKED" | "LH_STORAGE_UNSAFE" | "LH_STORAGE_FAILED" => {
            format!("{reason} [{code} / {cause}]")
        }
        _ => format!("{reason} [{code}]"),
    }
}

// Windows GUI builds have no console. Keep the last sanitized failure in the
// app log directory, independently of the service data directory and its lock.
pub fn log_startup_failure(directory: &Path, message: &str) -> std::io::Result<()> {
    fs::create_dir_all(directory)?;
    let temp = directory.join(format!("startup-{}.tmp", std::process::id()));
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
    let result = writeln!(file, "{message}");
    drop(file);
    let result = result.and_then(|_| fs::rename(&temp, directory.join("startup.log")));
    if result.is_err() {
        let _ = fs::remove_file(temp);
    }
    result
}

// 握手只来自自己的 stdout 管道，不信任端口占用者或共享目录里的 ready 文件。
fn ready_address(value: &serde_json::Value, pid: u32) -> Result<String, String> {
    if value["protocol"] == "ofm-desktop-error/v1" {
        return Err(startup_failure(value));
    }
    if value["protocol"] != "ofm-desktop-ready/v1" {
        return Err("Unexpected service handshake".into());
    }
    management_address(value, pid)
}

fn management_address(value: &serde_json::Value, pid: u32) -> Result<String, String> {
    let address = value["managementUrl"]
        .as_str()
        .ok_or("服务握手缺少管理地址")?;
    let url: tauri::Url = address.parse().map_err(|_| "服务握手地址无效")?;
    let token = url
        .fragment()
        .and_then(|fragment| fragment.strip_prefix("login="))
        .ok_or("服务握手缺少登录入口")?;
    if value["product"] != "our-free-model-standalone"
        || value["pid"].as_u64() != Some(pid as u64)
        || value["port"].as_u64() != url.port_or_known_default().map(u64::from)
        || url.port_or_known_default() == Some(0)
        || url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || token.len() != 43
        || !token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("服务握手校验失败".into());
    }
    Ok(address.to_owned())
}

fn bootstrap_address(
    value: &serde_json::Value,
    pid: u32,
    port: u16,
    request_id: &str,
) -> Result<String, String> {
    if value["protocol"] != "ofm-desktop-bootstrap/v1"
        || value["requestId"].as_str() != Some(request_id)
        || value["port"].as_u64() != Some(u64::from(port))
        || value.get("code").is_some()
    {
        return Err("Invalid desktop bootstrap response".into());
    }
    management_address(value, pid)
}

impl ServiceProcess {
    pub fn start(node: &Path, host: &Path, data_dir: &Path) -> Result<Self, String> {
        let data_dir = if data_dir.is_absolute() {
            data_dir.to_owned()
        } else {
            std::env::current_dir()
                .map_err(|_| "无法确定数据目录")?
                .join(data_dir)
        };
        let mut command = Command::new(node);
        command
            // Tauri 的资源路径经过 canonicalize，Windows 会带 \\?\ 前缀。
            // Node 不能把这种路径作为主模块参数；使用工作目录和文件名启动。
            .current_dir(host.parent().ok_or("服务入口目录无效")?)
            .arg(host.file_name().ok_or("服务入口文件名无效")?)
            .arg("--data-dir")
            .arg(&data_dir)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .env("OFM_DESKTOP_VERSION", env!("CARGO_PKG_VERSION"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        command.creation_flags(0x08000000);
        let mut child = command.spawn().map_err(|_| "无法启动内置 Node 服务 [SERVICE_SPAWN_FAILED]")?;
        let output = child.stdout.take().ok_or("无法读取服务握手")?;
        let mut input = child.stdin.take().ok_or("Cannot open desktop service input")?;
        let (input_sender, input_receiver) = mpsc::sync_channel::<String>(1);
        // Keep a stalled child from blocking the UI/exit path in a pipe write.
        // Dropping the sender closes stdin after queued work; stop() still has
        // its existing bounded kill/wait fallback if the child never reads.
        std::thread::spawn(move || {
            for message in input_receiver {
                if input.write_all(message.as_bytes()).and_then(|_| input.flush()).is_err() { break; }
            }
        });
        // Only one owner can request a bootstrap at a time (&mut self under
        // ServiceState's mutex). Bound queued responses and keep draining logs.
        let (sender, receiver) = mpsc::sync_channel(16);
        let mut process = Self {
            child,
            data_dir: data_dir.to_owned(),
            input: Some(input_sender),
            responses: receiver,
            next_request_id: 0,
            management_url: String::new(),
        };
        std::thread::spawn(move || {
            // 持续读完管道，避免握手之后的第三方日志堵塞服务；日志不会进入页面。
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                if line.len() > 4096 {
                    continue;
                }
                if let Ok(value) = serde_json::from_str::<serde_json::Value>(&line) {
                    if matches!(
                        value["protocol"].as_str(),
                        Some("ofm-desktop-ready/v1" | "ofm-desktop-error/v1" | "ofm-desktop-bootstrap/v1")
                    ) {
                        let _ = sender.try_send(value);
                    }
                }
            }
        });
        let deadline = Instant::now() + Duration::from_secs(30);
        let result = loop {
            match process.responses.recv_timeout(Duration::from_millis(100)) {
                Ok(value) if value["protocol"] == "ofm-desktop-ready/v1"
                    || value["protocol"] == "ofm-desktop-error/v1" => {
                    break ready_address(&value, process.child.id())
                }
                Ok(_) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    break Err("服务进程未完成启动握手 [HANDSHAKE_CLOSED]".into())
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
            if process
                .child
                .try_wait()
                .map_err(|_| "无法检查服务进程")?
                .is_some()
            {
                // A fast import failure can exit while the pipe reader is
                // still decoding its last line. Prefer that diagnostic.
                if let Ok(value) = process.responses.recv_timeout(Duration::from_millis(250)) {
                    if value["protocol"] == "ofm-desktop-error/v1" {
                        break Err(startup_failure(&value));
                    }
                }
                break Err("服务进程在启动期间退出 [HANDSHAKE_EXITED]".into());
            }
            if Instant::now() >= deadline {
                break Err("服务启动握手超时 [HANDSHAKE_TIMEOUT]".into());
            }
        };
        process.management_url = result?;
        Ok(process)
    }

    pub fn bootstrap(&mut self) -> Result<String, String> {
        self.bootstrap_with_timeout(Duration::from_secs(5))
    }

    fn bootstrap_with_timeout(&mut self, timeout: Duration) -> Result<String, String> {
        if self.child.try_wait().map_err(|_| "Cannot check desktop service")?.is_some() {
            return Err("Desktop service has exited".into());
        }
        let port = self.management_url.parse::<tauri::Url>()
            .ok().and_then(|url| url.port_or_known_default())
            .ok_or("Invalid desktop service port")?;
        self.next_request_id = self.next_request_id.checked_add(1)
            .ok_or("Desktop request IDs exhausted")?;
        let request_id = self.next_request_id.to_string();
        let request = serde_json::json!({ "protocol": "ofm-desktop-command/v1",
            "command": "bootstrap", "requestId": request_id });
        self.input.as_ref().ok_or("Desktop service input is closed")?
            .try_send(format!("{request}\n"))
            .map_err(|_| "Cannot request desktop login")?;
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { return Err("Desktop login request timed out".into()); }
            match self.responses.recv_timeout(remaining.min(Duration::from_millis(100))) {
                Ok(value) if value["protocol"] == "ofm-desktop-bootstrap/v1"
                    && value["requestId"].as_str() == Some(request_id.as_str()) => {
                    let address = bootstrap_address(&value, self.child.id(), port, &request_id)?;
                    // A fragment-only navigation can keep the old document
                    // alive, but the management UI exchanges login fragments
                    // only on mount. Vary a non-secret query to force a new
                    // document without rebuilding or exposing a page bridge.
                    let mut navigation: tauri::Url = address.parse()
                        .map_err(|_| "Invalid desktop login navigation")?;
                    navigation.set_query(Some(&format!("desktop-open={request_id}")));
                    let address = navigation.to_string();
                    self.management_url = address.clone();
                    return Ok(address);
                }
                // Late responses from timed-out requests must not satisfy a
                // later request or navigate to an already replaced token.
                Ok(_) | Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("Desktop service output is closed".into());
                }
            }
            if self.child.try_wait().map_err(|_| "Cannot check desktop service")?.is_some() {
                return Err("Desktop service has exited".into());
            }
        }
    }

    pub fn stop(&mut self) {
        if let Some(input) = self.input.take() {
            let _ = input.try_send("shutdown\n".into());
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        let stopped = loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break true,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                _ => {
                    let _ = self.child.kill();
                    break self.child.wait().is_ok();
                }
            }
        };
        // 超时强停后只回收已停止的自有进程留下的锁，绝不按端口或目录盲删。
        if stopped {
            let lock = self.data_dir.join("service.lock");
            if let Ok(bytes) = fs::read(&lock) {
                if let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    if value["pid"].as_u64() == Some(self.child.id() as u64)
                        && value["product"] == "our-free-model-standalone"
                    {
                        let _ = fs::remove_file(lock);
                    }
                }
            }
        }
    }

    pub fn data_dir(&self) -> &Path { &self.data_dir }
}

impl Drop for ServiceProcess {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn ready() -> serde_json::Value {
        serde_json::json!({ "protocol":"ofm-desktop-ready/v1", "product":"our-free-model-standalone", "pid":42, "port":12345, "managementUrl":format!("http://127.0.0.1:12345/#login={}", "a".repeat(43)) })
    }
    #[test]
    fn startup_errors_only_display_known_stages_and_causes() {
        let mut failure = serde_json::json!({
            "protocol": "ofm-desktop-error/v1", "code": "LOCAL_HUB_STORAGE_FAILED",
            "cause": "EPERM", "message": "PRIVATE_SENTINEL"
        });
        let message = ready_address(&failure, 42).unwrap_err();
        assert!(message.contains("LOCAL_HUB_STORAGE_FAILED") && message.contains("EPERM"));
        assert!(!message.contains("PRIVATE_SENTINEL"));
        let directory = std::env::temp_dir().join(format!("ofm-log-{}-{}", std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        log_startup_failure(&directory, &message).unwrap();
        assert_eq!(fs::read_to_string(directory.join("startup.log")).unwrap().trim(), message);
        failure["cause"] = "PRIVATE_SENTINEL".into();
        let safe = ready_address(&failure, 42).unwrap_err();
        assert!(safe.contains("LOCAL_HUB_STORAGE_FAILED") && !safe.contains("PRIVATE_SENTINEL"));
        log_startup_failure(&directory, &safe).unwrap();
        assert_eq!(fs::read_to_string(directory.join("startup.log")).unwrap().trim(), safe);
        fs::remove_dir_all(directory).unwrap();
        failure["code"] = "PRIVATE_SENTINEL".into();
        let fallback = ready_address(&failure, 42).unwrap_err();
        assert!(fallback.contains("START_FAILED") && !fallback.contains("PRIVATE_SENTINEL"));
        failure["code"] = "DATA_DIRECTORY_IN_USE".into();
        assert!(ready_address(&failure, 42).unwrap_err().contains("已被服务占用"));
    }

    #[test]
    fn service_storage_failure_keeps_known_causes_and_actionable_guidance() {
        for cause in ["EINVAL", "EXDEV", "UNKNOWN", "SETTINGS_WRITE_FAILED"] {
            let failure = serde_json::json!({
                "protocol": "ofm-desktop-error/v1", "code": "SERVICE_STORAGE_FAILED",
                "cause": cause, "message": "PRIVATE_SENTINEL"
            });
            let message = ready_address(&failure, 42).unwrap_err();
            assert!(message.contains("SERVICE_STORAGE_FAILED"));
            assert!(message.contains(cause));
            assert!(message.contains("权限") && message.contains("安全软件"));
            assert!(message.contains("损坏") && message.contains("占用"));
            assert!(!message.contains("PRIVATE_SENTINEL"));
        }
        let failure = serde_json::json!({
            "protocol": "ofm-desktop-error/v1", "code": "SERVICE_STORAGE_FAILED",
            "cause": "PRIVATE_SENTINEL", "message": "PRIVATE_SENTINEL"
        });
        let message = ready_address(&failure, 42).unwrap_err();
        assert!(message.contains("SERVICE_STORAGE_FAILED"));
        assert!(message.contains("安全软件"));
        assert!(!message.contains("PRIVATE_SENTINEL"));
        assert!(!message.contains(" / "));
    }

    #[test]
    fn accepts_actual_port_and_rejects_foreign_identity() {
        assert!(ready_address(&ready(), 42).is_ok());
        let mut default_port = ready();
        default_port["port"] = 80.into();
        default_port["managementUrl"] =
            format!("http://127.0.0.1:80/#login={}", "a".repeat(43)).into();
        assert!(ready_address(&default_port, 42).is_ok());
        assert!(ready_address(&ready(), 43).is_err());
        let mut wrong = ready();
        wrong["port"] = 18900.into();
        assert!(ready_address(&wrong, 42).is_err());
    }
    #[test]
    fn rejects_external_or_missing_login_address() {
        for url in [
            "https://evil.example/#login=a",
            "http://127.0.0.1:12345/",
            "http://127.0.0.1:12345/#login=a",
        ] {
            let mut wrong = ready();
            wrong["managementUrl"] = url.into();
            assert!(ready_address(&wrong, 42).is_err());
        }
    }

    #[test]
    fn bootstrap_is_bound_to_request_child_and_original_port() {
        let mut value = ready();
        value["protocol"] = "ofm-desktop-bootstrap/v1".into();
        value["requestId"] = "7".into();
        assert!(bootstrap_address(&value, 42, 12345, "7").is_ok());
        assert!(bootstrap_address(&value, 43, 12345, "7").is_err());
        assert!(bootstrap_address(&value, 42, 18900, "7").is_err());
        assert!(bootstrap_address(&value, 42, 12345, "6").is_err());
        for patch in [
            serde_json::json!({ "requestId": 7 }),
            serde_json::json!({ "protocol": "ofm-desktop-ready/v1" }),
            serde_json::json!({ "code": "BOOTSTRAP_FAILED" }),
            serde_json::json!({ "product": "other" }),
            serde_json::json!({ "managementUrl": format!("http://localhost:12345/#login={}", "a".repeat(43)) }),
            serde_json::json!({ "managementUrl": format!("http://127.0.0.1:18900/#login={}", "a".repeat(43)) }),
            serde_json::json!({ "managementUrl": format!("http://127.0.0.1:12345/?unexpected=1#login={}", "a".repeat(43)) }),
        ] {
            let mut wrong = value.clone();
            for (key, item) in patch.as_object().unwrap() { wrong[key] = item.clone(); }
            assert!(bootstrap_address(&wrong, 42, 12345, "7").is_err());
        }
    }

    #[cfg(windows)]
    #[test]
    fn bootstrap_ignores_late_response_after_timeout_and_detects_child_exit() {
        let unique = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let directory = std::env::temp_dir().join(format!("ofm-bootstrap-{}-{unique}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let host = directory.join("service host.mjs");
        fs::write(&host, r#"
            import readline from 'node:readline';
            const message = (protocol, requestId, token) => JSON.stringify({protocol, requestId, product:'our-free-model-standalone',pid:process.pid,port:12345,managementUrl:'http://127.0.0.1:12345/#login='+token.repeat(43)})+'\n';
            process.stdout.write(message('ofm-desktop-ready/v1', undefined, 'a'));
            const input = readline.createInterface({ input:process.stdin });
            input.on('close', () => process.exit(0));
            input.on('line', line => {
                if (line === 'shutdown') process.exit(0);
                const request = JSON.parse(line);
                if (request.requestId === '3') process.exit(0);
                setTimeout(() => process.stdout.write(message('ofm-desktop-bootstrap/v1', request.requestId, request.requestId === '1' ? 'a' : 'b')), request.requestId === '1' ? 100 : 140);
            });
        "#).unwrap();
        let node = Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/runtime/node.exe");
        let mut process = ServiceProcess::start(&node, &host, &directory.join("data")).unwrap();
        assert!(process.bootstrap_with_timeout(Duration::from_millis(20)).is_err());
        let next = process.bootstrap_with_timeout(Duration::from_secs(2)).unwrap();
        assert!(next.ends_with(&format!("#login={}", "b".repeat(43))));
        assert_eq!(next.parse::<tauri::Url>().unwrap().query(), Some("desktop-open=2"));
        assert_eq!(process.management_url, next);
        let started = Instant::now();
        assert!(process.bootstrap_with_timeout(Duration::from_secs(2)).is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        process.stop();
        drop(process);
        fs::remove_dir_all(directory).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn starts_from_canonical_windows_path_with_spaces_and_unicode() {
        let directory =
            std::env::temp_dir().join(format!("ofm 桌面入口测试 {}", std::process::id()));
        fs::create_dir_all(&directory).unwrap();
        let host = directory.join("service host.mjs");
        fs::write(&host, r#"
            process.stdout.write(JSON.stringify({protocol:'ofm-desktop-ready/v1',product:'our-free-model-standalone',pid:process.pid,port:12345,managementUrl:'http://127.0.0.1:12345/#login='+'a'.repeat(43)})+'\n');
            process.stdin.on('data', () => process.exit(0));
            process.stdin.on('end', () => process.exit(0));
        "#).unwrap();
        let node = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("resources/runtime/node.exe")
            .canonicalize()
            .unwrap();
        let result = ServiceProcess::start(
            &node,
            &host.canonicalize().unwrap(),
            &directory.join("data"),
        );
        let success = result.is_ok();
        drop(result);
        fs::remove_dir_all(directory).unwrap();
        assert!(success, "Windows canonicalize 路径应能启动 Node 主模块");
    }
}
