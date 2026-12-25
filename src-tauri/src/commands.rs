use crate::core_client::{CoreClient, SLOW_REQUEST_TIMEOUT_SECS};
use crate::i18n::Locale;
use crate::logging::{
    desktop_logs_snapshot, export_and_open_core_logs_snapshot, is_path_under_system_core_dir,
    is_unprivileged_desktop_process, normalize_log_level, open_known_logs_dir,
    set_desktop_log_level, DesktopLogsSnapshot,
};
use crate::prefs::{
    is_native_autostart_enabled, save_preferences, save_text_file_to_downloads,
    set_native_autostart, DesktopPreferences,
};
use crate::service_bridge::{EnsureEngineReadyResult, ServiceBridge};
use crate::tray::{update_tray_locale, update_tray_status};
use crate::updater::{
    cancel_update_download, check_core_update as run_check_core_update,
    check_desktop_update as run_check_desktop_update,
    download_and_install_update as run_download_and_install_update, CoreUpdateCheckResult,
    UpdateCheckResult, UpdateInstallResult,
};
use reqwest::Method;
use serde_json::Value;
use std::sync::{Arc, RwLock};
use std::time::Duration;
use tauri::{AppHandle, State};

pub struct AppState {
    pub core: CoreClient,
    pub service: ServiceBridge,
    pub prefs: Arc<RwLock<DesktopPreferences>>,
}

fn require_non_empty_id<'a>(raw: &'a str, field: &str) -> Result<&'a str, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return Err(format!("{} must be 1..160 characters", field));
    }
    if trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(format!(
            "{} contains forbidden path-traversal or control characters",
            field
        ));
    }
    Ok(trimmed)
}

/// Percent-encodes a single URL path segment or query value so user-supplied IDs cannot perform path traversal
/// or inject extra query parameters into Control API requests.
pub fn encode_uri_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for b in raw.as_bytes() {
        let unreserved = b.is_ascii_alphanumeric() || matches!(*b, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

#[tauri::command]
pub async fn set_ui_locale(
    app: AppHandle,
    state: State<'_, AppState>,
    locale: String,
) -> Result<String, String> {
    let normalized = Locale::from_tag(&locale).as_str().to_string();
    state.core.set_locale(&normalized).await;
    update_tray_locale(&app, &normalized)?;
    Ok(normalized)
}

#[tauri::command]
pub fn tray_update_status(
    app: AppHandle,
    active: bool,
    entry_count: usize,
    effective_mode: String,
    warning: Option<bool>,
) -> Result<(), String> {
    update_tray_status(&app, active, entry_count, &effective_mode, warning)
}

#[tauri::command]
pub async fn core_snapshot(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/snapshot", None)
        .await
}

#[tauri::command]
pub async fn core_doctor(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/doctor", None)
        .await
}

fn build_diagnose_domain_payload(domain: &str, fresh: Option<bool>) -> Result<Value, String> {
    let trimmed = domain.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return Err("domain must be 1..255 characters".into());
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#' | '@'))
    {
        return Err(
            "domain contains forbidden whitespace, separator, or control characters".into(),
        );
    }
    let mut payload = serde_json::Map::new();
    payload.insert("domain".into(), Value::String(trimmed.to_string()));
    if let Some(is_fresh) = fresh {
        payload.insert("fresh".into(), Value::Bool(is_fresh));
    }
    Ok(Value::Object(payload))
}

#[tauri::command]
pub async fn core_diagnose_domain(
    state: State<'_, AppState>,
    domain: String,
    fresh: Option<bool>,
) -> Result<Value, String> {
    let payload = build_diagnose_domain_payload(&domain, fresh)?;
    state
        .core
        .request_with_timeout(
            Method::POST,
            "/api/v1/diagnostics/domain",
            Some(payload),
            Duration::from_secs(crate::core_client::DEFAULT_REQUEST_TIMEOUT_SECS),
        )
        .await
}

fn build_core_logs_path(
    level: Option<&str>,
    min_level: Option<&str>,
    component: Option<&str>,
    query: Option<&str>,
    limit: Option<u32>,
    since_seq: Option<i64>,
) -> String {
    let bounded = limit.unwrap_or(500).clamp(1, 2000);
    let mut params = Vec::with_capacity(6);
    if let Some(v) = level.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(format!("level={}", encode_uri_component(v)));
    }
    if let Some(v) = min_level.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(format!("minLevel={}", encode_uri_component(v)));
    }
    if let Some(v) = component.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(format!("component={}", encode_uri_component(v)));
    }
    if let Some(v) = query.map(str::trim).filter(|s| !s.is_empty()) {
        params.push(format!("q={}", encode_uri_component(v)));
    }
    params.push(format!("limit={}", bounded));
    if let Some(seq) = since_seq.filter(|&s| s > 0) {
        params.push(format!("sinceSeq={}", seq));
    }
    format!("/api/v1/logs?{}", params.join("&"))
}

#[tauri::command]
pub async fn core_logs(
    state: State<'_, AppState>,
    level: Option<String>,
    min_level: Option<String>,
    component: Option<String>,
    query: Option<String>,
    limit: Option<u32>,
    since_seq: Option<i64>,
) -> Result<Value, String> {
    let path = build_core_logs_path(
        level.as_deref(),
        min_level.as_deref(),
        component.as_deref(),
        query.as_deref(),
        limit,
        since_seq,
    );
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_clear_logs(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::DELETE, "/api/v1/logs", None)
        .await
}

#[tauri::command]
pub async fn desktop_logs() -> Result<DesktopLogsSnapshot, String> {
    Ok(desktop_logs_snapshot())
}

