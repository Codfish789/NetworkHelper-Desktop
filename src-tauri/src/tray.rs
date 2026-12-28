use crate::core_client::CoreClient;
use crate::i18n::Locale;
use crate::service_bridge::ServiceBridge;
use reqwest::Method;
use std::sync::{OnceLock, RwLock};
use tauri::image::Image;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
use tracing::{info, warn};

pub const MAIN_TRAY_ID: &str = "main-tray";

const EMBEDDED_TRAY_ICON_PNG: &[u8] = include_bytes!("../icons/32x32.png");

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TrayBadgeStatus {
    Active,
    Warning,
    Stopped,
}

impl TrayBadgeStatus {
    pub(crate) fn badge_rgba(self) -> [u8; 4] {
        match self {
            TrayBadgeStatus::Active => [16, 185, 129, 255], // emerald green (#10b981)
            TrayBadgeStatus::Warning => [245, 158, 11, 255], // amber (#f59e0b)
            TrayBadgeStatus::Stopped => [148, 163, 184, 255], // muted gray (#94a3b8)
        }
    }
}

/// Composites a crisp antialiased status dot with a contrasting border ring onto the bottom-right
/// corner of an RGBA tray icon buffer.
pub(crate) fn composite_status_dot(
    rgba: &[u8],
    width: u32,
    height: u32,
    status: TrayBadgeStatus,
) -> Vec<u8> {
    let expected = (width as usize)
        .saturating_mul(height as usize)
        .saturating_mul(4);
    if width < 8 || height < 8 || expected == 0 || rgba.len() != expected {
        return rgba.to_vec();
    }

    let mut out = rgba.to_vec();
    let min_dim = width.min(height) as f32;
    let radius = (min_dim * 0.21).clamp(3.0, min_dim * 0.30);
    let border_width = (min_dim * 0.055).clamp(1.0, 2.5);
    let outer_radius = radius + border_width;
    let margin = (min_dim * 0.04).clamp(1.0, 3.0);
    let cx = (width as f32 - outer_radius - margin).max(outer_radius);
    let cy = (height as f32 - outer_radius - margin).max(outer_radius);

    let fill = status.badge_rgba();
    let ring = [15u8, 23u8, 42u8, 235u8];

    let blend_pixel = |dst: &mut [u8], src: [u8; 4], coverage: f32| {
        let sa = (src[3] as f32 / 255.0) * coverage.clamp(0.0, 1.0);
        if sa <= 0.0 {
            return;
        }
        let da = dst[3] as f32 / 255.0;
        let out_a = sa + da * (1.0 - sa);
        if out_a <= 0.0 {
            dst[0] = 0;
            dst[1] = 0;
            dst[2] = 0;
            dst[3] = 0;
            return;
        }
        for c in 0..3 {
            let sc = src[c] as f32 / 255.0;
            let dc = dst[c] as f32 / 255.0;
            let oc = (sc * sa + dc * da * (1.0 - sa)) / out_a;
            dst[c] = (oc * 255.0).round().clamp(0.0, 255.0) as u8;
        }
        dst[3] = (out_a * 255.0).round().clamp(0.0, 255.0) as u8;
    };

    let y_start = (cy - outer_radius - 1.5).floor().max(0.0) as u32;
    let y_end = (cy + outer_radius + 1.5).ceil().min(height as f32) as u32;
    let x_start = (cx - outer_radius - 1.5).floor().max(0.0) as u32;
    let x_end = (cx + outer_radius + 1.5).ceil().min(width as f32) as u32;

    for y in y_start..y_end {
        for x in x_start..x_end {
            let dx = x as f32 + 0.5 - cx;
            let dy = y as f32 + 0.5 - cy;
            let dist = (dx * dx + dy * dy).sqrt();
            let idx = ((y as usize) * (width as usize) + (x as usize)) * 4;
            if dist <= outer_radius + 0.75 {
                let outer_cov = (outer_radius + 0.5 - dist).clamp(0.0, 1.0);
                if outer_cov > 0.0 {
                    blend_pixel(&mut out[idx..idx + 4], ring, outer_cov);
                }
                let inner_cov = (radius + 0.5 - dist).clamp(0.0, 1.0);
                if inner_cov > 0.0 {
                    blend_pixel(&mut out[idx..idx + 4], fill, inner_cov);
                }
            }
        }
    }
    out
}

fn base_tray_icon_rgba() -> Option<(Vec<u8>, u32, u32)> {
    static BASE: OnceLock<Option<(Vec<u8>, u32, u32)>> = OnceLock::new();
    BASE.get_or_init(|| {
        Image::from_bytes(EMBEDDED_TRAY_ICON_PNG)
            .ok()
            .map(|img| (img.rgba().to_vec(), img.width(), img.height()))
    })
    .clone()
}

