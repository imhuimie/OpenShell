fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "ssh_connect",
            "ssh_connect_saved",
            "hosts_list",
            "hosts_save",
            "hosts_delete",
            "ssh_input",
            "ssh_resize",
            "ssh_ack",
            "ssh_close",
            "monitor_collect",
            "monitor_cancel",
            "diagnostic_run",
            "known_hosts_list",
            "keys_list",
            "keys_generate",
            "keys_delete",
            "session_logs_list",
            "session_logs_read",
            "session_logs_delete",
        ]),
    ))
    .expect("failed to prepare openshell desktop build");
}