#[tauri::command]
pub async fn open_logs_folder(state: State<'_, AppState>, scope: String) -> Result<String, String> {
    let normalized = scope.trim().to_ascii_lowercase();
    match normalized.as_str() {
        "desktop" => tokio::task::spawn_blocking(|| open_known_logs_dir("desktop", None))
            .await
            .map_err(|e| format!("open logs folder task failed: {}", e))?,
        "core" => {
            let ep = state.core.get_endpoint().await;
            let snap = state
                .core
                .request(Method::GET, "/api/v1/snapshot", None)
                .await
                .ok();
            let core_log_path = snap.as_ref().and_then(|val| {
                val.pointer("/logging/filePath")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .or_else(|| {
                        val.pointer("/info/paths/dataDir")
                            .and_then(|v| v.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(|dir| {
                                std::path::PathBuf::from(dir)
                                    .join("logs")
                                    .join("core.log")
                                    .to_string_lossy()
                                    .to_string()
                            })
                    })
            });

            let snap_mode_is_service = snap
                .as_ref()
                .and_then(|val| val.pointer("/info/mode"))
                .and_then(|v| v.as_str())
                .map(|m| m.eq_ignore_ascii_case("service"))
                .unwrap_or(false);
            let is_service_core = ep.mode.eq_ignore_ascii_case("service")
                || snap_mode_is_service
                || is_path_under_system_core_dir(core_log_path.as_deref());

            // Keep Core's SYSTEM/root log directory strictly admin-private.
            // When Desktop runs unprivileged against Service Mode, NEVER open Explorer on
            // admin-private ProgramData (which invites UAC DACL mutation); instead export
            // recent Core logs via the authenticated Control API into user-private core-exports/.
            let export_directly = is_service_core && is_unprivileged_desktop_process();
            if !export_directly {
                let path_clone = core_log_path.clone();
                let direct_res = tokio::task::spawn_blocking(move || {
                    open_known_logs_dir("core", path_clone.as_deref())
                })
                .await
                .map_err(|e| format!("open logs folder task failed: {}", e))?;
                match direct_res {
                    Ok(opened) => return Ok(opened),
                    Err(open_err) => {
                        let lower = open_err.to_ascii_lowercase();
                        let is_access_issue = lower.contains("access")
                            || lower.contains("permission")
                            || lower.contains("denied")
                            || lower.contains("not readable")
                            || lower.contains("os error 5")
                            || lower.contains("os error 13");
                        if !is_access_issue {
                            return Err(open_err);
                        }
                    }
                }
            }

            let logs_payload = state
                .core
                .request(Method::GET, "/api/v1/logs?limit=2000", None)
                .await
                .map_err(|e| {
                    format!(
                        "Core system log folder is admin-private and exporting via Control API failed: {}",
                        e
                    )
                })?;
            tokio::task::spawn_blocking(move || export_and_open_core_logs_snapshot(&logs_payload))
                .await
                .map_err(|e| format!("export core logs task failed: {}", e))?
        }
        other => Err(format!(
            "unsupported logs folder scope '{}' (expected 'core' or 'desktop')",
            other
        )),
    }
}

#[tauri::command]
pub async fn core_support_bundle(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/support-bundle", None)
        .await
}

fn build_download_log_file_path(file: Option<&str>) -> Result<String, String> {
    match file.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let name = require_non_empty_id(raw, "file")?;
            Ok(format!(
                "/api/v1/logs/download?file={}",
                encode_uri_component(name)
            ))
        }
        None => Ok("/api/v1/logs/download".to_string()),
    }
}

#[tauri::command]
pub async fn core_download_log_file(
    state: State<'_, AppState>,
    file: Option<String>,
) -> Result<String, String> {
    let path = build_download_log_file_path(file.as_deref())?;
    state.core.get_text(&path).await
}

fn build_audit_path(limit: Option<u32>) -> String {
    match limit {
        Some(n) => format!("/api/v1/audit?limit={}", n.clamp(1, 2000)),
        None => "/api/v1/audit".to_string(),
    }
}

#[tauri::command]
pub async fn core_list_audit(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let path = build_audit_path(limit);
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_list_jobs(state: State<'_, AppState>) -> Result<Value, String> {
    state.core.request(Method::GET, "/api/v1/jobs", None).await
}

#[tauri::command]
pub async fn core_reset_state(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/state/reset",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_hosts_backups(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/hosts/backups", None)
        .await
}

#[tauri::command]
pub async fn core_get_hosts_backup(
    state: State<'_, AppState>,
    backup_id: String,
) -> Result<Value, String> {
    let id = require_non_empty_id(&backup_id, "backupId")?;
    let path = format!("/api/v1/hosts/backups/{}", encode_uri_component(id));
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_flush_hosts(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/hosts/flush",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_get_hosts_raw(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/hosts/raw", None)
        .await
}

#[tauri::command]
pub async fn core_save_hosts_raw(
    state: State<'_, AppState>,
    content: String,
    expected_digest: Option<String>,
    create_backup: Option<bool>,
    flush_dns: Option<bool>,
) -> Result<Value, String> {
    let mut payload = serde_json::Map::new();
    payload.insert("content".into(), Value::String(content));
    if let Some(d) = expected_digest.filter(|s| !s.trim().is_empty()) {
        payload.insert("expectedDigest".into(), Value::String(d.trim().to_string()));
    }
    if let Some(backup) = create_backup {
        payload.insert("createBackup".into(), Value::Bool(backup));
    }
    if let Some(flush) = flush_dns {
        payload.insert("flushDns".into(), Value::Bool(flush));
    }
    state
        .core
        .request(
            Method::PUT,
            "/api/v1/hosts/raw",
            Some(Value::Object(payload)),
        )
        .await
}

#[tauri::command]
pub async fn core_restore_backup(
    state: State<'_, AppState>,
    backup_id: String,
) -> Result<Value, String> {
    let id = require_non_empty_id(&backup_id, "backupId")?;
    let path = format!("/api/v1/hosts/restore/{}", encode_uri_component(id));
    state
        .core
        .request(Method::POST, &path, Some(serde_json::json!({})))
        .await
}