fn build_badged_tray_icon(app: &AppHandle, status: TrayBadgeStatus) -> Option<Image<'static>> {
    if let Some((rgba, w, h)) = base_tray_icon_rgba() {
        let composited = composite_status_dot(&rgba, w, h, status);
        return Some(Image::new_owned(composited, w, h));
    }
    app.default_window_icon().map(|icon| {
        let composited = composite_status_dot(icon.rgba(), icon.width(), icon.height(), status);
        Image::new_owned(composited, icon.width(), icon.height())
    })
}

#[derive(Debug, Clone)]
struct TrayStatusState {
    locale: Locale,
    active: bool,
    warning: bool,
    action_warning: bool,
    entry_count: usize,
    effective_mode: String,
}

impl Default for TrayStatusState {
    fn default() -> Self {
        Self {
            locale: Locale::detect_system(),
            active: false,
            warning: false,
            action_warning: false,
            entry_count: 0,
            effective_mode: String::new(),
        }
    }
}

impl TrayStatusState {
    fn clear_action_warning(&mut self) {
        self.action_warning = false;
    }

    fn badge_status(&self) -> TrayBadgeStatus {
        if self.warning || self.action_warning {
            TrayBadgeStatus::Warning
        } else if self.active && self.entry_count > 0 {
            TrayBadgeStatus::Active
        } else {
            TrayBadgeStatus::Stopped
        }
    }
}

