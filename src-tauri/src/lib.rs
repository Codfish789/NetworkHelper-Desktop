mod commands;
mod core_client;
mod i18n;
mod service_bridge;
mod tray;

use commands::AppState;
use core_client::CoreClient;
use service_bridge::ServiceBridge;
use tauri::{Manager, WindowEvent};
use tracing_subscriber::EnvFilter;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt().with_env_filter(filter).try_init();

    let core_client = CoreClient::new();
    let service_bridge = ServiceBridge::new();

    let tray_core = core_client.clone();
    let tray_svc = service_bridge.clone();
    let sse_core = core_client.clone();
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
            tray::setup_tray(app.handle(), tray_core.clone(), tray_svc.clone())?;
            sse_core.clone().spawn_sse_forwarder(app.handle().clone());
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
            commands::get_core_endpoint,
            commands::set_core_endpoint,
            commands::reset_core_endpoint,
            commands::core_snapshot,
            commands::core_doctor,
            commands::core_logs,
            commands::core_audit_logs,
            commands::core_support_bundle,
            commands::core_hosts_backups,
            commands::core_restore_backup,
            commands::core_start_probe,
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
            commands::core_list_subscriptions,
            commands::core_upsert_subscription,
            commands::core_patch_subscription,
            commands::core_delete_subscription,
            commands::core_preview_subscription,
            commands::core_sync_subscription,
            commands::core_sync_all_subscriptions,
            commands::core_ip_update_action,
            commands::service_status,
            commands::service_install,
            commands::service_uninstall,
            commands::service_start_core,
            commands::service_stop_core,
            commands::service_restart_core,
            commands::sidecar_start_core,
            commands::sidecar_stop_core,
        ])
        .build(tauri::generate_context!())
        .expect("error building NetworkHelper Desktop");

    app.run(move |_app_handle, event| {
        if let tauri::RunEvent::Exit = event {
            // Ensure any user sidecar child exits cleanly even when closed via OS shutdown or Cmd+Q.
            tauri::async_runtime::block_on(exit_svc.stop_user_sidecar_graceful(&exit_core));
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
