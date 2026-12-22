#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod hosts;
#[cfg(any(all(windows, not(debug_assertions)), test))]
mod install_data;
mod keys;
mod local;
mod monitor;
mod operations;
mod session_logs;
mod sftp;
mod sftp_delete;
mod sftp_drop;
mod sftp_editor;
mod sftp_local;
mod trust;

use tauri::Manager;

fn main() {
    #[cfg(all(windows, not(debug_assertions)))]
    if std::env::args_os().skip(1).eq(["--remove-install-data"]) {
        std::process::exit(
            match install_directory().and_then(|dir| install_data::remove_install_data(&dir)) {
                Ok(()) => 0,
                Err(_) => 1,
            },
        );
    }

    // WebView2's controller color is applied too late to prevent an initial white flash.
    #[cfg(windows)]
    std::env::set_var("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "FF25293A");

    let context = tauri::generate_context!();
    #[cfg(windows)]
    let context = {
        let mut context = context;
        context.config_mut().app.windows[0].decorations = false;
        #[cfg(not(debug_assertions))]
        if let Err(error) = use_install_data(context.config_mut()) {
            show_startup_error(&error.to_string());
            return;
        }
        context
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(openshell_local::Terminals::default())
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && payload.event() == tauri::webview::PageLoadEvent::Started
            {
                webview.state::<openshell_local::Terminals>().shutdown();
            }
        })
        .manage(sftp::Connections::default())
        .manage(sftp::Copies::default())
        .manage(sftp_local::LocalRoots::default())
        .manage(sftp_delete::DeletePlans::default())
        .manage(sftp_drop::Drops::default())
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.state::<openshell_local::Terminals>().shutdown();
            }
            if let tauri::WindowEvent::DragDrop(event) = event {
                sftp_drop::on_drag(window, event);
            }
        })
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
            app.manage(sftp_editor::Edits::new(dir.join("sftp-editors.json")));
            app.manage(bridge::Sessions::new(
                dir.join("known-hosts.json"),
                dir.join("session-logs"),
            ));
            app.manage(hosts::HostStore::new(dir.join("hosts.json")));
            app.manage(keys::KeyStore::new(dir.join("keys.json")));
            app.manage(openshell_diagnostics::Diagnostics::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            local::local_start,
            local::local_input,
            local::local_resize,
            local::local_ack,
            local::local_close,
            bridge::ssh_connect,
            bridge::ssh_connect_saved,
            bridge::known_hosts_list,
            bridge::session_logs_list,
            bridge::session_logs_read,
            bridge::session_logs_delete,
            keys::keys_list,
            keys::keys_generate,
            keys::keys_delete,
            hosts::hosts_list,
            hosts::hosts_save,
            hosts::hosts_delete,
            bridge::ssh_input,
            bridge::ssh_resize,
            bridge::ssh_ack,
            bridge::ssh_close,
            bridge::forward_start,
            bridge::forward_stop,
            bridge::forward_list,
            sftp::sftp_connect,
            sftp::sftp_disconnect,
            sftp::sftp_list,
            sftp::sftp_create_directory,
            sftp::sftp_rename,
            sftp::sftp_download,
            sftp::sftp_upload,
            sftp::sftp_cancel_transfer,
            sftp::sftp_delete,
            sftp_local::sftp_local_choose,
            sftp_local::sftp_local_list,
            sftp_local::sftp_local_close,
            sftp_local::sftp_local_create_directory,
            sftp_local::sftp_local_rename,
            sftp_local::sftp_local_delete,
            sftp::sftp_copy,
            sftp::sftp_cancel_copy,
            sftp::sftp_copy_dropped,
            sftp_drop::sftp_watch_drops,
            sftp_drop::sftp_claim_drop,
            sftp_drop::sftp_release_dropped,
            sftp_delete::sftp_preview_delete_tree,
            sftp_delete::sftp_execute_delete_tree,
            sftp_editor::sftp_edit_open,
            sftp_editor::sftp_edit_status,
            sftp_editor::sftp_edit_upload,
            sftp_editor::sftp_edit_close,
            monitor::monitor_collect,
            monitor::monitor_cancel,
            monitor::diagnostic_run,
        ])
        .run(context)
        .expect("failed to run openshell");
}

#[cfg(all(windows, not(debug_assertions)))]
fn install_directory() -> std::io::Result<std::path::PathBuf> {
    std::env::current_exe()?
        .parent()
        .map(std::path::Path::to_path_buf)
        .ok_or_else(|| std::io::Error::other("无法确定安装目录"))
}

#[cfg(all(windows, not(debug_assertions)))]
fn use_install_data(config: &mut tauri::utils::config::Config) -> std::io::Result<()> {
    use std::{env, path::PathBuf};
    use tauri::utils::config::AppDirectoriesOverride;

    let legacy = env::var_os("LOCALAPPDATA")
        .filter(|path| !path.is_empty())
        .map(|path| PathBuf::from(path).join(&config.identifier));
    let data = install_data::prepare(&install_directory()?, legacy.as_deref())?;
    env::set_var("WEBVIEW2_USER_DATA_FOLDER", &data);
    config.app.app_directories_override = Some(AppDirectoriesOverride::Root(data));
    Ok(())
}

#[cfg(all(windows, not(debug_assertions)))]
fn show_startup_error(details: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR};

    let title: Vec<u16> = "OpenShell".encode_utf16().chain([0]).collect();
    let message: Vec<u16> = format!("无法在 OpenShell 安装目录中初始化应用数据。请关闭旧版，检查目录权限后重试，或重新安装到当前用户可写的位置。不会改用 C 盘或删除旧档案。\n\n{details}")
        .encode_utf16().chain([0]).collect();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_ICONERROR,
        )
    };
}