fn build_probe_job_payload(
    rule_ids: Option<Vec<String>>,
    fresh: bool,
    with_speed: bool,
    force: Option<bool>,
) -> Value {
    let mut payload = serde_json::Map::new();
    payload.insert(
        "ruleIds".into(),
        Value::Array(
            rule_ids
                .unwrap_or_default()
                .into_iter()
                .map(Value::String)
                .collect(),
        ),
    );
    payload.insert("fresh".into(), Value::Bool(fresh));
    payload.insert("withSpeed".into(), Value::Bool(with_speed));
    // Only emit `force` when explicitly true so older Core releases using strict decoding remain compatible.
    if force == Some(true) {
        payload.insert("force".into(), Value::Bool(true));
    }
    payload.insert("source".into(), Value::String("desktop".into()));
    Value::Object(payload)
}

fn build_restore_hosts_payload(from_backup: bool, restore_initial: Option<bool>) -> Value {
    let mut payload = serde_json::Map::new();
    payload.insert("fromBackup".into(), Value::Bool(from_backup));
    if restore_initial == Some(true) {
        payload.insert("restoreInitial".into(), Value::Bool(true));
    }
    Value::Object(payload)
}

#[tauri::command]
pub async fn core_start_probe(
    state: State<'_, AppState>,
    rule_ids: Option<Vec<String>>,
    fresh: bool,
    with_speed: bool,
    force: Option<bool>,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/jobs/probe",
            Some(build_probe_job_payload(rule_ids, fresh, with_speed, force)),
        )
        .await
}

#[tauri::command]
pub async fn core_start_apply(
    state: State<'_, AppState>,
    rule_ids: Option<Vec<String>>,
    fresh: bool,
    with_speed: bool,
    force: Option<bool>,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/hosts/apply",
            Some(build_probe_job_payload(rule_ids, fresh, with_speed, force)),
        )
        .await
}

#[tauri::command]
pub async fn core_start_preview(
    state: State<'_, AppState>,
    rule_ids: Option<Vec<String>>,
    fresh: bool,
    with_speed: bool,
    force: Option<bool>,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/apply/previews",
            Some(build_probe_job_payload(rule_ids, fresh, with_speed, force)),
        )
        .await
}

#[tauri::command]
pub async fn core_commit_preview(
    state: State<'_, AppState>,
    plan_id: String,
) -> Result<Value, String> {
    let pid = require_non_empty_id(&plan_id, "planId")?;
    state
        .core
        .request(
            Method::POST,
            &format!(
                "/api/v1/apply/previews/{}/commit",
                encode_uri_component(pid)
            ),
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_restore_hosts(
    state: State<'_, AppState>,
    from_backup: bool,
    restore_initial: Option<bool>,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/hosts/restore",
            Some(build_restore_hosts_payload(from_backup, restore_initial)),
        )
        .await
}

#[tauri::command]
pub async fn core_start_health(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/jobs/health",
            Some(serde_json::json!({ "source": "desktop" })),
        )
        .await
}

#[tauri::command]
pub async fn core_start_resolvers(
    state: State<'_, AppState>,
    domain: Option<String>,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/jobs/resolvers",
            Some(serde_json::json!({
                "domain": domain.unwrap_or_else(|| "store.steampowered.com".into()),
                "source": "desktop"
            })),
        )
        .await
}

