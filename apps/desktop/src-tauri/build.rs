fn main() {
    // 为每个应用命令自动生成 allow-/deny- 权限（供 capabilities/default.json 引用），
    // 远程来源（127.0.0.1 服务页）调用命令时按此授权。
    let attributes = tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "get_connection",
            "set_connection",
            "set_room_endpoint",
            "check_tailnet",
            "diagnostic",
            "export_diagnostics",
            "set_theme_pref",
            "get_login_item",
            "set_login_item",
            "map_rtc_udp",
            "release_rtc_udp",
            "download",
            "receive_start",
            "receive_restart",
            "receive_write",
            "receive_finish",
            "receive_ready",
            "receive_recovered",
            "receive_discard",
            "receive_save",
            "pick_download_dir",
            "native_room",
            "native_tailnet",
            "native_devices",
            "native_transport",
            "native_pick",
            "native_read",
            "native_stage",
            "native_upload",
            "open_saved",
            "native_p2p_status",
            "native_p2p_stun_test",
            "native_p2p_manual_start",
            "native_p2p_manual_submit",
            "native_p2p_manual_cancel",
        ]),
    );
    tauri_build::try_build(attributes).expect("failed to run tauri-build");
}
