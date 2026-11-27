fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["install_desktop_update", "enter_lightweight_mode"]),
    )).expect("无法生成应用权限")
}