fn tray_state() -> &'static RwLock<TrayStatusState> {
    static STATE: OnceLock<RwLock<TrayStatusState>> = OnceLock::new();
    STATE.get_or_init(|| RwLock::new(TrayStatusState::default()))
}

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
enum TrayMenuDescriptor {
    Item {
        id: &'static str,
        label: String,
        enabled: bool,
    },
    Submenu {
        id: &'static str,
        label: String,
        items: Vec<(&'static str, String, bool)>,
    },
    Separator,
}

#[cfg(test)]
fn describe_tray_menu(state: &TrayStatusState) -> Vec<TrayMenuDescriptor> {
    let s = state.locale.tray_strings();
    let status_text = state
        .locale
        .format_tray_status(state.active, state.entry_count);
    let primary_label = state
        .locale
        .format_tray_primary_action(state.active, state.entry_count);
    vec![
        TrayMenuDescriptor::Item {
            id: "status",
            label: status_text,
            enabled: false,
        },
        TrayMenuDescriptor::Separator,
        TrayMenuDescriptor::Item {
            id: "open",
            label: s.open.to_string(),
            enabled: true,
        },
        TrayMenuDescriptor::Item {
            id: "optimize",
            label: primary_label.to_string(),
            enabled: true,
        },
        TrayMenuDescriptor::Item {
            id: "restore",
            label: s.stop.to_string(),
            enabled: true,
        },
        TrayMenuDescriptor::Submenu {
            id: "mode_menu",
            label: s.mode_menu.to_string(),
            items: vec![
                (
                    "mode_hosts",
                    s.mode_hosts.to_string(),
                    state.effective_mode == "hosts_optimize",
                ),
                (
                    "mode_sni",
                    s.mode_sni.to_string(),
                    state.effective_mode == "sni_guard",
                ),
                (
                    "mode_combined",
                    s.mode_combined.to_string(),
                    state.effective_mode == "combined",
                ),
            ],
        },
        TrayMenuDescriptor::Item {
            id: "flush_dns",
            label: s.flush_dns.to_string(),
            enabled: true,
        },
        TrayMenuDescriptor::Separator,
        TrayMenuDescriptor::Item {
            id: "quit",
            label: s.quit.to_string(),
            enabled: true,
        },
    ]
}

fn build_tray_menu(app: &AppHandle, state: &TrayStatusState) -> tauri::Result<Menu<tauri::Wry>> {
    let s = state.locale.tray_strings();
    let status_text = state
        .locale
        .format_tray_status(state.active, state.entry_count);
    let primary_label = state
        .locale
        .format_tray_primary_action(state.active, state.entry_count);

    let status = MenuItem::with_id(app, "status", status_text, false, None::<&str>)?;
    let sep1 = PredefinedMenuItem::separator(app)?;
    let show = MenuItem::with_id(app, "open", s.open, true, None::<&str>)?;
    let optimize = MenuItem::with_id(app, "optimize", primary_label, true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "restore", s.stop, true, None::<&str>)?;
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
    let mode_submenu = Submenu::with_id_and_items(
        app,
        "mode_menu",
        s.mode_menu,
        true,
        &[&mode_hosts, &mode_sni, &mode_combined],
    )?;
    let flush_dns = MenuItem::with_id(app, "flush_dns", s.flush_dns, true, None::<&str>)?;
    let sep2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", s.quit, true, None::<&str>)?;

    Menu::with_items(
        app,
        &[
            &status,
            &sep1,
            &show,
            &optimize,
            &stop,
            &mode_submenu,
            &flush_dns,
            &sep2,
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
            .format_tray_tooltip(state.active, state.entry_count);
        let _ = tray.set_tooltip(Some(tooltip));
        if let Some(icon) = build_badged_tray_icon(app, state.badge_status()) {
            let _ = tray.set_icon(Some(icon));
        }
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
    warning: Option<bool>,
) -> Result<(), String> {
    let normalized_mode = effective_mode.trim().to_ascii_lowercase();
    let snap = {
        let mut guard = tray_state().write().unwrap_or_else(|e| e.into_inner());
        guard.active = active && entry_count > 0;
        guard.entry_count = entry_count;
        guard.effective_mode = normalized_mode;
        if let Some(w) = warning {
            guard.warning = w;
        }
        guard.clone()
    };
    apply_tray_state(app, &snap)
}

fn mapping_count(snapshot: &serde_json::Value) -> usize {
    ["/hosts/entryCount", "/hosts/dynamicEntryCount"]
        .iter()
        .filter_map(|key| snapshot.pointer(key)?.as_u64())
        .fold(0u64, u64::saturating_add) as usize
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
    let snap = {
        let mut guard = tray_state().write().unwrap_or_else(|e| e.into_inner());
        guard.clear_action_warning();
        guard.clone()
    };
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let _ = tray.set_tooltip(Some(
            locale.format_tray_tooltip(snap.active, snap.entry_count),
        ));
        if let Some(icon) = build_badged_tray_icon(app, snap.badge_status()) {
            let _ = tray.set_icon(Some(icon));
        }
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
    {
        let mut guard = tray_state().write().unwrap_or_else(|e| e.into_inner());
        guard.action_warning = true;
    }
    if let Some(tray) = app.tray_by_id(MAIN_TRAY_ID) {
        let _ = tray.set_tooltip(Some(locale.format_tray_error_tooltip(message)));
        if let Some(icon) = build_badged_tray_icon(app, TrayBadgeStatus::Warning) {
            let _ = tray.set_icon(Some(icon));
        }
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
    let menu = build_tray_menu(app, &initial_state)?;

    let mut builder = TrayIconBuilder::with_id(MAIN_TRAY_ID)
        .menu(&menu)
        .tooltip(initial_state.locale.format_tray_tooltip(false, 0));

    if let Some(icon) = build_badged_tray_icon(app, initial_state.badge_status()) {
        builder = builder.icon(icon);
    } else if let Some(icon) = app.default_window_icon() {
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
                                let count = mapping_count(&snap);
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
                                        None,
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
                                None,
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
        base_tray_icon_rgba, composite_status_dot, describe_tray_menu, extract_apply_outcome_issue,
        snapshot_is_passthrough_sni, snapshot_requires_ca_trust,
        snapshot_requires_ca_trust_for_sni, TrayBadgeStatus, TrayMenuDescriptor, TrayStatusState,
    };
    use crate::i18n::Locale;

    #[test]
    fn opening_window_clears_only_transient_warnings_and_counts_dynamic_routes() {
        let mut state = TrayStatusState {
            action_warning: true,
            warning: true,
            ..TrayStatusState::default()
        };
        state.clear_action_warning();
        assert_eq!(state.badge_status(), TrayBadgeStatus::Warning);
        state.warning = false;
        assert_eq!(state.badge_status(), TrayBadgeStatus::Stopped);
        let snap = serde_json::json!({"hosts":{"entryCount":0,"dynamicEntryCount":3}});
        assert_eq!(super::mapping_count(&snap), 3);
        assert_eq!(
            super::mapping_count(&serde_json::json!({"hosts":{"entryCount":4}})),
            4
        );
    }

    #[test]
    fn concise_tray_menu_layout_uses_mode_submenu_and_dynamic_start_update() {
        let idle = TrayStatusState {
            action_warning: false,
            locale: Locale::ZhCN,
            active: false,
            warning: false,
            entry_count: 0,
            effective_mode: "combined".into(),
        };
        let idle_items = describe_tray_menu(&idle);
        assert_eq!(idle_items.len(), 9); // 1 header + 2 separators + 6 actions/submenu
        assert_eq!(
            idle_items[0],
            TrayMenuDescriptor::Item {
                id: "status",
                label: "未启用".into(),
                enabled: false,
            }
        );
        assert_eq!(idle_items[1], TrayMenuDescriptor::Separator);
        assert_eq!(
            idle_items[2],
            TrayMenuDescriptor::Item {
                id: "open",
                label: "打开".into(),
                enabled: true,
            }
        );
        assert_eq!(
            idle_items[3],
            TrayMenuDescriptor::Item {
                id: "optimize",
                label: "开始".into(),
                enabled: true,
            }
        );
        assert_eq!(
            idle_items[4],
            TrayMenuDescriptor::Item {
                id: "restore",
                label: "还原映射".into(),
                enabled: true,
            }
        );
        assert_eq!(
            idle_items[5],
            TrayMenuDescriptor::Submenu {
                id: "mode_menu",
                label: "模式".into(),
                items: vec![
                    ("mode_hosts", "Hosts".into(), false),
                    ("mode_sni", "SNI".into(), false),
                    ("mode_combined", "组合".into(), true),
                ],
            }
        );
        assert_eq!(
            idle_items[6],
            TrayMenuDescriptor::Item {
                id: "flush_dns",
                label: "刷新 DNS".into(),
                enabled: true,
            }
        );
        assert_eq!(idle_items[7], TrayMenuDescriptor::Separator);
        assert_eq!(
            idle_items[8],
            TrayMenuDescriptor::Item {
                id: "quit",
                label: "退出".into(),
                enabled: true,
            }
        );

        // Active state switches status header to "Active (83)" and Start -> Update, with no Check for Updates item.
        let active = TrayStatusState {
            action_warning: false,
            locale: Locale::EnUS,
            active: true,
            warning: false,
            entry_count: 83,
            effective_mode: "sni_guard".into(),
        };
        let active_items = describe_tray_menu(&active);
        assert_eq!(
            active_items[0],
            TrayMenuDescriptor::Item {
                id: "status",
                label: "Active (83)".into(),
                enabled: false,
            }
        );
        assert_eq!(
            active_items[3],
            TrayMenuDescriptor::Item {
                id: "optimize",
                label: "Update".into(),
                enabled: true,
            }
        );
        assert!(active_items.iter().all(|item| !matches!(
            item,
            TrayMenuDescriptor::Item {
                id: "check_updates",
                ..
            }
        )));
    }

    #[test]
    fn composite_status_dot_paints_distinct_active_warning_and_stopped_badges() {
        let (base_rgba, width, height) =
            base_tray_icon_rgba().expect("embedded 32x32 tray PNG must decode");
        assert_eq!(width, 32);
        assert_eq!(height, 32);
        assert_eq!(base_rgba.len(), 32 * 32 * 4);

        let active = composite_status_dot(&base_rgba, width, height, TrayBadgeStatus::Active);
        let warning = composite_status_dot(&base_rgba, width, height, TrayBadgeStatus::Warning);
        let stopped = composite_status_dot(&base_rgba, width, height, TrayBadgeStatus::Stopped);

        assert_eq!(active.len(), base_rgba.len());
        assert_ne!(active, base_rgba);
        assert_ne!(active, warning);
        assert_ne!(active, stopped);
        assert_ne!(warning, stopped);

        // Verify dot center pixel in bottom-right quadrant reflects each status color cleanly.
        let sample_x = (width as f32 - 32.0 * 0.21 - 32.0 * 0.055 - 1.28).round() as usize;
        let sample_y = (height as f32 - 32.0 * 0.21 - 32.0 * 0.055 - 1.28).round() as usize;
        let idx = (sample_y * width as usize + sample_x) * 4;
        // Emerald green: G > R and G > B
        assert!(active[idx + 1] > active[idx] && active[idx + 1] > active[idx + 2]);
        assert_eq!(active[idx + 3], 255);
        // Amber: R > G > B
        assert!(warning[idx] > warning[idx + 1] && warning[idx + 1] > warning[idx + 2]);
        assert_eq!(warning[idx + 3], 255);
        // Muted slate gray: B >= G >= R and balanced neutral tone
        assert!(stopped[idx + 2] >= stopped[idx + 1] && stopped[idx + 1] >= stopped[idx]);
        assert_eq!(stopped[idx + 3], 255);

        // Top-left corner stays untouched by the bottom-right status dot.
        assert_eq!(&active[0..4], &base_rgba[0..4]);

        // Malformed / tiny buffers return unchanged without panicking.
        let tiny = vec![1, 2, 3, 4];
        assert_eq!(
            composite_status_dot(&tiny, 1, 1, TrayBadgeStatus::Active),
            tiny
        );
        assert_eq!(
            composite_status_dot(&tiny, 32, 32, TrayBadgeStatus::Active),
            tiny
        );

        // State-to-badge mapping precedence: Warning > Active > Stopped.
        let mut st = TrayStatusState::default();
        assert_eq!(st.badge_status(), TrayBadgeStatus::Stopped);
        st.active = true;
        st.entry_count = 3;
        assert_eq!(st.badge_status(), TrayBadgeStatus::Active);
        st.warning = true;
        assert_eq!(st.badge_status(), TrayBadgeStatus::Warning);
    }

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
