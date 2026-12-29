mod commands;
mod core_client;
mod i18n;
mod logging;
mod prefs;
mod service_bridge;
mod tray;
mod updater;

#[cfg(target_os = "macos")]
pub use service_bridge::maybe_run_macos_sidecar_watchdog;

use commands::AppState;
use core_client::CoreClient;
use service_bridge::ServiceBridge;
use std::sync::{Arc, RwLock};
use tauri::{Manager, WindowEvent};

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
        MessageBoxW(
            std::ptr::null_mut(),
            body.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let initial_prefs = prefs::load_preferences();
    let start_minimized = prefs::has_minimized_flag(std::env::args_os());
    logging::init_desktop_logging_with_level(&initial_prefs.log_level);

    #[cfg(target_os = "windows")]
    let elevated_webview_dir = match service_bridge::prepare_elevated_webview_profile() {
        Ok(dir) => dir,
        Err(err) => {
            tracing::error!(
                error = %err,
                "Refusing to launch elevated WebView2 without hardened admin-private profile directory"
            );
            let log_file = logging::desktop_logs_dir().join(logging::DESKTOP_LOG_FILE_NAME);
            let msg = format!(
                "Failed to initialize admin-private WebView2 profile directory:\n\n{}\n\nCheck {} for details.",
                err,
                log_file.display()
            );
            show_fatal_startup_error(&msg);
            eprintln!("NetworkHelper Desktop fatal startup error: {}", msg);
            logging::flush_desktop_logs();
            std::process::exit(1);
        }
    };
    #[cfg(not(target_os = "windows"))]
    let elevated_webview_dir: Option<std::path::PathBuf> = None;

    let core_client = CoreClient::new();
    let service_bridge = ServiceBridge::new();
    let prefs_state = Arc::new(RwLock::new(initial_prefs));

    let tray_core = core_client.clone();
    let tray_svc = service_bridge.clone();
    let sse_core = core_client.clone();
    let exit_core = core_client.clone();
    let exit_svc = service_bridge.clone();
    let exit_prefs = prefs_state.clone();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !prefs::has_minimized_flag(args.iter()) {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        }))
        .manage(AppState {
            core: core_client,
            service: service_bridge,
            prefs: prefs_state,
        })
        .setup(move |app| {
            #[cfg(target_os = "linux")]
            updater::cleanup_previous_appimage_update();
            // Create configured windows programmatically so elevated Windows runs bind WebView2
            // explicitly to the admin-private ProgramData profile instead of Medium-IL %LOCALAPPDATA%.
            let window_configs = app.config().app.windows.clone();
            for win_cfg in &window_configs {
                let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), win_cfg)?;
                if let Some(ref dir) = elevated_webview_dir {
                    builder = builder.data_directory(dir.clone());
                }
                if win_cfg.label == "main" && start_minimized {
                    builder = builder.visible(false);
                }
                builder.build()?;
            }

            tray::setup_tray(app.handle(), tray_core.clone(), tray_svc.clone())?;
            sse_core.clone().spawn_sse_forwarder(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                let close_to_tray = window
                    .try_state::<AppState>()
                    .map(|s| {
                        s.prefs
                            .read()
                            .unwrap_or_else(|e| e.into_inner())
                            .close_to_tray
                    })
                    .unwrap_or(true);
                if close_to_tray {
                    let _ = window.hide();
                    api.prevent_close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::set_ui_locale,
            commands::tray_update_status,
            commands::desktop_get_preferences,
            commands::desktop_set_preferences,
            commands::desktop_set_log_level,
            commands::desktop_save_text_file,
            commands::core_snapshot,
            commands::core_doctor,
            commands::core_diagnose_domain,
            commands::core_logs,
            commands::core_clear_logs,
            commands::core_download_log_file,
            commands::core_list_audit,
            commands::core_list_jobs,
            commands::core_reset_state,
            commands::desktop_logs,
            commands::open_logs_folder,
            commands::core_support_bundle,
            commands::core_hosts_backups,
            commands::core_get_hosts_backup,
            commands::core_flush_hosts,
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
            commands::core_reset_rule,
            commands::core_reset_builtin_rules,
            commands::core_toggle_group,
            commands::core_apply_rule_selection,
            commands::core_restore_rules,
            commands::core_import_rules,
            commands::core_export_rules,
            commands::core_patch_config,
            commands::core_proxy_action,
            commands::core_proxy_upstreams,
            commands::core_proxy_sni_cache,
            commands::core_proxy_stats,
            commands::core_reset_proxy_stats,
            commands::core_diagnostics_history,
            commands::core_ca_firefox_policy,
            commands::core_apply_firefox_policy,
            commands::core_remove_firefox_policy,
            commands::core_apply_system_dns,
            commands::core_restore_system_dns,
            commands::core_network_interfaces,
            commands::desktop_git_ca_status,
            commands::desktop_apply_git_ca_trust,
            commands::desktop_remove_git_ca_trust,
            commands::desktop_devtools_ca_status,
            commands::desktop_apply_devtool_ca,
            commands::desktop_remove_devtool_ca,
            commands::core_alerts_test,
            commands::desktop_notify,
            commands::check_core_update,
            commands::install_core_update,
            commands::core_resolve_dns,
            commands::core_clear_dns_cache,
            commands::core_download_ca_cert,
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
            commands::engine_service_status,
            commands::engine_restart_core,
            commands::check_desktop_update,
            commands::download_and_install_update,
            commands::updater_cancel_download,
        ])
        .build(tauri::generate_context!())
        .expect("error building NetworkHelper Desktop");

    app.run(move |_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            // Honor persistCore preference: detach persistent sidecar or gracefully stop session sidecar.
            let persist_core = exit_prefs
                .read()
                .unwrap_or_else(|e| e.into_inner())
                .persist_core;
            let _ = tauri::async_runtime::block_on(exit_svc.handle_desktop_exit(
                &exit_core,
                persist_core,
                false,
            ));
            logging::flush_desktop_logs();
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
