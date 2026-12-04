#![cfg(target_os = "android")]

use std::{
    fs,
    path::{Path, PathBuf},
};

use tauri::Manager;

mod embedded_assets {
    include!(concat!(env!("OUT_DIR"), "/embedded_assets.rs"));
}

pub struct PreparedService {
    pub node: PathBuf,
    pub host: PathBuf,
    pub data_dir: PathBuf,
    pub home: PathBuf,
    pub tmp: PathBuf,
    pub certificate: PathBuf,
    pub log: PathBuf,
}

fn path_from_maps(value: &str) -> Result<PathBuf, String> {
    Path::new(value)
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "Android 原生库路径无效".into())
}

// 原生库由 Android 安装器解压到 nativeLibraryDir；从 /proc/self/maps 读取实际目录，
// 不依赖 Tauri 在 Android 上返回的 asset:// 资源路径。
fn native_library_dir() -> Result<PathBuf, String> {
    let maps = fs::read_to_string("/proc/self/maps").map_err(|_| "无法读取进程映射")?;
    let mut fallback = None;
    for line in maps.lines() {
        let Some(path) = line.split_whitespace().last() else {
            continue;
        };
        if !path.starts_with('/') {
            continue;
        }
        let path = path.replace("\\040", " ");
        if !path.contains("/lib/arm64/") {
            continue;
        }
        if path.ends_with("/libofm_desktop_lib.so") {
            return path_from_maps(&path);
        }
        fallback.get_or_insert(path);
    }
    if let Some(path) = fallback {
        return path_from_maps(&path);
    }
    Err("无法定位 Android 原生库目录".into())
}

fn extract(base: &Path) -> Result<(), String> {
    let marker = base.join("service.version");
    let host = base.join("service/packages/desktop/service-host.mjs");
    if fs::read_to_string(&marker).ok().as_deref().map(str::trim) == Some(embedded_assets::BUILD_ID)
        && host.is_file()
    {
        return Ok(());
    }
    let service = base.join("service");
    if service.exists() {
        fs::remove_dir_all(&service).map_err(|_| "无法更新内置服务文件")?;
    }
    for &(relative, bytes) in embedded_assets::FILES {
        let target = base.join(relative);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|_| "无法创建内置服务目录")?;
        }
        fs::write(&target, bytes).map_err(|_| "无法写入内置服务文件")?;
    }
    fs::write(&marker, embedded_assets::BUILD_ID).map_err(|_| "无法记录内置服务版本")?;
    Ok(())
}

pub fn prepare(app: &tauri::AppHandle) -> Result<PreparedService, String> {
    let base = app
        .path()
        .app_data_dir()
        .map_err(|_| "无法确定 Android 应用数据目录")?;
    fs::create_dir_all(&base).map_err(|_| "无法创建 Android 应用数据目录")?;
    extract(&base)?;
    let node = native_library_dir()?.join("libnode.so");
    if !node.is_file() {
        return Err(format!("安装包缺少 Node 运行时（{}）", node.display()));
    }
    let host = base.join("service/packages/desktop/service-host.mjs");
    if !host.is_file() {
        return Err("安装包缺少后端服务文件".into());
    }
    let home = base.join("home");
    let tmp = base.join("tmp");
    fs::create_dir_all(&home).map_err(|_| "无法创建 Android 主目录")?;
    fs::create_dir_all(&tmp).map_err(|_| "无法创建 Android 临时目录")?;
    Ok(PreparedService {
        node,
        host,
        data_dir: base.join("data"),
        home,
        tmp,
        certificate: base.join("service/etc/tls/cert.pem"),
        log: base.join("service.log"),
    })
}
