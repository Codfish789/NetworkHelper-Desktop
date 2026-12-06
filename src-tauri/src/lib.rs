mod commands;
mod core_client;
mod i18n;
mod logging;
mod service_bridge;
mod tray;
mod updater;

use commands::AppState;
use core_client::CoreClient;
use service_bridge::ServiceBridge;
use tauri::{Emitter, Manager, WindowEvent};
use tracing::{info, warn};

#[cfg(target_os = "windows")]
fn show_fatal_startup_error(msg: &str) {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

    let title: Vec<u16> = std::ffi::OsStr::new("NetworkHelper Desktop")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let body: Vec<u16> = std::ffi::OsStr::new(msg)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        MessageBoxW(0, body.as_ptr(), title.as_ptr(), MB_OK | MB_ICONERROR);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    logging::init_desktop_logging();

    #[cfg(target_os = "windows")]
    let elevated_webview_dir = match service_bridge::prepare_elevated_webview_profile() {
        Ok(dir) => dir,
        Err(err) => {
            tracing::error!(
                error = %err,
                "Refusing to launch elevated WebView2 without hardened admin-private profile directory"
            );
            let msg = format!(
                "Failed to initialize admin-private WebView2 profile directory:\n\n{}\n\nCheck %LOCALAPPDATA%\\NetworkHelper Desktop\\logs\\desktop.log for details.",
                err
            );
            show_fatal_startup_error(&msg);
            panic!("{}", msg);
        }
    };
    #[cfg(not(target_os = "windows"))]
    let elevated_webview_dir: Option<std::path::PathBuf> = None;

    let core_client = CoreClient::new();
    let service_bridge = ServiceBridge::new();

    let tray_core = core_client.clone();
    let tray_svc = service_bridge.clone();
    let sse_core = core_client.clone();
    let boot_core = core_client.clone();
    let boot_svc = service_bridge.clone();
    let exit_core = core_client.clone();
    let exit_svc = service_bridge.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(win) = app.get_webview_window("main") {
                let _ = win.unminimize();
                let _ = win.show();
                let _ = win.set_focus();
            }
        }))
        .manage(AppState {
            core: core_client,
            service: service_bridge,
        })
        .setup(move |app| {
            // Create configured windows programmatically so elevated Windows runs bind WebView2
            // explicitly to the admin-private ProgramData profile instead of Medium-IL %LOCALAPPDATA%.
            let window_configs = app.config().app.windows.clone();
            for win_cfg in &window_configs {
                let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), win_cfg)?;
                if let Some(ref dir) = elevated_webview_dir {
                    builder = builder.data_directory(dir.clone());
                }
                builder.build()?;
            }

            tray::setup_tray(app.handle(), tray_core.clone(), tray_svc.clone())?;
            sse_core.clone().spawn_sse_forwarder(app.handle().clone());

            // Transparently connect to the built-in SYSTEM service (starting Core if stopped)
            // or cleanly fall back to launching the bundled user sidecar in the background.
            let boot_app = app.handle().clone();
            let boot_c = boot_core.clone();
            let boot_s = boot_svc.clone();
            tauri::async_runtime::spawn(async move {
                let res = boot_s.ensure_engine_ready(&boot_c).await;
                if res.ready {
                    info!(
                        mode = %res.mode,
                        action = %res.action_taken,
                        upgrade_needed = res.service_upgrade_needed,
                        "Built-in NetworkHelper engine ready"
                    );
                } else {
                    warn!(
                        action = %res.action_taken,
                        detail = %res.detail,
                        "Built-in NetworkHelper engine auto-bootstrap did not connect"
                    );
                }
                let _ = boot_app.emit("engine-ready", &res);
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            // Minimize to system tray on close so persistent Core & Tray remain accessible.
            if let WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::set_ui_locale,
            commands::core_snapshot,
            commands::core_doctor,
            commands::core_logs,
            commands::core_clear_logs,
            commands::desktop_logs,
            commands::open_logs_folder,
            commands::core_support_bundle,
            commands::core_hosts_backups,
            commands::core_get_hosts_raw,
            commands::core_save_hosts_raw,
            commands::core_restore_backup,
            commands::core_start_probe,
            commands::core_start_apply,
            commands::core_start_preview,
            commands::core_commit_preview,
            commands::core_restore_hosts,
            commands::core_start_health,
            commands::core_start_resolvers,
            commands::core_cancel_job,
            commands::core_upsert_rule,
            commands::core_patch_rule,
            commands::core_delete_rule,
            commands::core_toggle_group,
            commands::core_import_rules,
            commands::core_export_rules,
            commands::core_patch_config,
            commands::core_proxy_action,
            commands::core_ca_action,
            commands::core_ca_rotate,
            commands::core_redirect_action,
            commands::core_scheduler_action,
            commands::core_cloudflare_refresh,
            commands::core_upsert_subscription,
            commands::core_patch_subscription,
            commands::core_delete_subscription,
            commands::core_preview_subscription,
            commands::core_sync_subscription,
            commands::core_sync_all_subscriptions,
            commands::core_ip_update_action,
            commands::core_speed_test_action,
            commands::ensure_engine_ready,
            commands::check_desktop_update,
            commands::download_and_install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error building NetworkHelper Desktop");

    app.run(move |_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            // Ensure any user sidecar child exits cleanly even when closed via OS shutdown or Cmd+Q.
            let _ = tauri::async_runtime::block_on(exit_svc.stop_user_sidecar_graceful(&exit_core));
        }
    });
}

#[cfg(test)]
mod tests {
    use super::core_client::EndpointConfig;

    #[test]
    fn default_endpoint_is_loopback() {
        let ep = EndpointConfig::default();
        assert!(ep.http_url.starts_with("http://127.0.0.1:"));
    }
}