#[tauri::command]
pub async fn core_cancel_job(state: State<'_, AppState>, job_id: String) -> Result<Value, String> {
    let jid = require_non_empty_id(&job_id, "jobId")?;
    state
        .core
        .request(
            Method::POST,
            &format!("/api/v1/jobs/{}/cancel", encode_uri_component(jid)),
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_upsert_rule(state: State<'_, AppState>, rule: Value) -> Result<Value, String> {
    state
        .core
        .request(Method::POST, "/api/v1/rules", Some(rule))
        .await
}

#[tauri::command]
pub async fn core_patch_rule(
    state: State<'_, AppState>,
    id: String,
    patch: Value,
) -> Result<Value, String> {
    let rid = require_non_empty_id(&id, "ruleId")?;
    state
        .core
        .request(
            Method::PATCH,
            &format!("/api/v1/rules/{}", encode_uri_component(rid)),
            Some(patch),
        )
        .await
}

#[tauri::command]
pub async fn core_delete_rule(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let rid = require_non_empty_id(&id, "ruleId")?;
    state
        .core
        .request(
            Method::DELETE,
            &format!("/api/v1/rules/{}", encode_uri_component(rid)),
            None,
        )
        .await
}

#[tauri::command]
pub async fn core_reset_rule(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let rid = require_non_empty_id(&id, "ruleId")?;
    state
        .core
        .request(
            Method::POST,
            &format!("/api/v1/rules/{}/reset", encode_uri_component(rid)),
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_reset_builtin_rules(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/rules/reset-builtins",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_toggle_group(
    state: State<'_, AppState>,
    group: String,
    enabled: bool,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/rules/group-toggle",
            Some(serde_json::json!({ "group": group, "enabled": enabled })),
        )
        .await
}

#[tauri::command]
pub async fn core_import_rules(
    state: State<'_, AppState>,
    content: Option<String>,
    url: Option<String>,
    expected_sha256: Option<String>,
    ed25519_public_key: Option<String>,
    signature: Option<String>,
    allow_overwrite: Option<bool>,
) -> Result<Value, String> {
    let mut payload = serde_json::Map::new();
    if let Some(c) = content.filter(|s| !s.trim().is_empty()) {
        payload.insert("content".into(), Value::String(c));
    }
    if let Some(u) = url.filter(|s| !s.trim().is_empty()) {
        payload.insert("url".into(), Value::String(u));
    }
    if let Some(h) = expected_sha256.filter(|s| !s.trim().is_empty()) {
        payload.insert("expectedSha256".into(), Value::String(h.trim().to_string()));
    }
    if let Some(pk) = ed25519_public_key.filter(|s| !s.trim().is_empty()) {
        payload.insert(
            "ed25519PublicKey".into(),
            Value::String(pk.trim().to_string()),
        );
    }
    if let Some(sig) = signature.filter(|s| !s.trim().is_empty()) {
        payload.insert("signature".into(), Value::String(sig.trim().to_string()));
    }
    if allow_overwrite == Some(true) {
        payload.insert("allowOverwrite".into(), Value::Bool(true));
    }
    let timeout = if payload.contains_key("url") {
        Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
    } else {
        Duration::from_secs(crate::core_client::DEFAULT_REQUEST_TIMEOUT_SECS)
    };
    state
        .core
        .request_with_timeout(
            Method::POST,
            "/api/v1/rules/import",
            Some(Value::Object(payload)),
            timeout,
        )
        .await
}

#[tauri::command]
pub async fn core_export_rules(state: State<'_, AppState>) -> Result<String, String> {
    state.core.get_text("/api/v1/rules/export").await
}

#[tauri::command]
pub async fn core_patch_config(state: State<'_, AppState>, patch: Value) -> Result<Value, String> {
    state
        .core
        .request(Method::PATCH, "/api/v1/config", Some(patch))
        .await
}

#[tauri::command]
pub async fn core_proxy_action(
    state: State<'_, AppState>,
    action: String,
) -> Result<Value, String> {
    let path = match action.as_str() {
        "start" => "/api/v1/proxy/start",
        "stop" => "/api/v1/proxy/stop",
        "restart" => "/api/v1/proxy/restart",
        _ => return Err(format!("invalid proxy action: {}", action)),
    };
    state
        .core
        .request(Method::POST, path, Some(serde_json::json!({})))
        .await
}

#[tauri::command]
pub async fn core_proxy_upstreams(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/proxy/upstreams", None)
        .await
}

#[tauri::command]
pub async fn core_proxy_sni_cache(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/proxy/sni-cache", None)
        .await
}

fn build_proxy_stats_path(limit: Option<u32>) -> String {
    match limit {
        Some(n) => format!("/api/v1/proxy/stats?limit={}", n.clamp(1, 500)),
        None => "/api/v1/proxy/stats".to_string(),
    }
}

#[tauri::command]
pub async fn core_proxy_stats(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let path = build_proxy_stats_path(limit);
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_reset_proxy_stats(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::DELETE, "/api/v1/proxy/stats", None)
        .await
}

fn build_diagnostics_history_path(limit: Option<u32>) -> String {
    match limit {
        Some(n) => format!("/api/v1/diagnostics/history?limit={}", n.clamp(1, 500)),
        None => "/api/v1/diagnostics/history".to_string(),
    }
}

#[tauri::command]
pub async fn core_diagnostics_history(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let path = build_diagnostics_history_path(limit);
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_ca_firefox_policy(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/ca/firefox-policy", None)
        .await
}

#[tauri::command]
pub async fn core_alerts_test(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/alerts/test",
            Some(serde_json::json!({})),
        )
        .await
}

fn build_dns_resolve_path(domain: &str, fresh: Option<bool>) -> Result<String, String> {
    let trimmed = domain.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return Err("domain must be 1..255 characters".into());
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '\\' | '?' | '#' | '@'))
    {
        return Err(
            "domain contains forbidden whitespace, separator, or control characters".into(),
        );
    }
    let mut path = format!(
        "/api/v1/dns/resolve?domain={}",
        encode_uri_component(trimmed)
    );
    if let Some(is_fresh) = fresh {
        path.push_str(if is_fresh {
            "&fresh=true"
        } else {
            "&fresh=false"
        });
    }
    Ok(path)
}

#[tauri::command]
pub async fn core_resolve_dns(
    state: State<'_, AppState>,
    domain: String,
    fresh: Option<bool>,
) -> Result<Value, String> {
    let path = build_dns_resolve_path(&domain, fresh)?;
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_clear_dns_cache(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/dns/cache/clear",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_download_ca_cert(state: State<'_, AppState>) -> Result<String, String> {
    state.core.get_text("/api/v1/ca/cert").await
}

#[tauri::command]
pub async fn core_ca_action(state: State<'_, AppState>, action: String) -> Result<Value, String> {
    let path = match action.as_str() {
        "init" => "/api/v1/ca/init",
        "install" => "/api/v1/ca/install",
        "remove" => "/api/v1/ca/remove",
        _ => return Err(format!("invalid CA action: {}", action)),
    };
    state
        .core
        .request(Method::POST, path, Some(serde_json::json!({})))
        .await
}

#[tauri::command]
pub async fn core_ca_rotate(
    state: State<'_, AppState>,
    reinstall_trust: Option<bool>,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/ca/rotate",
            Some(serde_json::json!({ "reinstallTrust": reinstall_trust.unwrap_or(false) })),
        )
        .await
}

#[tauri::command]
pub async fn core_redirect_action(
    state: State<'_, AppState>,
    action: String,
) -> Result<Value, String> {
    let path = match action.as_str() {
        "install" => "/api/v1/redirect/install",
        "remove" => "/api/v1/redirect/remove",
        _ => return Err(format!("invalid redirect action: {}", action)),
    };
    state
        .core
        .request(Method::POST, path, Some(serde_json::json!({})))
        .await
}

#[tauri::command]
pub async fn core_scheduler_action(
    state: State<'_, AppState>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let path = match action.as_str() {
        "start" => "/api/v1/scheduler/start",
        "stop" => "/api/v1/scheduler/stop",
        _ => return Err(format!("invalid scheduler action: {}", action)),
    };
    state
        .core
        .request(
            Method::POST,
            path,
            Some(payload.unwrap_or_else(|| serde_json::json!({}))),
        )
        .await
}

fn build_cloudflare_refresh_path(provider: Option<&str>) -> Result<String, String> {
    match provider.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => {
            let pid = require_non_empty_id(raw, "provider")?;
            Ok(format!(
                "/api/v1/cloudflare/refresh?provider={}",
                encode_uri_component(pid)
            ))
        }
        None => Ok("/api/v1/cloudflare/refresh".to_string()),
    }
}

