#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod bridge;
mod hosts;
mod monitor;
mod operations;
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
        context
    };

    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_local_data_dir()?;
            app.manage(bridge::Sessions::new(dir.join("known-hosts.json")));
            app.manage(hosts::HostStore::new(dir.join("hosts.json")));
            app.manage(openshell_diagnostics::Diagnostics::new());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            bridge::ssh_connect,
            bridge::ssh_connect_saved,
            bridge::known_hosts_list,
            hosts::hosts_list,
            hosts::hosts_save,
            hosts::hosts_delete,
            bridge::ssh_input,
            bridge::ssh_resize,
            bridge::ssh_ack,
            bridge::ssh_close,
            monitor::monitor_collect,
            monitor::monitor_cancel,
            monitor::diagnostic_run,
        ])
        .run(context)
        .expect("failed to run openshell");
}
