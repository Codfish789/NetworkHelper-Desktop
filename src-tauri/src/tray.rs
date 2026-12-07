use crate::core_client::CoreClient;
use crate::i18n::Locale;
use crate::service_bridge::ServiceBridge;
use reqwest::Method;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tracing::{info, warn};

pub const MAIN_TRAY_ID: &str = "main-tray";

fn build_tray_menu(app: &AppHandle, locale: Locale) -> tauri::Result<Menu<tauri::Wry>> {
    let s = locale.tray_strings();
    let show = MenuItem::with_id(app, "open", s.open, true, None::<&str>)?;
    let optimize = MenuItem::with_id(app, "optimize", s.optimize, true, None::<&str>)?;
    let restore = MenuItem::with_id(app, "restore", s.restore, true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", s.quit, true, None::<&str>)?;

    Menu::with_items(app, &[&show, &sep, &optimize, &restore, &sep, &quit])
}

pub fn update_tray_locale(app: &AppHandle, locale_tag: &str) -> Result<(), String> {
    let locale = Locale::from_tag(locale_tag);
    let s = locale.tray_strings();
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let menu = build_tray_menu(app, locale).map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        let _ = tray.set_tooltip(Some(s.tooltip));
    }
    Ok(())
}

pub(crate) fn snapshot_requires_ca_trust(snapshot: &serde_json::Value) -> bool {
    let sni_guard = snapshot
        .pointer("/modes/sniGuard")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let system_trusted = snapshot
        .pointer("/ca/systemTrusted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    sni_guard && !system_trusted
}

pub(crate) fn extract_apply_outcome_issue(outcome: &serde_json::Value) -> Option<String> {
    let failed = outcome.get("success").and_then(|v| v.as_bool()) == Some(false);
    let partial = outcome.get("partialSuccess").and_then(|v| v.as_bool()) == Some(true);
    if !failed && !partial {
        return None;
    }
    fn push_unique(parts: &mut Vec<String>, val: Option<&serde_json::Value>) {
        if let Some(s) = val
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if !parts.iter().any(|existing| existing == s) {
                parts.push(s.to_string());
            }
        }
    }
    let mut parts: Vec<String> = Vec::new();
    push_unique(&mut parts, outcome.get("hostsError"));
    push_unique(&mut parts, outcome.get("flushError"));
    push_unique(&mut parts, outcome.pointer("/flush/error"));
    push_unique(&mut parts, outcome.get("stateError"));
    push_unique(&mut parts, outcome.get("error"));
    if let Some(warnings) = outcome.get("warnings").and_then(|v| v.as_array()) {
        for w in warnings {
            push_unique(&mut parts, Some(w));
        }
    }
    if parts.is_empty() {
        push_unique(&mut parts, outcome.get("message"));
    }
    if !parts.is_empty() {
        return Some(parts.join("; "));
    }
    Some(if failed {
        "Hosts restore failed".to_string()
    } else {
        "Hosts restore completed partially".to_string()
    })
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn setup_tray(app: &AppHandle, core: CoreClient, service: ServiceBridge) -> tauri::Result<()> {
    let initial_locale = Locale::detect_system();
    let s = initial_locale.tray_strings();
    let menu = build_tray_menu(app, initial_locale)?;

    let mut builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
        .menu(&menu)
        .tooltip(s.tooltip);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let core_menu = core.clone();
    let svc_menu = service.clone();
    builder
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => {
                focus_main_window(app);
            }
            "optimize" => {
                let app_handle = app.clone();
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    match c.request(Method::GET, "/api/v1/snapshot", None).await {
                        Ok(snap) => {
                            if snapshot_requires_ca_trust(&snap) {
                                info!(
                                    "Tray quick optimize paused: SNI Guard enabled but HTTPS root CA is not system-trusted"
                                );
                                focus_main_window(&app_handle);
                                let _ = app_handle.emit(
                                    "tray-cert-required",
                                    serde_json::json!({ "action": "optimize" }),
                                );
                                return;
                            }
                        }
                        Err(err) => {
                            warn!(action = "optimize", error = %err, "Tray pre-check snapshot failed");
                            let _ = app_handle.emit(
                                "tray-error",
                                serde_json::json!({
                                    "action": "optimize",
                                    "message": err
                                }),
                            );
                            return;
                        }
                    }

                    match c
                        .request(
                            Method::POST,
                            "/api/v1/hosts/apply",
                            Some(serde_json::json!({ "source": "desktop-tray" })),
                        )
                        .await
                    {
                        Ok(_) => info!("Tray quick optimize started"),
                        Err(err) => {
                            warn!(action = "optimize", error = %err, "Tray action failed");
                            let _ = app_handle.emit(
                                "tray-error",
                                serde_json::json!({
                                    "action": "optimize",
                                    "message": err
                                }),
                            );
                        }
                    }
                });
            }
            "restore" => {
                let app_handle = app.clone();
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    match c
                        .request(
                            Method::POST,
                            "/api/v1/hosts/restore",
                            Some(serde_json::json!({ "fromBackup": false })),
                        )
                        .await
                    {
                        Ok(outcome) => {
                            if let Some(detail) = extract_apply_outcome_issue(&outcome) {
                                warn!(
                                    action = "restore",
                                    detail = %detail,
                                    "Tray restore reported failure or partial outcome"
                                );
                                let _ = app_handle.emit(
                                    "tray-error",
                                    serde_json::json!({
                                        "action": "restore",
                                        "message": detail
                                    }),
                                );
                            } else {
                                info!("Tray restore hosts completed");
                            }
                        }
                        Err(err) => {
                            warn!(action = "restore", error = %err, "Tray action failed");
                            let _ = app_handle.emit(
                                "tray-error",
                                serde_json::json!({
                                    "action": "restore",
                                    "message": err
                                }),
                            );
                        }
                    }
                });
            }
            "quit" => {
                // Gracefully stop any user sidecar child before exiting so no orphan process remains.
                let app_handle = app.clone();
                let c = core_menu.clone();
                let s = svc_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = s.stop_user_sidecar_graceful(&c).await;
                    app_handle.exit(0);
                });
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if let Some(win) = tray.app_handle().get_webview_window("main") {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                }
            }
        })
        .build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{extract_apply_outcome_issue, snapshot_requires_ca_trust};

    #[test]
    fn snapshot_requires_ca_trust_guards_untrusted_sni_guard_only() {
        let untrusted_sni = serde_json::json!({
            "modes": { "sniGuard": true, "hosts": false },
            "ca": { "systemTrusted": false }
        });
        assert!(snapshot_requires_ca_trust(&untrusted_sni));

        let trusted_sni = serde_json::json!({
            "modes": { "sniGuard": true, "hosts": true },
            "ca": { "systemTrusted": true }
        });
        assert!(!snapshot_requires_ca_trust(&trusted_sni));

        let hosts_only = serde_json::json!({
            "modes": { "sniGuard": false, "hosts": true },
            "ca": { "systemTrusted": false }
        });
        assert!(!snapshot_requires_ca_trust(&hosts_only));
    }

    #[test]
    fn extract_apply_outcome_issue_surfaces_failure_and_partial_details() {
        assert!(extract_apply_outcome_issue(&serde_json::json!({
            "success": true,
            "partialSuccess": false
        }))
        .is_none());

        let failed = extract_apply_outcome_issue(&serde_json::json!({
            "success": false,
            "error": "hosts permission denied"
        }))
        .unwrap();
        assert_eq!(failed, "hosts permission denied");

        let partial = extract_apply_outcome_issue(&serde_json::json!({
            "success": true,
            "partialSuccess": true,
            "warnings": ["DNS flush skipped"]
        }))
        .unwrap();
        assert_eq!(partial, "DNS flush skipped");

        // Core v1 ApplyOutcome nested flush.error, stateError, hostsError, and deduplication
        let nested_flush = extract_apply_outcome_issue(&serde_json::json!({
            "success": true,
            "partialSuccess": true,
            "flush": { "error": "ipconfig /flushdns timed out" },
            "stateError": "persist state.json failed"
        }))
        .unwrap();
        assert_eq!(
            nested_flush,
            "ipconfig /flushdns timed out; persist state.json failed"
        );

        let deduped = extract_apply_outcome_issue(&serde_json::json!({
            "success": false,
            "hostsError": "hosts locked",
            "flushError": "dns fail",
            "flush": { "error": "dns fail" }
        }))
        .unwrap();
        assert_eq!(deduped, "hosts locked; dns fail");
    }
}