#[tauri::command]
pub async fn core_cloudflare_refresh(
    state: State<'_, AppState>,
    provider: Option<String>,
) -> Result<Value, String> {
    let path = build_cloudflare_refresh_path(provider.as_deref())?;
    state
        .core
        .request_with_timeout(
            Method::POST,
            &path,
            Some(serde_json::json!({})),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS),
        )
        .await
}

#[tauri::command]
pub async fn core_upsert_subscription(
    state: State<'_, AppState>,
    subscription: Value,
) -> Result<Value, String> {
    state
        .core
        .request(Method::POST, "/api/v1/subscriptions", Some(subscription))
        .await
}

#[tauri::command]
pub async fn core_patch_subscription(
    state: State<'_, AppState>,
    id: String,
    patch: Value,
) -> Result<Value, String> {
    let sid = require_non_empty_id(&id, "subscriptionId")?;
    state
        .core
        .request(
            Method::PATCH,
            &format!("/api/v1/subscriptions/{}", encode_uri_component(sid)),
            Some(patch),
        )
        .await
}

#[tauri::command]
pub async fn core_delete_subscription(
    state: State<'_, AppState>,
    id: String,
    remove_rules: Option<bool>,
) -> Result<Value, String> {
    let sid = require_non_empty_id(&id, "subscriptionId")?;
    let enc = encode_uri_component(sid);
    let path = if remove_rules == Some(false) {
        format!("/api/v1/subscriptions/{}?removeRules=false", enc)
    } else {
        format!("/api/v1/subscriptions/{}", enc)
    };
    state.core.request(Method::DELETE, &path, None).await
}

#[tauri::command]
pub async fn core_preview_subscription(
    state: State<'_, AppState>,
    id: String,
) -> Result<Value, String> {
    let sid = require_non_empty_id(&id, "subscriptionId")?;
    state
        .core
        .request_with_timeout(
            Method::POST,
            &format!(
                "/api/v1/subscriptions/{}/preview",
                encode_uri_component(sid)
            ),
            Some(serde_json::json!({})),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS),
        )
        .await
}

#[tauri::command]
pub async fn core_sync_subscription(
    state: State<'_, AppState>,
    id: String,
    force: Option<bool>,
    apply: Option<bool>,
    async_job: Option<bool>,
) -> Result<Value, String> {
    let sid = require_non_empty_id(&id, "subscriptionId")?;
    let suffix = if async_job == Some(true) {
        "?async=true"
    } else {
        ""
    };
    state
        .core
        .request_with_timeout(
            Method::POST,
            &format!(
                "/api/v1/subscriptions/{}/sync{}",
                encode_uri_component(sid),
                suffix
            ),
            Some(serde_json::json!({
                "force": force.unwrap_or(false),
                "apply": apply.unwrap_or(false),
            })),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS),
        )
        .await
}

#[tauri::command]
pub async fn core_sync_all_subscriptions(
    state: State<'_, AppState>,
    force: Option<bool>,
    apply: Option<bool>,
    async_job: Option<bool>,
) -> Result<Value, String> {
    let path = if async_job == Some(true) {
        "/api/v1/subscriptions/sync-all?async=true"
    } else {
        "/api/v1/subscriptions/sync-all"
    };
    state
        .core
        .request_with_timeout(
            Method::POST,
            path,
            Some(serde_json::json!({
                "force": force.unwrap_or(false),
                "apply": apply.unwrap_or(false),
            })),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS),
        )
        .await
}

#[tauri::command]
pub async fn core_ip_update_action(
    state: State<'_, AppState>,
    action: String,
    async_job: Option<bool>,
) -> Result<Value, String> {
    let (path, timeout) = match action.as_str() {
        "start" => (
            "/api/v1/ip-update/start",
            Duration::from_secs(crate::core_client::DEFAULT_REQUEST_TIMEOUT_SECS),
        ),
        "stop" => (
            "/api/v1/ip-update/stop",
            Duration::from_secs(crate::core_client::DEFAULT_REQUEST_TIMEOUT_SECS),
        ),
        "run" => (
            if async_job == Some(true) {
                "/api/v1/ip-update/run?async=true"
            } else {
                "/api/v1/ip-update/run"
            },
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS),
        ),
        _ => return Err(format!("invalid ip-update action: {}", action)),
    };
    state
        .core
        .request_with_timeout(Method::POST, path, Some(serde_json::json!({})), timeout)
        .await
}

fn speed_test_action_path(action: &str) -> Result<&'static str, String> {
    match action {
        "start" => Ok("/api/v1/speed-test/start"),
        "stop" => Ok("/api/v1/speed-test/stop"),
        "run" => Ok("/api/v1/speed-test/run"),
        _ => Err(format!("invalid speed-test action: {}", action)),
    }
}

#[tauri::command]
pub async fn core_speed_test_action(
    state: State<'_, AppState>,
    action: String,
    payload: Option<Value>,
) -> Result<Value, String> {
    let path = speed_test_action_path(action.as_str())?;
    let body = if action == "run" {
        payload.unwrap_or_else(|| serde_json::json!({}))
    } else {
        serde_json::json!({})
    };
    state.core.request(Method::POST, path, Some(body)).await
}

// --- Desktop shell preferences, autostart & safe export commands ---

#[tauri::command]
pub async fn desktop_save_text_file(
    suggested_name: String,
    content: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || save_text_file_to_downloads(&suggested_name, &content))
        .await
        .map_err(|e| format!("save text file task failed: {}", e))?
}

#[tauri::command]
pub async fn desktop_get_preferences(
    state: State<'_, AppState>,
) -> Result<DesktopPreferences, String> {
    let live_autostart = tokio::task::spawn_blocking(is_native_autostart_enabled)
        .await
        .map_err(|e| format!("read autostart state task failed: {}", e))?;
    let mut guard = state.prefs.write().unwrap_or_else(|e| e.into_inner());
    guard.autostart = live_autostart;
    Ok(guard.clone())
}

