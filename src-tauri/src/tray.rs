use crate::core_client::CoreClient;
use crate::i18n::Locale;
use crate::service_bridge::ServiceBridge;
use reqwest::Method;
use std::sync::{OnceLock, RwLock};
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tracing::{info, warn};

pub const MAIN_TRAY_ID: &str = "main-tray";

#[derive(Debug, Clone)]
struct TrayStatusState {
    locale: Locale,
    active: bool,
    entry_count: usize,
    effective_mode: String,
}

impl Default for TrayStatusState {
    fn default() -> Self {
        Self {
            locale: Locale::detect_system(),
            active: false,
            entry_count: 0,
            effective_mode: String::new(),
        }
    }
}

fn tray_state() -> &'static RwLock<TrayStatusState> {
    static STATE: OnceLock<RwLock<TrayStatusState>> = OnceLock::new();
    STATE.get_or_init(|| RwLock::new(TrayStatusState::default()))
}

fn build_tray_menu(app: &AppHandle, state: &TrayStatusState) -> tauri::Result<Menu<tauri::Wry>> {
    let s = state.locale.tray_strings();
    let status_text = state
        .locale
        .format_tray_status(state.active, state.entry_count);
    let status = MenuItem::with_id(app, "status", status_text, false, None::<&str>)?;
    let show = MenuItem::with_id(app, "open", s.open, true, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let optimize = MenuItem::with_id(app, "optimize", s.optimize, true, None::<&str>)?;
    let restore = MenuItem::with_id(app, "restore", s.restore, true, None::<&str>)?;
    let flush_dns = MenuItem::with_id(app, "flush_dns", s.flush_dns, true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let mode_hosts = CheckMenuItem::with_id(
        app,
        "mode_hosts",
        s.mode_hosts,
        true,
        state.effective_mode == "hosts_optimize",
        None::<&str>,
    )?;
    let mode_sni = CheckMenuItem::with_id(
        app,
        "mode_sni",
        s.mode_sni,
        true,
        state.effective_mode == "sni_guard",
        None::<&str>,
    )?;
    let mode_combined = CheckMenuItem::with_id(
        app,
        "mode_combined",
        s.mode_combined,
        true,
        state.effective_mode == "combined",
        None::<&str>,
    )?;
    let sep3 = PredefinedMenuItem::separator(app)?;
    let check_updates =
        MenuItem::with_id(app, "check_updates", s.check_updates, true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", s.quit, true, None::<&str>)?;

    Menu::with_items(
        app,
        &[
            &status,
            &show,
            &sep1,
            &optimize,
            &restore,
            &flush_dns,
            &sep2,
            &mode_hosts,
            &mode_sni,
            &mode_combined,
            &sep3,
            &check_updates,
            &quit,
        ],
    )
}

fn apply_tray_state(app: &AppHandle, state: &TrayStatusState) -> Result<(), String> {
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let menu = build_tray_menu(app, state).map_err(|e| e.to_string())?;
        tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
        let tooltip = state
            .locale
            .format_tray_status(state.active, state.entry_count);
        let _ = tray.set_tooltip(Some(tooltip));
    }
    Ok(())
}

pub fn update_tray_locale(app: &AppHandle, locale_tag: &str) -> Result<(), String> {
    let locale = Locale::from_tag(locale_tag);
    let snap = {
        let mut guard = tray_state().write().unwrap_or_else(|e| e.into_inner());
        guard.locale = locale;
        guard.clone()
    };
    apply_tray_state(app, &snap)
}

pub fn update_tray_status(
    app: &AppHandle,
    active: bool,
    entry_count: usize,
    effective_mode: &str,
) -> Result<(), String> {
    let normalized_mode = effective_mode.trim().to_ascii_lowercase();
    let snap = {
        let mut guard = tray_state().write().unwrap_or_else(|e| e.into_inner());
        guard.active = active && entry_count > 0;
        guard.entry_count = entry_count;
        guard.effective_mode = normalized_mode;
        guard.clone()
    };
    apply_tray_state(app, &snap)
}

pub(crate) fn snapshot_is_passthrough_sni(snapshot: &serde_json::Value) -> bool {
    let sni_mode = snapshot
        .pointer("/config/proxy/sniMode")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            snapshot
                .pointer("/proxy/sniMode")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .unwrap_or("");
    sni_mode.eq_ignore_ascii_case("passthrough")
}

pub(crate) fn snapshot_requires_ca_trust_for_sni(snapshot: &serde_json::Value) -> bool {
    if snapshot_is_passthrough_sni(snapshot) {
        return false;
    }
    let system_trusted = snapshot
        .pointer("/ca/systemTrusted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    !system_trusted
}

pub(crate) fn snapshot_requires_ca_trust(snapshot: &serde_json::Value) -> bool {
    let sni_guard = snapshot
        .pointer("/modes/sniGuard")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    sni_guard && snapshot_requires_ca_trust_for_sni(snapshot)
}

pub fn reset_tray_tooltip(app: &AppHandle, locale: Locale) {
    let (active, entry_count) = {
        let guard = tray_state().read().unwrap_or_else(|e| e.into_inner());
        (guard.active, guard.entry_count)
    };
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let _ = tray.set_tooltip(Some(locale.format_tray_status(active, entry_count)));
    }
}

/// Surfaces a tray action failure both via the `tray-error` event (for the WebView) and by
/// updating the native tray icon tooltip so feedback remains visible while the main window is hidden.
pub fn notify_tray_error(app: &AppHandle, locale: Locale, action: &str, message: &str) {
    let hidden = app
        .get_webview_window("main")
        .and_then(|w| w.is_visible().ok())
        .map(|visible| !visible)
        .unwrap_or(true);
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let _ = tray.set_tooltip(Some(locale.format_tray_error_tooltip(message)));
    }
    let _ = app.emit(
        "tray-error",
        serde_json::json!({
            "action": action,
            "message": message,
            "hidden": hidden
        }),
    );
}

#[allow(dead_code)]
pub(crate) fn extract_apply_outcome_issue(outcome: &serde_json::Value) -> Option<String> {
    extract_apply_outcome_issue_localized(outcome, Locale::EnUS)
}

pub(crate) fn extract_apply_outcome_issue_localized(
    outcome: &serde_json::Value,
    locale: Locale,
) -> Option<String> {
    let failed = outcome.get("success").and_then(|v| v.as_bool()) == Some(false);
    let partial = outcome.get("partialSuccess").and_then(|v| v.as_bool()) == Some(true);
    let skipped_count = outcome
        .get("skippedNoCandidate")
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as usize;
    let skipped_rules: Vec<String> = outcome
        .get("skippedRules")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let has_skipped = skipped_count > 0 || !skipped_rules.is_empty();
    if !failed && !partial && !has_skipped {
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
    if has_skipped {
        let skipped_msg = locale.format_skipped_rules(skipped_count, &skipped_rules);
        if !parts.iter().any(|existing| existing == &skipped_msg) {
            parts.push(skipped_msg);
        }
    }
    if parts.is_empty() {
        push_unique(&mut parts, outcome.get("message"));
    }
    if !parts.is_empty() {
        return Some(parts.join("; "));
    }
    let s = locale.tray_strings();
    let is_apply = outcome
        .get("action")
        .and_then(|v| v.as_str())
        .map(|a| a.eq_ignore_ascii_case("apply"))
        .unwrap_or(false);
    Some(match (is_apply, failed) {
        (true, true) => s.apply_failed.to_string(),
        (true, false) => s.apply_partial.to_string(),
        (false, true) => s.restore_failed.to_string(),
        (false, false) => s.restore_partial.to_string(),
    })
}

/// Inspects an incoming Core SSE event for tray-initiated `apply` / `restore` completion issues
/// (including `skippedNoCandidate` / `skippedRules`) and surfaces them to the tray UI.
pub(crate) fn inspect_sse_event_for_tray(app: &AppHandle, locale: Locale, ev: &serde_json::Value) {
    let ev_type = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let Some(payload) = ev.get("payload") else {
        return;
    };
    let source = payload.get("source").and_then(|v| v.as_str()).unwrap_or("");
    if source != "desktop-tray" {
        return;
    }
    let kind = payload
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("optimize");
    let action = if kind == "apply" { "optimize" } else { kind };
    match ev_type {
        "job.completed" => {
            if let Some(report) = payload.get("report") {
                if let Some(detail) = extract_apply_outcome_issue_localized(report, locale) {
                    warn!(action, detail = %detail, "Tray background job completed with issues");
                    notify_tray_error(app, locale, action, &detail);
                } else {
                    reset_tray_tooltip(app, locale);
                }
            } else {
                reset_tray_tooltip(app, locale);
            }
        }
        "job.failed" => {
            let msg = payload
                .pointer("/error/message")
                .and_then(|v| v.as_str())
                .or_else(|| payload.get("message").and_then(|v| v.as_str()))
                .unwrap_or(locale.tray_strings().apply_failed);
            warn!(action, error = %msg, "Tray background job failed");
            notify_tray_error(app, locale, action, msg);
        }
        _ => {}
    }
}

fn focus_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

pub fn setup_tray(app: &AppHandle, core: CoreClient, service: ServiceBridge) -> tauri::Result<()> {
    let initial_state = {
        let mut guard = tray_state().write().unwrap_or_else(|e| e.into_inner());
        guard.locale = Locale::detect_system();
        guard.clone()
    };
    let s = initial_state.locale.tray_strings();
    let menu = build_tray_menu(app, &initial_state)?;

    let mut builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
        .menu(&menu)
        .tooltip(s.status_idle);

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let core_menu = core.clone();
    let svc_menu = service.clone();
    builder
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "open" => {
                focus_main_window(app);
                let app_handle = app.clone();
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let loc = Locale::from_tag(&c.get_locale().await);
                    reset_tray_tooltip(&app_handle, loc);
                });
            }
            "optimize" => {
                let app_handle = app.clone();
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let loc = Locale::from_tag(&c.get_locale().await);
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
                            notify_tray_error(&app_handle, loc, "optimize", &err);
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
                        Ok(outcome) => {
                            if let Some(detail) =
                                extract_apply_outcome_issue_localized(&outcome, loc)
                            {
                                warn!(action = "optimize", detail = %detail, "Tray optimize reported issues");
                                notify_tray_error(&app_handle, loc, "optimize", &detail);
                            } else {
                                reset_tray_tooltip(&app_handle, loc);
                                info!("Tray quick optimize started");
                            }
                        }
                        Err(err) => {
                            warn!(action = "optimize", error = %err, "Tray action failed");
                            notify_tray_error(&app_handle, loc, "optimize", &err);
                        }
                    }
                });
            }
            "restore" => {
                let app_handle = app.clone();
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let loc = Locale::from_tag(&c.get_locale().await);
                    match c
                        .request(
                            Method::POST,
                            "/api/v1/hosts/restore",
                            Some(serde_json::json!({ "fromBackup": false })),
                        )
                        .await
                    {
                        Ok(outcome) => {
                            if let Some(detail) =
                                extract_apply_outcome_issue_localized(&outcome, loc)
                            {
                                warn!(
                                    action = "restore",
                                    detail = %detail,
                                    "Tray restore reported failure or partial outcome"
                                );
                                notify_tray_error(&app_handle, loc, "restore", &detail);
                            } else {
                                reset_tray_tooltip(&app_handle, loc);
                                info!("Tray restore hosts completed");
                            }
                        }
                        Err(err) => {
                            warn!(action = "restore", error = %err, "Tray action failed");
                            notify_tray_error(&app_handle, loc, "restore", &err);
                        }
                    }
                });
            }
            "flush_dns" => {
                let app_handle = app.clone();
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let loc = Locale::from_tag(&c.get_locale().await);
                    match c
                        .request(
                            Method::POST,
                            "/api/v1/hosts/flush",
                            Some(serde_json::json!({})),
                        )
                        .await
                    {
                        Ok(res) => {
                            let status = res
                                .get("status")
                                .and_then(|v| v.as_str())
                                .unwrap_or("");
                            let err_str = res
                                .get("error")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .unwrap_or("");
                            if status.eq_ignore_ascii_case("failed") || !err_str.is_empty() {
                                let msg = if err_str.is_empty() {
                                    loc.tray_strings().flush_failed
                                } else {
                                    err_str
                                };
                                warn!(action = "flush_dns", detail = %msg, "Tray DNS flush failed");
                                notify_tray_error(&app_handle, loc, "flush_dns", msg);
                            } else {
                                reset_tray_tooltip(&app_handle, loc);
                                info!("Tray DNS cache flush completed");
                            }
                        }
                        Err(err) => {
                            warn!(action = "flush_dns", error = %err, "Tray DNS flush failed");
                            notify_tray_error(&app_handle, loc, "flush_dns", &err);
                        }
                    }
                });
            }
            "mode_hosts" | "mode_sni" | "mode_combined" => {
                let target_id = event.id.as_ref().to_string();
                let (hosts_opt, sni_guard, eff_mode) = match target_id.as_str() {
                    "mode_hosts" => (true, false, "hosts_optimize"),
                    "mode_sni" => (false, true, "sni_guard"),
                    _ => (true, true, "combined"),
                };
                let app_handle = app.clone();
                let c = core_menu.clone();
                tauri::async_runtime::spawn(async move {
                    let loc = Locale::from_tag(&c.get_locale().await);
                    let entry_count = if sni_guard {
                        match c.request(Method::GET, "/api/v1/snapshot", None).await {
                            Ok(snap) => {
                                let count = snap
                                    .pointer("/hosts/entryCount")
                                    .and_then(|v| v.as_u64())
                                    .unwrap_or(0) as usize;
                                if snapshot_requires_ca_trust_for_sni(&snap) {
                                    info!(
                                        mode = eff_mode,
                                        "Tray mode switch paused: HTTPS root CA is not system-trusted"
                                    );
                                    focus_main_window(&app_handle);
                                    let _ = app_handle.emit(
                                        "tray-cert-required",
                                        serde_json::json!({ "action": target_id }),
                                    );
                                    // Restore tray checkmarks to actual current state
                                    let cur_mode = snap
                                        .pointer("/modes/effectiveMode")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    let _ = update_tray_status(
                                        &app_handle,
                                        count > 0,
                                        count,
                                        cur_mode,
                                    );
                                    return;
                                }
                                count
                            }
                            Err(err) => {
                                warn!(action = %target_id, error = %err, "Tray mode pre-check snapshot failed");
                                notify_tray_error(&app_handle, loc, &target_id, &err);
                                return;
                            }
                        }
                    } else {
                        let guard = tray_state().read().unwrap_or_else(|e| e.into_inner());
                        guard.entry_count
                    };
                    match c
                        .request(
                            Method::PATCH,
                            "/api/v1/config",
                            Some(serde_json::json!({
                                "hostsOptimize": hosts_opt,
                                "sniGuard": sni_guard,
                            })),
                        )
                        .await
                    {
                        Ok(_) => {
                            let _ = update_tray_status(
                                &app_handle,
                                entry_count > 0,
                                entry_count,
                                eff_mode,
                            );
                            reset_tray_tooltip(&app_handle, loc);
                            info!(mode = eff_mode, "Tray mode switched");
                        }
                        Err(err) => {
                            warn!(action = %target_id, error = %err, "Tray mode switch failed");
                            notify_tray_error(&app_handle, loc, &target_id, &err);
                        }
                    }
                });
            }
            "check_updates" => {
                focus_main_window(app);
                let _ = app.emit("tray-check-updates", serde_json::json!({}));
            }
            "quit" => {
                // Honor persistCore preference: leave persistent Core running or stop session sidecar cleanly.
                let app_handle = app.clone();
                let c = core_menu.clone();
                let s = svc_menu.clone();
                let persist_core = app
                    .try_state::<crate::commands::AppState>()
                    .map(|st| {
                        st.prefs
                            .read()
                            .unwrap_or_else(|e| e.into_inner())
                            .persist_core
                    })
                    .unwrap_or(false);
                tauri::async_runtime::spawn(async move {
                    let _ = s.handle_desktop_exit(&c, persist_core, false).await;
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
    use super::{
        extract_apply_outcome_issue, snapshot_is_passthrough_sni, snapshot_requires_ca_trust,
        snapshot_requires_ca_trust_for_sni,
    };

    #[test]
    fn snapshot_requires_ca_trust_guards_untrusted_sni_guard_only_and_skips_passthrough() {
        let untrusted_sni = serde_json::json!({
            "modes": { "sniGuard": true, "hosts": false },
            "proxy": { "sniMode": "auto" },
            "ca": { "systemTrusted": false }
        });
        assert!(snapshot_requires_ca_trust(&untrusted_sni));
        assert!(snapshot_requires_ca_trust_for_sni(&untrusted_sni));
        assert!(!snapshot_is_passthrough_sni(&untrusted_sni));

        let passthrough_sni = serde_json::json!({
            "modes": { "sniGuard": true, "hosts": true },
            "config": { "proxy": { "sniMode": "passthrough" } },
            "proxy": { "sniMode": "passthrough" },
            "ca": { "systemTrusted": false }
        });
        assert!(snapshot_is_passthrough_sni(&passthrough_sni));
        assert!(!snapshot_requires_ca_trust(&passthrough_sni));
        assert!(!snapshot_requires_ca_trust_for_sni(&passthrough_sni));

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

        let skipped = extract_apply_outcome_issue(&serde_json::json!({
            "action": "apply",
            "success": true,
            "partialSuccess": false,
            "skippedNoCandidate": 2,
            "skippedRules": ["steam", "discord"]
        }))
        .unwrap();
        assert!(skipped.contains("2"));
        assert!(skipped.contains("steam"));
        assert!(skipped.contains("discord"));
    }
}
