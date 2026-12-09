#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod hosts;
#[cfg(any(all(windows, not(debug_assertions)), test))]
mod install_data;
mod keys;
mod monitor;
mod operations;
mod session_logs;
mod sftp;
mod trust;

use tauri::Manager;

fn main() {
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
        .manage(sftp::Connections::default())
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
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
            sftp::sftp_connect,
            sftp::sftp_disconnect,
            sftp::sftp_list,
            sftp::sftp_download,
            sftp::sftp_cancel_download,
            monitor::monitor_collect,
            monitor::monitor_cancel,
            monitor::diagnostic_run,
        ])
        .run(context)
        .expect("failed to run openshell");
}

#[cfg(all(windows, not(debug_assertions)))]
fn use_install_data(config: &mut tauri::utils::config::Config) -> std::io::Result<()> {
    use std::{env, io, path::PathBuf};
    use tauri::utils::config::AppDirectoriesOverride;

    let exe = env::current_exe()?;
    let install = exe
        .parent()
        .ok_or_else(|| io::Error::other("无法确定安装目录"))?;
    let legacy = env::var_os("LOCALAPPDATA")
        .filter(|path| !path.is_empty())
        .map(|path| PathBuf::from(path).join(&config.identifier));
    let data = install_data::prepare(install, legacy.as_deref())?;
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