#[tauri::command]
pub async fn desktop_set_preferences(
    state: State<'_, AppState>,
    mut prefs: DesktopPreferences,
) -> Result<DesktopPreferences, String> {
    prefs.log_level = normalize_log_level(&prefs.log_level)?.to_string();
    let prev = state
        .prefs
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    let autostart_changed = prefs.autostart != prev.autostart
        || (prefs.autostart && prefs.start_minimized != prev.start_minimized);
    let desired = prefs.clone();
    let prev_autostart = prev.autostart;
    let prev_start_minimized = prev.start_minimized;

    let saved = tokio::task::spawn_blocking(move || -> Result<DesktopPreferences, String> {
        if autostart_changed {
            set_native_autostart(desired.autostart, desired.start_minimized)?;
        }
        match save_preferences(&desired) {
            Ok(stored) => Ok(stored),
            Err(err) => {
                if autostart_changed {
                    let _ = set_native_autostart(prev_autostart, prev_start_minimized);
                }
                Err(err)
            }
        }
    })
    .await
    .map_err(|e| format!("save desktop preferences task failed: {}", e))??;

    let _ = set_desktop_log_level(&saved.log_level);
    *state.prefs.write().unwrap_or_else(|e| e.into_inner()) = saved.clone();
    if saved.persist_core != prev.persist_core {
        if let Err(err) = state
            .service
            .reconcile_core_persistence(&state.core, saved.persist_core)
            .await
        {
            tracing::warn!(
                error = %err,
                persist_core = saved.persist_core,
                "Saved persistCore preference, but live sidecar transition failed"
            );
            return Err(format!(
                "Saved preference, but failed to transition running Core: {}",
                err
            ));
        }
    }
    Ok(saved)
}

#[tauri::command]
pub async fn desktop_set_log_level(
    state: State<'_, AppState>,
    level: String,
) -> Result<String, String> {
    let normalized = set_desktop_log_level(&level)?;
    let mut next = state
        .prefs
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone();
    next.log_level = normalized.clone();
    let to_save = next.clone();
    let saved = tokio::task::spawn_blocking(move || save_preferences(&to_save))
        .await
        .map_err(|e| format!("persist desktop log level task failed: {}", e))??;
    *state.prefs.write().unwrap_or_else(|e| e.into_inner()) = saved;
    Ok(normalized)
}

// --- SYSTEM Service Mode & User Sidecar commands ---

#[tauri::command]
pub async fn ensure_engine_ready(
    state: State<'_, AppState>,
) -> Result<EnsureEngineReadyResult, String> {
    let persist_core = state
        .prefs
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .persist_core;
    Ok(state
        .service
        .ensure_engine_ready(&state.core, persist_core)
        .await)
}

#[tauri::command]
pub async fn engine_service_status(state: State<'_, AppState>) -> Result<Option<Value>, String> {
    Ok(state.service.query_service_status(&state.core).await)
}

#[tauri::command]
pub async fn engine_restart_core(state: State<'_, AppState>) -> Result<Value, String> {
    state.service.restart_core_via_service(&state.core).await
}

// --- Native OS Notification & Core Release Check commands ---

fn sanitize_notification_text(raw: &str, max_chars: usize) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '\r' || c == '\n' || c == '\t' {
                ' '
            } else {
                c
            }
        })
        .filter(|c| !c.is_control())
        .collect();
    let trimmed = cleaned.trim();
    let mut out = String::new();
    for (idx, ch) in trimmed.chars().enumerate() {
        if idx >= max_chars {
            out.push('…');
            break;
        }
        out.push(ch);
    }
    out
}

#[cfg(any(target_os = "macos", test))]
fn build_macos_notify_args(title: &str, body: &str) -> Vec<String> {
    vec![
        "-e".into(),
        "on run argv".into(),
        "-e".into(),
        "display notification (item 2 of argv) with title (item 1 of argv)".into(),
        "-e".into(),
        "end run".into(),
        "--".into(),
        title.to_string(),
        body.to_string(),
    ]
}

#[cfg(any(target_os = "linux", test))]
fn build_linux_notify_args(title: &str, body: &str) -> Vec<String> {
    vec![
        "--app-name=NetworkHelper Desktop".into(),
        "--".into(),
        title.to_string(),
        body.to_string(),
    ]
}

#[cfg(target_os = "windows")]
fn copy_wide_fixed<const N: usize>(dst: &mut [u16; N], text: &str) {
    dst.fill(0);
    if N <= 1 {
        return;
    }
    let mut i = 0;
    for unit in text.encode_utf16() {
        if i >= N - 1 {
            break;
        }
        dst[i] = unit;
        i += 1;
    }
    dst[i] = 0;
}

#[cfg(target_os = "windows")]
fn send_native_os_notification(title: String, body: String) -> Result<bool, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use std::sync::atomic::{AtomicU32, Ordering};
    use windows_sys::Win32::UI::Shell::{
        Shell_NotifyIconW, NIF_ICON, NIF_INFO, NIF_TIP, NIIF_INFO, NIM_ADD, NIM_DELETE,
        NOTIFYICONDATAW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DestroyWindow, LoadIconW, HWND_MESSAGE, IDI_APPLICATION,
    };

    static NOTIFY_ID_SEQ: AtomicU32 = AtomicU32::new(7100);
    let uid = NOTIFY_ID_SEQ.fetch_add(1, Ordering::Relaxed);

    std::thread::Builder::new()
        .name("nh-win-notify".into())
        .spawn(move || {
            let class_name: Vec<u16> = OsStr::new("STATIC")
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let hwnd = unsafe {
                CreateWindowExW(
                    0,
                    class_name.as_ptr(),
                    null(),
                    0,
                    0,
                    0,
                    0,
                    0,
                    HWND_MESSAGE,
                    0,
                    0,
                    null(),
                )
            };
            if hwnd == 0 {
                return;
            }
            let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
            nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            nid.hWnd = hwnd;
            nid.uID = uid;
            nid.uFlags = NIF_INFO | NIF_ICON | NIF_TIP;
            nid.hIcon = unsafe { LoadIconW(0, IDI_APPLICATION) };
            nid.dwInfoFlags = NIIF_INFO;
            copy_wide_fixed(&mut nid.szTip, "NetworkHelper Desktop");
            copy_wide_fixed(&mut nid.szInfoTitle, &title);
            copy_wide_fixed(&mut nid.szInfo, &body);

            let added = unsafe { Shell_NotifyIconW(NIM_ADD, &nid) };
            if added != 0 {
                std::thread::sleep(Duration::from_secs(6));
                unsafe {
                    Shell_NotifyIconW(NIM_DELETE, &nid);
                }
            }
            unsafe {
                DestroyWindow(hwnd);
            }
        })
        .map_err(|e| format!("failed to spawn Windows notification thread: {}", e))?;
    Ok(true)
}

