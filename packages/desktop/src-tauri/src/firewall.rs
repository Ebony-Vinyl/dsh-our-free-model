//! Windows-only. No webview command, URL, port or caller-supplied path can
//! select the executable that gets a firewall rule.
use crate::update::{helper_command, system_powershell};
use std::{
    io::{self, Read, Write},
    net::{Ipv4Addr, TcpStream},
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};

#[derive(Clone, Copy, Debug, PartialEq)]
enum Action {
    Install,
    Remove,
    Repair,
}

fn command(node: &Path, action: Action, quiet: bool) -> Option<Command> {
    let path = node.to_str()?;
    let path = path.strip_prefix(r"\\?\").unwrap_or(path);
    let mut cmd = helper_command(&system_powershell().ok()?, include_str!("firewall.ps1"));
    cmd.env("OFM_FIREWALL_NODE", path)
        .env(
            "OFM_FIREWALL_ACTION",
            if action == Action::Remove {
                "remove"
            } else {
                "install"
            },
        )
        .env("OFM_FIREWALL_QUIET", if quiet { "1" } else { "0" })
        .env(
            "OFM_FIREWALL_REPAIR",
            if action == Action::Repair { "1" } else { "0" },
        )
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Some(cmd)
}

fn apply(node: &Path, action: Action, quiet: bool) -> bool {
    // Tauri can supply a mixed-separator or verbatim path. Resolve it and
    // refuse a redirected runtime file instead of granting a different exe.
    let Some(root) = node.parent().and_then(Path::parent) else {
        return false;
    };
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    let path = root.join("runtime").join("node.exe");
    // Uninstall must also work if the runtime was already removed.
    if action != Action::Remove
        && (!node.is_file() || node.canonicalize().as_ref().ok() != Some(&path))
    {
        return false;
    }
    command(&path, action, quiet)
        .and_then(|mut cmd| cmd.status().ok())
        .is_some_and(|status| status.success())
}

// Run before Tauri single-instance handling. NSIS only selects an operation;
// the install root is always the directory of the running executable.
pub fn installer_command() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    let action = match args.next()?.to_str()? {
        "--ofm-firewall-install" => Action::Install,
        "--ofm-firewall-remove" => Action::Remove,
        _ => return None,
    };
    let quiet = match args.next() {
        None => false,
        Some(flag) if flag == "--quiet" && args.next().is_none() => true,
        _ => return Some(1),
    };
    let Ok(exe) = std::env::current_exe() else {
        return Some(1);
    };
    let node = exe.with_file_name("runtime").join("node.exe");
    Some(if apply(&node, action, quiet) { 0 } else { 1 })
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Health {
    Ready,
    ConnectTimeout,
    Unavailable,
}

fn health(port: u16) -> Health {
    let timeout = Duration::from_secs(2);
    let address = (Ipv4Addr::LOCALHOST, port).into();
    let mut stream = match TcpStream::connect_timeout(&address, timeout) {
        Ok(stream) => stream,
        Err(error) if error.kind() == io::ErrorKind::TimedOut => return Health::ConnectTimeout,
        Err(_) => return Health::Unavailable,
    };
    if stream.set_read_timeout(Some(timeout)).is_ok()
        && stream.set_write_timeout(Some(timeout)).is_ok()
        && stream.write_all(request(port).as_bytes()).is_ok()
        && healthy_response(stream)
    {
        Health::Ready
    } else {
        Health::Unavailable
    }
}

fn request(port: u16) -> String {
    // /health returns 503 when forwarding is disabled. The management page
    // must remain reachable so the user can turn it back on.
    format!("HEAD / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n")
}

// A stalled HTTP handler, redirect or non-200 response is not evidence of
// a firewall block. Read only the bounded status prefix, never follow URLs.
fn healthy_response(mut stream: impl Read) -> bool {
    let mut status = [0; 13];
    stream.read_exact(&mut status).is_ok() && matches!(&status, b"HTTP/1.1 200 " | b"HTTP/1.0 200 ")
}

#[derive(Debug, PartialEq)]
pub enum Reachability {
    Direct,
    Repaired,
}

pub fn ensure_reachable(
    port: u16,
    node: &Path,
    running: impl Fn() -> bool,
) -> Result<Reachability, String> {
    check(
        running,
        || health(port),
        || apply(node, Action::Repair, false),
    )
}

fn check(
    running: impl Fn() -> bool,
    mut probe: impl FnMut() -> Health,
    repair: impl FnOnce() -> bool,
) -> Result<Reachability, String> {
    const EXITED: &str = "本地服务已退出，请从系统托盘退出程序后重试。";
    const FAILED: &str = "本地服务未能正常响应健康检查，请从系统托盘退出程序后重试。";
    let mut attempt = || {
        let result = probe();
        if !running() {
            return Err(EXITED.to_owned());
        }
        Ok(result)
    };
    let first = attempt()?;
    if first == Health::Ready {
        return Ok(Reachability::Direct);
    }
    match attempt()? {
        Health::Ready => return Ok(Reachability::Direct),
        Health::ConnectTimeout if first == Health::ConnectTimeout => {}
        _ => return Err(FAILED.into()),
    }
    if !repair() {
        return Err("连接 127.0.0.1 超时，可能被防火墙拦截。未能配置本机规则。请从托盘退出后重启并同意 Windows 授权，或请管理员仅允许安装目录下的 runtime\\node.exe 通过 127.0.0.1 接受本机 TCP 连接。".into());
    }
    if !running() {
        return Err(EXITED.into());
    }
    if attempt()? == Health::Ready || attempt()? == Health::Ready {
        return Ok(Reachability::Repaired);
    }
    Err("已检查本机防火墙规则，仍无法访问 127.0.0.1。请联系管理员检查是否有阻止内置 runtime\\node.exe 回环连接的策略。".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_fixed_script_is_code() {
        let node = r"D:\测试 目录\O'Brien & $(exit 1)\runtime\node.exe";
        let path = format!(r"\\?\{node}");
        for (action, operation, quiet) in [
            (Action::Install, "install", true),
            (Action::Remove, "remove", true),
            (Action::Repair, "install", false),
        ] {
            let cmd = command(Path::new(&path), action, quiet).unwrap();
            let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
            assert_eq!(
                &args[..5],
                &[
                    "-NoProfile",
                    "-NonInteractive",
                    "-WindowStyle",
                    "Hidden",
                    "-Command"
                ]
            );
            assert_eq!(args[5], include_str!("firewall.ps1"));
            assert!(!args.join(" ").contains("O'Brien"));
            let env = |name: &str| cmd.get_envs().find(|(k, _)| *k == name).unwrap().1.unwrap();
            assert_eq!(env("OFM_FIREWALL_NODE"), node);
            assert_eq!(env("OFM_FIREWALL_ACTION"), operation);
            assert_eq!(env("OFM_FIREWALL_QUIET"), if quiet { "1" } else { "0" });
            assert_eq!(
                env("OFM_FIREWALL_REPAIR"),
                if action == Action::Repair { "1" } else { "0" }
            );
        }
    }

    #[test]
    fn probe_sends_only_anonymous_head_and_does_not_follow_redirects() {
        assert_eq!(
            request(18901),
            "HEAD / HTTP/1.1\r\nHost: 127.0.0.1:18901\r\nConnection: close\r\n\r\n"
        );
        assert!(healthy_response(&b"HTTP/1.1 200 OK\r\n"[..]));
        assert!(!healthy_response(&b"HTTP/1.1 302 Found\r\n"[..]));
        assert!(!healthy_response(&b"HTTP/1.0 2000 Bad\r\n"[..]));
        assert!(!healthy_response(&b"HTTP/1.1 20"[..]));
    }

    #[test]
    fn only_repeated_connect_timeouts_of_a_live_child_trigger_one_repair() {
        use Health::*;
        for (sequence, alive, allowed, expected_repairs, success) in [
            (vec![Ready], true, false, 0, true),
            (vec![ConnectTimeout, Ready], true, false, 0, true),
            (vec![Unavailable, Unavailable], true, false, 0, false),
            (vec![ConnectTimeout], false, false, 0, false),
            (vec![ConnectTimeout, ConnectTimeout], true, false, 1, false),
            (
                vec![ConnectTimeout, ConnectTimeout, Ready],
                true,
                true,
                1,
                true,
            ),
            (vec![ConnectTimeout; 4], true, true, 1, false),
        ] {
            let mut replies = sequence.into_iter();
            let mut repairs = 0;
            let result = check(
                || alive,
                || replies.next().unwrap(),
                || {
                    repairs += 1;
                    allowed
                },
            );
            assert_eq!(repairs, expected_repairs);
            assert_eq!(result.is_ok(), success);
            if success {
                assert_eq!(
                    result.as_ref().unwrap() == &Reachability::Repaired,
                    repairs == 1
                );
            }
            if repairs == 1 && !allowed {
                assert!(result.unwrap_err().contains("同意 Windows 授权"));
            }
            assert_eq!(replies.next(), None);
        }
    }
}
