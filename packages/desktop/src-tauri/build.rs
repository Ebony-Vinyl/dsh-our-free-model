use std::{
    collections::BTreeMap,
    env,
    fmt::Write as _,
    fs,
    path::{Path, PathBuf},
};

fn collect_files(
    root: &Path,
    directory: &Path,
    files: &mut BTreeMap<String, PathBuf>,
    directories: &mut Vec<PathBuf>,
) {
    directories.push(directory.to_path_buf());
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_files(root, &path, files, directories);
        } else if path.is_file() {
            let relative = path
                .strip_prefix(root)
                .unwrap_or(&path)
                .to_string_lossy()
                .replace('\\', "/");
            files.insert(relative, path);
        }
    }
}

fn main() {
    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("缺少 CARGO_MANIFEST_DIR"));
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("缺少 OUT_DIR"));
    let resources = manifest_dir.join("resources");
    let mut files = BTreeMap::new();
    let mut directories = Vec::new();
    if resources.is_dir() {
        collect_files(&resources, &resources, &mut files, &mut directories);
    }

    // Android 资源目录会由 prepare-desktop.mjs 生成；把清单和内容嵌进原生库，
    // 首次启动时再解压到应用数据目录，避免外部 Node 进程读取不可用的 asset:// 路径。
    let mut hash = 0xcbf29ce484222325u64;
    let mut entries = String::new();
    for (relative, absolute) in &files {
        let bytes = fs::read(absolute).unwrap_or_default();
        for byte in relative.as_bytes().iter().chain(bytes.iter()) {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        writeln!(
            entries,
            "    ({relative:?}, include_bytes!({:?})),",
            absolute.to_string_lossy()
        )
        .expect("写入资源清单");
    }
    let generated = format!(
        "pub const BUILD_ID: &str = \"{hash:016x}\";\npub static FILES: &[(&str, &[u8])] = &[\n{entries}];\n"
    );
    fs::write(out_dir.join("embedded_assets.rs"), generated).expect("写入资源清单");

    for path in directories.iter().chain(files.values()) {
        println!("cargo:rerun-if-changed={}", path.display());
    }
    println!("cargo:rerun-if-changed={}", resources.display());
    tauri_build::build()
}