#[cfg(target_os = "macos")]
fn send_native_os_notification(title: String, body: String) -> Result<bool, String> {
    use std::process::{Command, Stdio};
    let args = build_macos_notify_args(&title, &body);
    Command::new("/usr/bin/osascript")
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to dispatch macOS notification via osascript: {}", e))?;
    Ok(true)
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn send_native_os_notification(title: String, body: String) -> Result<bool, String> {
    use std::path::Path;
    use std::process::{Command, Stdio};
    let bin = if Path::new("/usr/bin/notify-send").is_file() {
        "/usr/bin/notify-send"
    } else if Path::new("/bin/notify-send").is_file() {
        "/bin/notify-send"
    } else {
        "notify-send"
    };
    let args = build_linux_notify_args(&title, &body);
    match Command::new(bin)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!(
            "failed to dispatch Linux notification via notify-send: {}",
            err
        )),
    }
}

#[tauri::command]
pub async fn desktop_notify(title: String, body: String) -> Result<bool, String> {
    let clean_title = sanitize_notification_text(&title, 62);
    let clean_body = sanitize_notification_text(&body, 240);
    if clean_title.is_empty() || clean_body.is_empty() {
        return Err("notification title and body must not be empty".into());
    }
    tokio::task::spawn_blocking(move || send_native_os_notification(clean_title, clean_body))
        .await
        .map_err(|e| format!("desktop notify task failed: {}", e))?
}

#[tauri::command]
pub async fn check_core_update(
    state: State<'_, AppState>,
) -> Result<CoreUpdateCheckResult, String> {
    let info = state
        .core
        .request(Method::GET, "/api/v1/info", None)
        .await?;
    let running_version = info
        .get("version")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "running Core /api/v1/info response missing version".to_string())?;
    run_check_core_update(running_version).await
}

// --- Official GitHub Releases Updater commands ---

#[tauri::command]
pub async fn check_desktop_update() -> Result<UpdateCheckResult, String> {
    run_check_desktop_update().await
}

#[tauri::command]
pub fn updater_cancel_download() -> bool {
    cancel_update_download()
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    state: State<'_, AppState>,
    expected_version: Option<String>,
    silent: Option<bool>,
) -> Result<UpdateInstallResult, String> {
    let (result, exit_guard) =
        run_download_and_install_update(&app, expected_version.as_deref(), silent.unwrap_or(false))
            .await?;
    if result.should_exit {
        let app_clone = app.clone();
        let svc_clone = state.service.clone();
        let core_clone = state.core.clone();
        tauri::async_runtime::spawn(async move {
            // Keep UPDATE_IN_PROGRESS and the read-locked verified installer handle alive
            // through the delayed shutdown window until Desktop exits.
            let _busy_until_exit = exit_guard;
            tokio::time::sleep(Duration::from_millis(900)).await;
            let _ = svc_clone
                .handle_desktop_exit(&core_clone, false, true)
                .await;
            crate::logging::flush_desktop_logs();
            app_clone.exit(0);
        });
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_uri_component_neutralizes_traversal_and_queries() {
        assert_eq!(encode_uri_component("../admin?x=1"), "..%2Fadmin%3Fx%3D1");
        assert_eq!(encode_uri_component("rule-1_a.b~"), "rule-1_a.b~");
    }

    #[test]
    fn require_non_empty_id_rejects_dot_segments_and_control_chars() {
        assert!(require_non_empty_id("steam-store", "ruleId").is_ok());
        assert!(require_non_empty_id("..", "ruleId").is_err());
        assert!(require_non_empty_id(".", "ruleId").is_err());
        assert!(require_non_empty_id("a/b", "ruleId").is_err());
        assert!(require_non_empty_id("a\\b", "ruleId").is_err());
        assert!(require_non_empty_id("a\nb", "ruleId").is_err());
    }

    #[test]
    fn cloudflare_refresh_path_handles_optional_provider_and_rejects_traversal() {
        assert_eq!(
            build_cloudflare_refresh_path(None).unwrap(),
            "/api/v1/cloudflare/refresh"
        );
        assert_eq!(
            build_cloudflare_refresh_path(Some("   ")).unwrap(),
            "/api/v1/cloudflare/refresh"
        );
        assert_eq!(
            build_cloudflare_refresh_path(Some("bunny")).unwrap(),
            "/api/v1/cloudflare/refresh?provider=bunny"
        );
        assert_eq!(
            build_cloudflare_refresh_path(Some("fastly&x=1")).unwrap(),
            "/api/v1/cloudflare/refresh?provider=fastly%26x%3D1"
        );
        assert!(build_cloudflare_refresh_path(Some("../etc")).is_err());
    }

    #[test]
    fn speed_test_action_path_validates_supported_actions() {
        assert_eq!(
            speed_test_action_path("start").unwrap(),
            "/api/v1/speed-test/start"
        );
        assert_eq!(
            speed_test_action_path("stop").unwrap(),
            "/api/v1/speed-test/stop"
        );
        assert_eq!(
            speed_test_action_path("run").unwrap(),
            "/api/v1/speed-test/run"
        );
        assert!(speed_test_action_path("invalid").is_err());
    }

    #[test]
    fn build_core_logs_path_encodes_filters_and_bounds_limit() {
        assert_eq!(
            build_core_logs_path(None, None, None, None, None, None),
            "/api/v1/logs?limit=500"
        );
        assert_eq!(
            build_core_logs_path(
                Some("debug"),
                Some("info"),
                Some("netprobe/v2"),
                Some("a&b=c space"),
                Some(9999),
                Some(42),
            ),
            "/api/v1/logs?level=debug&minLevel=info&component=netprobe%2Fv2&q=a%26b%3Dc%20space&limit=2000&sinceSeq=42"
        );
        assert_eq!(
            build_core_logs_path(Some(" "), None, Some(""), Some("  "), Some(0), Some(0)),
            "/api/v1/logs?limit=1"
        );
    }

    #[test]
    fn new_core_path_and_payload_builders_validate_and_encode() {
        assert_eq!(
            build_dns_resolve_path("store.steampowered.com", None).unwrap(),
            "/api/v1/dns/resolve?domain=store.steampowered.com"
        );
        assert_eq!(
            build_dns_resolve_path(" example.com ", Some(true)).unwrap(),
            "/api/v1/dns/resolve?domain=example.com&fresh=true"
        );
        assert_eq!(
            build_dns_resolve_path("example.com", Some(false)).unwrap(),
            "/api/v1/dns/resolve?domain=example.com&fresh=false"
        );
        assert!(build_dns_resolve_path("  ", None).is_err());
        assert!(build_dns_resolve_path("bad domain", None).is_err());
        assert!(build_dns_resolve_path("a/b", None).is_err());
        assert!(build_dns_resolve_path("a?fresh=true", None).is_err());
        assert!(build_dns_resolve_path(&"a".repeat(256), None).is_err());

        assert_eq!(
            build_download_log_file_path(None).unwrap(),
            "/api/v1/logs/download"
        );
        assert_eq!(
            build_download_log_file_path(Some(" ")).unwrap(),
            "/api/v1/logs/download"
        );
        assert_eq!(
            build_download_log_file_path(Some("core.log.1")).unwrap(),
            "/api/v1/logs/download?file=core.log.1"
        );
        assert!(build_download_log_file_path(Some("../secret.log")).is_err());

        assert_eq!(build_audit_path(None), "/api/v1/audit");
        assert_eq!(build_audit_path(Some(0)), "/api/v1/audit?limit=1");
        assert_eq!(build_audit_path(Some(250)), "/api/v1/audit?limit=250");
        assert_eq!(build_audit_path(Some(9999)), "/api/v1/audit?limit=2000");

        let p_default = build_probe_job_payload(None, true, false, None);
        assert!(p_default.get("force").is_none());
        let p_false = build_probe_job_payload(Some(vec!["r1".into()]), false, true, Some(false));
        assert!(p_false.get("force").is_none());
        assert_eq!(p_false["ruleIds"], serde_json::json!(["r1"]));
        let p_force = build_probe_job_payload(None, true, true, Some(true));
        assert_eq!(p_force["force"], serde_json::json!(true));

        let r_default = build_restore_hosts_payload(true, None);
        assert_eq!(r_default, serde_json::json!({ "fromBackup": true }));
        let r_false = build_restore_hosts_payload(false, Some(false));
        assert!(r_false.get("restoreInitial").is_none());
        let r_initial = build_restore_hosts_payload(true, Some(true));
        assert_eq!(
            r_initial,
            serde_json::json!({ "fromBackup": true, "restoreInitial": true })
        );

        assert_eq!(
            build_diagnose_domain_payload(" github.com ", None).unwrap(),
            serde_json::json!({ "domain": "github.com" })
        );
        assert_eq!(
            build_diagnose_domain_payload("store.steampowered.com", Some(true)).unwrap(),
            serde_json::json!({ "domain": "store.steampowered.com", "fresh": true })
        );
        assert!(build_diagnose_domain_payload("   ", None).is_err());
        assert!(build_diagnose_domain_payload("https://github.com/foo", None).is_err());
        assert!(build_diagnose_domain_payload("bad domain", None).is_err());
        assert!(build_diagnose_domain_payload(&"a".repeat(256), None).is_err());

        assert_eq!(build_proxy_stats_path(None), "/api/v1/proxy/stats");
        assert_eq!(
            build_proxy_stats_path(Some(0)),
            "/api/v1/proxy/stats?limit=1"
        );
        assert_eq!(
            build_proxy_stats_path(Some(50)),
            "/api/v1/proxy/stats?limit=50"
        );
        assert_eq!(
            build_proxy_stats_path(Some(9999)),
            "/api/v1/proxy/stats?limit=500"
        );

        assert_eq!(
            build_diagnostics_history_path(None),
            "/api/v1/diagnostics/history"
        );
        assert_eq!(
            build_diagnostics_history_path(Some(0)),
            "/api/v1/diagnostics/history?limit=1"
        );
        assert_eq!(
            build_diagnostics_history_path(Some(100)),
            "/api/v1/diagnostics/history?limit=100"
        );
        assert_eq!(
            build_diagnostics_history_path(Some(9999)),
            "/api/v1/diagnostics/history?limit=500"
        );

        assert_eq!(
            sanitize_notification_text("  Hello\nWorld\x07!  ", 60),
            "Hello World!"
        );
        assert_eq!(sanitize_notification_text("abcdef", 4), "abcd…");
        let mac_args = build_macos_notify_args("Title \"quoted\"", "Body $(whoami)");
        assert_eq!(mac_args.last().unwrap(), "Body $(whoami)");
        assert!(mac_args.contains(&"on run argv".to_string()));
        let linux_args = build_linux_notify_args("-title", "body");
        assert_eq!(
            linux_args,
            vec!["--app-name=NetworkHelper Desktop", "--", "-title", "body"]
        );
    }
}
