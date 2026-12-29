use crate::core_client::{CoreClient, SLOW_REQUEST_TIMEOUT_SECS};
use crate::i18n::Locale;
use crate::logging::{
    desktop_logs_snapshot, ensure_private_dir, export_and_open_core_logs_snapshot,
    is_path_under_system_core_dir, is_unprivileged_desktop_process, normalize_log_level,
    open_known_logs_dir, set_desktop_log_level, DesktopLogsSnapshot,
};
use crate::prefs::{
    desktop_prefs_dir, is_native_autostart_enabled, owns_git_schannel, record_git_schannel,
    save_preferences, save_text_file_to_downloads, set_native_autostart, DesktopPreferences,
};
use crate::service_bridge::{EnsureEngineReadyResult, ServiceBridge};
use crate::tray::{update_tray_locale, update_tray_status};
use crate::updater::{
    cancel_update_download, check_core_update as run_check_core_update,
    check_desktop_update as run_check_desktop_update,
    download_and_install_update as run_download_and_install_update, CoreUpdateCheckResult,
    UpdateCheckResult, UpdateInstallResult,
};
use networkhelper_service_protocol::fs_util::{
    is_reparse_point_if_exists, strip_verbatim_prefix, verify_existing_safe_regular_file,
    verify_no_reparse_ancestors,
};
use networkhelper_service_protocol::CoreUpgradeResult;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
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
pub async fn core_apply_rule_selection(
    state: State<'_, AppState>,
    selection: Value,
) -> Result<Value, String> {
    state
        .core
        .request(Method::POST, "/api/v1/rules/selection", Some(selection))
        .await
}

#[tauri::command]
pub async fn core_restore_rules(
    state: State<'_, AppState>,
    restore: Value,
) -> Result<Value, String> {
    state
        .core
        .request(Method::POST, "/api/v1/rules/restore", Some(restore))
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
pub async fn core_apply_firefox_policy(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/ca/firefox-policy/apply",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_remove_firefox_policy(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/ca/firefox-policy/remove",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_apply_system_dns(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/dns/system/apply",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_restore_system_dns(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/dns/system/restore",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_network_interfaces(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/network/interfaces", None)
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
    use std::ptr::{null, null_mut};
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
                    null_mut(),
                    null_mut(),
                    null(),
                )
            };
            if hwnd.is_null() {
                return;
            }
            let mut nid: NOTIFYICONDATAW = unsafe { std::mem::zeroed() };
            nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
            nid.hWnd = hwnd;
            nid.uID = uid;
            nid.uFlags = NIF_INFO | NIF_ICON | NIF_TIP;
            nid.hIcon = unsafe { LoadIconW(null_mut(), IDI_APPLICATION) };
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
    let ep = state.core.get_endpoint().await;
    let service_mode =
        !state.core.is_manual_override().await && ep.mode.eq_ignore_ascii_case("service");
    run_check_core_update(running_version, service_mode).await
}

#[tauri::command]
pub async fn install_core_update(
    state: State<'_, AppState>,
    expected_version: Option<String>,
) -> Result<CoreUpgradeResult, String> {
    state
        .service
        .upgrade_core_via_service(&state.core, expected_version)
        .await
}

// --- Interactive User-Scope Git CA Trust (argv-only `git`, zero shell) ---

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitCATrustStatus {
    pub git_available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub git_version: Option<String>,
    pub configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>, // "schannel" | "bundle"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssl_backend: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ssl_ca_info: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_path: Option<String>,
    pub managed_by_network_helper: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

const MAX_CA_BUNDLE_BYTES: usize = 8 * 1024 * 1024;

fn managed_git_ca_bundle_path() -> PathBuf {
    strip_verbatim_prefix(&desktop_prefs_dir().join("ca-bundle.pem"))
}

fn normalize_path_for_compare(raw: &str, is_windows: bool) -> String {
    let trimmed = raw.trim().trim_matches('"');
    let stripped = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    if is_windows {
        stripped.replace('/', "\\").to_ascii_lowercase()
    } else {
        stripped.to_string()
    }
}

fn paths_match_managed_bundle(raw_ca_info: &str, managed_bundle: &Path, is_windows: bool) -> bool {
    let a = normalize_path_for_compare(raw_ca_info, is_windows);
    let b = normalize_path_for_compare(&managed_bundle.to_string_lossy(), is_windows);
    !a.is_empty() && a == b
}

fn parse_git_version_output(raw: &str) -> Option<String> {
    let line = raw.lines().next()?.trim();
    if line.is_empty() {
        return None;
    }
    let cleaned: String = line.chars().filter(|c| !c.is_control()).take(96).collect();
    if cleaned.is_empty() {
        None
    } else {
        Some(cleaned)
    }
}

fn evaluate_git_ca_status(
    os: &str,
    git_version: Option<String>,
    ssl_backend: Option<String>,
    ssl_ca_info: Option<String>,
    managed_bundle: &Path,
    ca_system_trusted: bool,
    message: Option<String>,
) -> GitCATrustStatus {
    let is_windows = os == "windows";
    let bundle_str = managed_bundle.to_string_lossy().to_string();
    let Some(version) = git_version else {
        return GitCATrustStatus {
            git_available: false,
            git_version: None,
            configured: false,
            mode: None,
            ssl_backend: None,
            ssl_ca_info: None,
            bundle_path: None,
            managed_by_network_helper: false,
            message: message.or_else(|| Some("Git executable not found in PATH.".into())),
        };
    };

    let clean_backend = ssl_backend
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let clean_ca_info = ssl_ca_info
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let points_to_managed_bundle = clean_ca_info
        .as_deref()
        .map(|p| paths_match_managed_bundle(p, managed_bundle, is_windows))
        .unwrap_or(false);
    let is_win_schannel = is_windows
        && clean_backend
            .as_deref()
            .map(|b| b.eq_ignore_ascii_case("schannel"))
            .unwrap_or(false);

    if points_to_managed_bundle {
        return GitCATrustStatus {
            git_available: true,
            git_version: Some(version),
            configured: true,
            mode: Some("bundle".into()),
            ssl_backend: clean_backend,
            ssl_ca_info: clean_ca_info,
            bundle_path: Some(bundle_str),
            managed_by_network_helper: true,
            message,
        };
    }

    if is_win_schannel && clean_ca_info.is_none() {
        return GitCATrustStatus {
            git_available: true,
            git_version: Some(version),
            configured: ca_system_trusted,
            mode: Some("schannel".into()),
            ssl_backend: clean_backend,
            ssl_ca_info: None,
            bundle_path: None,
            managed_by_network_helper: false,
            message: message.or_else(|| {
                if !ca_system_trusted {
                    Some(
                        "Git uses Windows schannel, but NetworkHelper Local Root CA is not yet trusted in the OS store."
                            .into(),
                    )
                } else {
                    None
                }
            }),
        };
    }

    GitCATrustStatus {
        git_available: true,
        git_version: Some(version),
        configured: false,
        mode: None,
        ssl_backend: clean_backend,
        ssl_ca_info: clean_ca_info,
        bundle_path: None,
        managed_by_network_helper: false,
        message,
    }
}

enum GitExecError {
    NotFound,
    Failed(String),
}

fn run_git_command(args: &[&str]) -> Result<std::process::Output, GitExecError> {
    use std::process::{Command, Stdio};
    let mut cmd = Command::new("git");
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    match cmd.output() {
        Ok(out) => Ok(out),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Err(GitExecError::NotFound),
        Err(err) => Err(GitExecError::Failed(format!("failed running git: {}", err))),
    }
}

fn query_git_global_config(key: &str) -> Result<Option<String>, GitExecError> {
    // --get silently hides earlier values. Use a NUL terminator so an empty
    // setting and embedded line breaks cannot hide another user's assignment.
    let out = run_git_command(&[
        "config",
        "--global",
        "--includes",
        "--null",
        "--get-all",
        key,
    ])?;
    parse_git_setting(key, out.status.code(), &out.stdout, &out.stderr)
}

fn parse_git_setting(
    key: &str,
    code: Option<i32>,
    stdout: &[u8],
    stderr: &[u8],
) -> Result<Option<String>, GitExecError> {
    if code == Some(1) && stdout.is_empty() && stderr.is_empty() {
        return Ok(None);
    }
    if code != Some(0) || !stderr.is_empty() {
        return Err(GitExecError::Failed(format!(
            "git config --get-all {key} failed (exit {code:?}): {}",
            String::from_utf8_lossy(stderr).trim()
        )));
    }
    let value = std::str::from_utf8(stdout)
        .ok()
        .and_then(|s| s.strip_suffix('\0'))
        .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
        .ok_or_else(|| {
            GitExecError::Failed(format!(
                "Preserving multiple or invalid values for Git setting {key}"
            ))
        })?;
    Ok(Some(value.to_string()))
}

fn git_setting(key: &str) -> Result<Option<String>, String> {
    query_git_global_config(key).map_err(|e| match e {
        GitExecError::NotFound => "Git executable not found.".to_string(),
        GitExecError::Failed(msg) => msg,
    })
}

fn set_git_global_config(key: &str, value: &str) -> Result<(), String> {
    let out = run_git_command(&["config", "--global", key, value]).map_err(|e| match e {
        GitExecError::NotFound => "Git executable not found in PATH.".to_string(),
        GitExecError::Failed(msg) => msg,
    })?;
    if out.status.success() {
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(format!("git config --global {} failed: {}", key, stderr))
    }
}

fn unset_git_global_config(key: &str) -> Result<(), String> {
    let out =
        run_git_command(&["config", "--global", "--unset-all", key]).map_err(|e| match e {
            GitExecError::NotFound => "Git executable not found in PATH.".to_string(),
            GitExecError::Failed(msg) => msg,
        })?;
    if out.status.success() || out.status.code() == Some(5) {
        if git_setting(key)?.is_some() {
            return Err(format!(
                "Git setting {key} is still set. Check included configuration files."
            ));
        }
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        Err(format!(
            "git config --global --unset-all {} failed: {}",
            key, stderr
        ))
    }
}

fn query_local_git_status_blocking(
    ca_system_trusted: bool,
    message: Option<String>,
) -> Result<GitCATrustStatus, String> {
    let managed_bundle = managed_git_ca_bundle_path();
    let ver_out = match run_git_command(&["--version"]) {
        Ok(out) if out.status.success() => {
            parse_git_version_output(&String::from_utf8_lossy(&out.stdout))
        }
        Ok(_) | Err(GitExecError::NotFound) => {
            return Ok(evaluate_git_ca_status(
                std::env::consts::OS,
                None,
                None,
                None,
                &managed_bundle,
                ca_system_trusted,
                message,
            ));
        }
        Err(GitExecError::Failed(msg)) => return Err(msg),
    };

    let ssl_backend = git_setting("http.sslBackend")?;
    let ssl_ca_info = git_setting("http.sslCAInfo")?;

    let mut status = evaluate_git_ca_status(
        std::env::consts::OS,
        ver_out,
        ssl_backend,
        ssl_ca_info,
        &managed_bundle,
        ca_system_trusted,
        message,
    );
    if status.mode.as_deref() == Some("schannel") {
        status.managed_by_network_helper = owns_git_schannel(&desktop_prefs_dir());
    }
    if status.mode.as_deref() == Some("bundle") {
        status.configured = git_backend_accepts_bundle(status.ssl_backend.as_deref())?;
    }
    Ok(status)
}

fn git_backend_accepts_bundle(backend: Option<&str>) -> Result<bool, String> {
    if cfg!(target_os = "windows") && backend.is_some_and(|v| v.eq_ignore_ascii_case("schannel")) {
        let value = git_setting("http.schannelUseSSLCAInfo")?.unwrap_or_default();
        return Ok(matches!(
            value.to_ascii_lowercase().as_str(),
            "true" | "yes" | "on" | "1"
        ));
    }
    Ok(true)
}

fn validate_ca_bundle_pem(pem: &str) -> Result<(), String> {
    if pem.is_empty() || pem.len() > MAX_CA_BUNDLE_BYTES {
        return Err("CA bundle PEM is empty or exceeds 8 MiB limit".into());
    }
    if !pem.contains("-----BEGIN CERTIFICATE-----") {
        return Err("CA bundle does not contain any PEM certificates".into());
    }
    if pem.contains("PRIVATE KEY") {
        return Err("refusing CA bundle containing private key material".into());
    }
    Ok(())
}

fn write_ca_bundle_atomic(path: &Path, pem: &str) -> Result<(), String> {
    validate_ca_bundle_pem(pem)?;
    let parent = path
        .parent()
        .ok_or_else(|| format!("missing parent directory for {}", path.display()))?;
    ensure_private_dir(parent)?;
    verify_no_reparse_ancestors(path)?;
    if is_reparse_point_if_exists(path)? {
        return Err(format!(
            "refusing symlink/reparse point at {}",
            path.display()
        ));
    }
    let _ = verify_existing_safe_regular_file(path)?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(
        ".ca-bundle.pem.tmp.{}.{}",
        std::process::id(),
        nanos
    ));

    #[cfg(target_os = "windows")]
    let mut file = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&tmp_path)
            .map_err(|e| format!("create temp CA bundle {}: {}", tmp_path.display(), e))?
    };
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;
        let f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o644)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&tmp_path)
            .map_err(|e| format!("create temp CA bundle {}: {}", tmp_path.display(), e))?;
        unsafe {
            let _ = libc::fchmod(f.as_raw_fd(), 0o644);
        }
        f
    };
    #[cfg(not(any(target_os = "windows", unix)))]
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp_path)
        .map_err(|e| format!("create temp CA bundle {}: {}", tmp_path.display(), e))?;

    let write_res = file
        .write_all(pem.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("write temp CA bundle {}: {}", tmp_path.display(), e));
    drop(file);
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src_w: Vec<u16> = tmp_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_w: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe {
            MoveFileExW(
                src_w.as_ptr(),
                dst_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("replace CA bundle {}: {}", path.display(), err));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Err(err) = std::fs::rename(&tmp_path, path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("replace CA bundle {}: {}", path.display(), err));
        }
    }
    Ok(())
}

async fn query_core_ca_system_trusted(core: &CoreClient) -> bool {
    core.request(Method::GET, "/api/v1/ca/status", None)
        .await
        .ok()
        .and_then(|val| val.get("systemTrusted").and_then(|v| v.as_bool()))
        .unwrap_or(false)
}

#[tauri::command]
pub async fn desktop_git_ca_status(state: State<'_, AppState>) -> Result<GitCATrustStatus, String> {
    let ca_trusted = query_core_ca_system_trusted(&state.core).await;
    let mut status =
        tokio::task::spawn_blocking(move || query_local_git_status_blocking(ca_trusted, None))
            .await
            .map_err(|e| format!("git CA status task failed: {}", e))??;
    if status.mode.as_deref() == Some("bundle") && status.configured {
        let pem = state.core.get_text("/api/v1/ca/bundle").await.ok();
        status.configured = tokio::task::spawn_blocking(move || {
            bundle_status(&managed_git_ca_bundle_path(), pem.as_deref()) == BundleStatus::Current
        })
        .await
        .map_err(|e| format!("check Git CA bundle: {e}"))?;
    }
    Ok(status)
}

fn ensure_git_ca_available(bundle: &Path) -> Result<bool, String> {
    match git_setting("http.sslCAInfo")? {
        Some(path) if !paths_match_managed_bundle(&path, bundle, cfg!(target_os = "windows")) =>
            Err("Preserving custom Git http.sslCAInfo. Resolve it first to use the Desktop CA bundle.".into()),
        Some(_) => Ok(true),
        None => Ok(false),
    }
}

#[tauri::command]
pub async fn desktop_apply_git_ca_trust(
    state: State<'_, AppState>,
    prefer_bundle: Option<bool>,
) -> Result<GitCATrustStatus, String> {
    let ca_trusted = query_core_ca_system_trusted(&state.core).await;
    let use_windows_schannel =
        cfg!(target_os = "windows") && prefer_bundle != Some(true) && ca_trusted;

    if use_windows_schannel {
        return tokio::task::spawn_blocking(move || {
            let _guard = CA_CONFIG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let managed_bundle = managed_git_ca_bundle_path();
            let has_bundle = ensure_git_ca_available(&managed_bundle)?;
            match git_setting("http.sslBackend")? {
                Some(backend) if !backend.eq_ignore_ascii_case("schannel") => {
                    return Err("Preserving custom Git http.sslBackend.".into())
                }
                Some(_) => {}
                None => {
                    set_git_global_config("http.sslBackend", "schannel")?;
                    if let Err(err) = record_git_schannel(&desktop_prefs_dir(), true) {
                        unset_git_global_config("http.sslBackend")?;
                        return Err(err);
                    }
                }
            }
            if has_bundle {
                unset_git_global_config("http.sslCAInfo")?;
                remove_unused_ca_bundle(&managed_bundle);
            }
            query_local_git_status_blocking(
                ca_trusted,
                Some("Configured Git to use Windows native schannel certificate store.".into()),
            )
        })
        .await
        .map_err(|e| format!("apply git CA trust task failed: {}", e))?;
    }

    let pem = state.core.get_text("/api/v1/ca/bundle").await?;
    tokio::task::spawn_blocking(move || {
        let _guard = CA_CONFIG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let managed_bundle = managed_git_ca_bundle_path();
        ensure_git_ca_available(&managed_bundle)?;
        if !git_backend_accepts_bundle(git_setting("http.sslBackend")?.as_deref())? {
            return Err("Git SChannel uses the Windows certificate store. Trust the local CA there or configure Git to use a PEM bundle first. Existing settings preserved.".into());
        }
        write_ca_bundle_atomic(&managed_bundle, &pem)?;
        let bundle_str = managed_bundle.to_string_lossy().to_string();
        set_git_global_config("http.sslCAInfo", &bundle_str)?;
        query_local_git_status_blocking(
            ca_trusted,
            Some(format!(
                "Configured Git http.sslCAInfo to combined CA bundle ({}).",
                bundle_str
            )),
        )
    })
    .await
    .map_err(|e| format!("apply git CA trust task failed: {}", e))?
}

#[tauri::command]
pub async fn desktop_remove_git_ca_trust(
    state: State<'_, AppState>,
) -> Result<GitCATrustStatus, String> {
    let ca_trusted = query_core_ca_system_trusted(&state.core).await;
    tokio::task::spawn_blocking(move || {
        let _guard = CA_CONFIG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let is_windows = cfg!(target_os = "windows");
        let managed_bundle = managed_git_ca_bundle_path();
        let mut removed_parts: Vec<&str> = Vec::new();

        let backend = git_setting("http.sslBackend")?;
        if let Some(cur_ca_info) = git_setting("http.sslCAInfo")? {
            if paths_match_managed_bundle(&cur_ca_info, &managed_bundle, is_windows) {
                unset_git_global_config("http.sslCAInfo")?;
                removed_parts.push("http.sslCAInfo");
            }
        }
        if is_windows && owns_git_schannel(&desktop_prefs_dir()) {
            if backend.is_some_and(|cur| cur.eq_ignore_ascii_case("schannel")) {
                unset_git_global_config("http.sslBackend")?;
                removed_parts.push("http.sslBackend");
            }
            record_git_schannel(&desktop_prefs_dir(), false)?;
        }
        remove_unused_ca_bundle(&managed_bundle);
        let msg = if removed_parts.is_empty() {
            "No NetworkHelper-managed Git CA settings were present (custom Git settings preserved)."
                .to_string()
        } else {
            format!(
                "Removed NetworkHelper-managed Git CA configuration ({}).",
                removed_parts.join(", ")
            )
        };
        query_local_git_status_blocking(ca_trusted, Some(msg))
    })
    .await
    .map_err(|e| format!("remove git CA trust task failed: {}", e))?
}

// --- One-Click Dev-Tool CA Environment Trust (Node.js, Python, Cargo — zero shell) ---

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DevToolCAItem {
    pub tool: String,
    pub env_vars: Vec<String>,
    pub configured: bool,
    pub managed_by_network_helper: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub current_value: Option<String>,
    pub custom_preserved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum BundleStatus {
    Current,
    Missing,
    Stale,
    Unreadable,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DevToolsCAStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bundle_path: Option<String>,
    pub bundle_status: BundleStatus,
    pub tools: Vec<DevToolCAItem>,
}

const DEVTOOL_SPECS: &[(&str, &[&str])] = &[
    ("node", &["NODE_EXTRA_CA_CERTS"]),
    ("python", &["REQUESTS_CA_BUNDLE", "SSL_CERT_FILE"]),
    ("cargo", &["CARGO_HTTP_CAINFO"]),
];

fn lookup_devtool_spec(raw_tool: &str) -> Result<(&'static str, &'static [&'static str]), String> {
    let norm = raw_tool.trim().to_ascii_lowercase();
    for &(tool, vars) in DEVTOOL_SPECS {
        if tool == norm {
            return Ok((tool, vars));
        }
    }
    Err(format!(
        "unsupported dev tool '{}' (expected 'node', 'python', or 'cargo')",
        raw_tool
    ))
}

#[cfg(any(unix, test))]
fn is_tracked_devtool_env_var(name: &str) -> bool {
    DEVTOOL_SPECS.iter().any(|(_, vars)| vars.contains(&name))
}

fn evaluate_devtools_ca_status(
    is_windows: bool,
    managed_bundle: &Path,
    bundle_status: BundleStatus,
    current_values: &std::collections::BTreeMap<String, String>,
) -> DevToolsCAStatus {
    let mut tools = Vec::with_capacity(DEVTOOL_SPECS.len());
    let mut any_managed = false;
    for &(tool, vars) in DEVTOOL_SPECS {
        let mut all_managed = true;
        let mut tool_managed = false;
        let mut custom_preserved = false;
        let mut first_val: Option<String> = None;

        for &var in vars {
            match current_values
                .get(var)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                Some(val) => {
                    if first_val.is_none() {
                        first_val = Some(val.to_string());
                    }
                    if paths_match_managed_bundle(val, managed_bundle, is_windows) {
                        tool_managed = true;
                    } else {
                        all_managed = false;
                        custom_preserved = true;
                    }
                }
                None => {
                    all_managed = false;
                }
            }
        }
        if tool_managed {
            any_managed = true;
        }
        tools.push(DevToolCAItem {
            tool: tool.to_string(),
            env_vars: vars.iter().map(|v| (*v).to_string()).collect(),
            configured: all_managed && bundle_status == BundleStatus::Current,
            managed_by_network_helper: tool_managed,
            current_value: first_val,
            custom_preserved,
        });
    }
    let bundle_path = if bundle_status != BundleStatus::Missing || any_managed {
        Some(managed_bundle.to_string_lossy().to_string())
    } else {
        None
    };
    DevToolsCAStatus {
        bundle_path,
        bundle_status,
        tools,
    }
}

#[cfg(target_os = "windows")]
mod win_env {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegQueryValueExW,
        RegSetValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE, REG_EXPAND_SZ,
        REG_OPTION_NON_VOLATILE, REG_SZ,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE,
    };

    const ENV_SUBKEY: &str = "Environment";

    fn to_wide_null(s: &str) -> Vec<u16> {
        OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    pub fn query_user_env_var(name: &str) -> Result<Option<String>, String> {
        let subkey = to_wide_null(ENV_SUBKEY);
        let value_name = to_wide_null(name);
        let mut hkey: HKEY = null_mut();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if rc != ERROR_SUCCESS || hkey.is_null() {
            return Err(format!(
                "failed to open HKCU\\Environment (Win32 error {})",
                rc
            ));
        }
        let mut reg_type: u32 = 0;
        let mut byte_len: u32 = 0;
        let qrc = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                null(),
                &mut reg_type,
                null_mut(),
                &mut byte_len,
            )
        };
        if qrc == ERROR_FILE_NOT_FOUND {
            unsafe { RegCloseKey(hkey) };
            return Ok(None);
        }
        if qrc != ERROR_SUCCESS {
            unsafe { RegCloseKey(hkey) };
            return Err(format!(
                "failed to query HKCU\\Environment\\{} (Win32 error {})",
                name, qrc
            ));
        }
        if (reg_type != REG_SZ && reg_type != REG_EXPAND_SZ) || byte_len == 0 || byte_len > 65536 {
            unsafe { RegCloseKey(hkey) };
            return Err(format!(
                "Preserving unsupported user environment value for {name}"
            ));
        }
        let word_len = (byte_len as usize).div_ceil(2);
        let mut buf = vec![0u16; word_len];
        let mut actual_len = (buf.len() * 2) as u32;
        let rrc = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                null(),
                &mut reg_type,
                buf.as_mut_ptr() as *mut u8,
                &mut actual_len,
            )
        };
        unsafe { RegCloseKey(hkey) };
        if rrc != ERROR_SUCCESS {
            return Err(format!(
                "failed to read HKCU\\Environment\\{} (Win32 error {})",
                name, rrc
            ));
        }
        let used_words = (actual_len as usize) / 2;
        let slice = &buf[..used_words.min(buf.len())];
        let trimmed_len = slice.iter().position(|&w| w == 0).unwrap_or(slice.len());
        let val = String::from_utf16_lossy(&slice[..trimmed_len])
            .trim()
            .to_string();
        Ok(Some(val))
    }

    pub fn set_user_env_var(name: &str, value: &str) -> Result<(), String> {
        let subkey = to_wide_null(ENV_SUBKEY);
        let value_name = to_wide_null(name);
        let wide_val = to_wide_null(value);
        let byte_len = u32::try_from(wide_val.len() * std::mem::size_of::<u16>())
            .map_err(|_| "environment variable value too large".to_string())?;
        let mut hkey: HKEY = null_mut();
        let rc = unsafe {
            RegCreateKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                null(),
                REG_OPTION_NON_VOLATILE,
                KEY_SET_VALUE,
                null(),
                &mut hkey,
                null_mut(),
            )
        };
        if rc != ERROR_SUCCESS || hkey.is_null() {
            return Err(format!(
                "failed to open HKCU\\Environment for write (Win32 error {})",
                rc
            ));
        }
        let set_rc = unsafe {
            RegSetValueExW(
                hkey,
                value_name.as_ptr(),
                0,
                REG_SZ,
                wide_val.as_ptr() as *const u8,
                byte_len,
            )
        };
        unsafe { RegCloseKey(hkey) };
        if set_rc != ERROR_SUCCESS {
            return Err(format!(
                "failed to write HKCU\\Environment\\{} (Win32 error {})",
                name, set_rc
            ));
        }
        Ok(())
    }

    pub fn delete_user_env_var(name: &str) -> Result<bool, String> {
        let subkey = to_wide_null(ENV_SUBKEY);
        let value_name = to_wide_null(name);
        let mut hkey: HKEY = null_mut();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if rc == ERROR_FILE_NOT_FOUND {
            return Ok(false);
        }
        if rc != ERROR_SUCCESS || hkey.is_null() {
            return Err(format!(
                "failed to open HKCU\\Environment for delete (Win32 error {})",
                rc
            ));
        }
        let del_rc = unsafe { RegDeleteValueW(hkey, value_name.as_ptr()) };
        unsafe { RegCloseKey(hkey) };
        if del_rc == ERROR_SUCCESS {
            Ok(true)
        } else if del_rc == ERROR_FILE_NOT_FOUND {
            Ok(false)
        } else {
            Err(format!(
                "failed to delete HKCU\\Environment\\{} (Win32 error {})",
                name, del_rc
            ))
        }
    }

    pub fn broadcast_environment_change() {
        let env_wide = to_wide_null("Environment");
        let mut result: usize = 0;
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                env_wide.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                3000,
                &mut result,
            );
        }
    }
}

#[cfg(any(unix, test))]
mod ca_profiles;
#[cfg(any(unix, test))]
use ca_profiles::parse_unix_profile_ca_vars;
#[cfg(unix)]
use ca_profiles::{commit_profile_edits, plan_profile_edits};
#[cfg(test)]
use ca_profiles::{update_unix_profile_ca_block, UNIX_CA_BLOCK_BEGIN, UNIX_CA_BLOCK_END};
#[cfg(any(unix, test))]
const MAX_UNIX_PROFILE_BYTES: u64 = 512 * 1024;

#[cfg(any(unix, test))]
fn read_safe_profile_text(path: &Path) -> Result<Option<String>, String> {
    use std::io::Read;
    verify_no_reparse_ancestors(path)?;
    if is_reparse_point_if_exists(path)? {
        return Err(format!(
            "refusing symlink/reparse point profile file {}",
            path.display()
        ));
    }
    if !verify_existing_safe_regular_file(path)? {
        return Ok(None);
    }
    let file = {
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(path)
                .map_err(|e| format!("open profile {}: {}", path.display(), e))?
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
            std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)
                .map_err(|e| format!("open profile {}: {}", path.display(), e))?
        }
        #[cfg(not(any(unix, target_os = "windows")))]
        {
            std::fs::File::open(path)
                .map_err(|e| format!("open profile {}: {}", path.display(), e))?
        }
    };
    let meta = file
        .metadata()
        .map_err(|e| format!("stat profile {}: {}", path.display(), e))?;
    if !meta.is_file() || meta.len() > MAX_UNIX_PROFILE_BYTES {
        return Err(format!(
            "profile {} is not a safe regular file or exceeds 512 KiB",
            path.display()
        ));
    }
    let mut buf = Vec::new();
    file.take(MAX_UNIX_PROFILE_BYTES + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("read profile {}: {}", path.display(), e))?;
    if buf.len() as u64 > MAX_UNIX_PROFILE_BYTES {
        return Err(format!("profile {} exceeds 512 KiB limit", path.display()));
    }
    String::from_utf8(buf)
        .map(Some)
        .map_err(|e| format!("profile {} is not valid UTF-8: {}", path.display(), e))
}

#[cfg(any(unix, test))]
pub(crate) fn write_unix_profile_atomic(path: &Path, content: &str) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("missing parent directory for {}", path.display()))?;
    verify_no_reparse_ancestors(path)?;
    if is_reparse_point_if_exists(path)? {
        return Err(format!(
            "refusing symlink/reparse point profile file {}",
            path.display()
        ));
    }
    let _ = verify_existing_safe_regular_file(path)?;

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = parent.join(format!(
        ".networkhelper-ca.tmp.{}.{}",
        std::process::id(),
        nanos
    ));

    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        // An existing profile may contain private user settings. Replacing it
        // must not grant read access to other users.
        let mode = match std::fs::symlink_metadata(path) {
            Ok(meta) => meta.permissions().mode() & 0o777,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => 0o600,
            Err(err) => return Err(format!("stat profile {}: {err}", path.display())),
        };
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(mode)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&tmp_path)
            .map_err(|e| format!("create temp profile {}: {}", tmp_path.display(), e))?
    };
    #[cfg(target_os = "windows")]
    let mut file = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&tmp_path)
            .map_err(|e| format!("create temp profile {}: {}", tmp_path.display(), e))?
    };
    #[cfg(not(any(unix, target_os = "windows")))]
    let mut file = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp_path)
        .map_err(|e| format!("create temp profile {}: {}", tmp_path.display(), e))?;

    let write_res = file
        .write_all(content.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|e| format!("write temp profile {}: {}", tmp_path.display(), e));
    drop(file);
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
        };
        let src_w: Vec<u16> = tmp_path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let dst_w: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let ok = unsafe {
            MoveFileExW(
                src_w.as_ptr(),
                dst_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("replace profile {}: {}", path.display(), err));
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if let Err(err) = std::fs::rename(&tmp_path, path) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("replace profile {}: {}", path.display(), err));
        }
    }
    Ok(())
}

#[cfg(unix)]
fn unix_profile_paths(create_default: bool) -> Result<Vec<PathBuf>, String> {
    let home = crate::logging::resolve_abs_env_dir("HOME")
        .or_else(crate::logging::unix_passwd_home_dir)
        .ok_or_else(|| "unable to resolve user home directory for shell profile".to_string())?;
    let mut paths = Vec::new();
    for name in [".profile", ".zshrc", ".bashrc"] {
        let path = home.join(name);
        if verify_existing_safe_regular_file(&path)? || (create_default && name == ".profile") {
            paths.push(path);
        }
    }
    Ok(paths)
}

fn read_current_devtool_env_map() -> Result<std::collections::BTreeMap<String, String>, String> {
    let mut map = std::collections::BTreeMap::new();
    #[cfg(target_os = "windows")]
    {
        for &(_, vars) in DEVTOOL_SPECS {
            for &var in vars {
                if let Some(val) = win_env::query_user_env_var(var)? {
                    map.insert(var.to_string(), val);
                }
            }
        }
    }
    #[cfg(unix)]
    {
        for path in unix_profile_paths(false)? {
            if let Some(text) = read_safe_profile_text(&path)? {
                let profile = parse_unix_profile_ca_vars(&text)
                    .map_err(|err| format!("{}: {err}", path.display()))?;
                ca_profiles::merge_values(&mut map, profile.external)?;
                ca_profiles::merge_values(&mut map, profile.managed)?;
            }
        }
        // An inherited managed value can outlive its profile block until the next
        // login. It must not make a just-removed assignment look configured.
        let bundle = managed_git_ca_bundle_path();
        for &(_, vars) in DEVTOOL_SPECS {
            for &var in vars {
                if !map.contains_key(var) {
                    if let Ok(val) = std::env::var(var) {
                        let t = val.trim();
                        if !t.is_empty() && !paths_match_managed_bundle(t, &bundle, false) {
                            map.insert(var.to_string(), t.to_string());
                        }
                    }
                }
            }
        }
    }
    Ok(map)
}

// Serialize changes to the shared file, profile blocks and global Git settings.
static CA_CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

type DevEnv = std::collections::BTreeMap<String, String>;

fn check_devtool_conflicts(
    vars: &[&str],
    current: &DevEnv,
    bundle: &Path,
    is_windows: bool,
) -> Result<(), String> {
    for &key in vars {
        if current
            .get(key)
            .is_some_and(|value| !paths_match_managed_bundle(value, bundle, is_windows))
        {
            return Err(format!("Preserving your custom {key}. Resolve the existing CA setting before configuring this tool."));
        }
    }
    Ok(())
}

fn can_remove_bundle(
    path: &Path,
    git_ca_info: Result<Option<String>, GitExecError>,
    env: Result<DevEnv, String>,
) -> bool {
    let (Ok(git), Ok(values)) = (git_ca_info, env) else {
        // A failed lookup is not evidence that the bundle is unused.
        return false;
    };
    !git.iter()
        .chain(values.values())
        .any(|v| paths_match_managed_bundle(v, path, cfg!(target_os = "windows")))
}

fn remove_unused_ca_bundle(path: &Path) {
    #[cfg(unix)]
    if !matches!(unix_profile_references_bundle(path), Ok(false)) {
        return;
    }
    if matches!(verify_existing_safe_regular_file(path), Ok(true))
        && can_remove_bundle(
            path,
            query_git_global_config("http.sslCAInfo"),
            read_current_devtool_env_map(),
        )
    {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(unix)]
fn unix_profile_references_bundle(path: &Path) -> Result<bool, String> {
    // A flattened environment can hide a consumer in another login shell.
    for profile_path in unix_profile_paths(false)? {
        if let Some(text) = read_safe_profile_text(&profile_path)? {
            let profile = parse_unix_profile_ca_vars(&text)?;
            if profile
                .managed
                .values()
                .chain(profile.external.values())
                .any(|value| paths_match_managed_bundle(value, path, false))
            {
                return Ok(true);
            }
        }
    }
    Ok(DEVTOOL_SPECS
        .iter()
        .flat_map(|(_, vars)| vars.iter())
        .any(|key| {
            std::env::var(key).is_ok_and(|value| paths_match_managed_bundle(&value, path, false))
        }))
}

fn bundle_status(path: &Path, expected: Option<&str>) -> BundleStatus {
    use std::io::Read;
    match verify_existing_safe_regular_file(path) {
        Ok(false) => return BundleStatus::Missing,
        Err(_) => return BundleStatus::Unreadable,
        Ok(true) => {}
    }
    let mut pem = String::new();
    if std::fs::File::open(path)
        .and_then(|file| {
            file.take(MAX_CA_BUNDLE_BYTES as u64 + 1)
                .read_to_string(&mut pem)
        })
        .is_err()
        || validate_ca_bundle_pem(&pem).is_err()
    {
        return BundleStatus::Unreadable;
    }
    match expected {
        None => BundleStatus::Unknown,
        Some(current) if current == pem => BundleStatus::Current,
        Some(_) => BundleStatus::Stale,
    }
}

fn query_devtools_ca_status_blocking(expected: Option<&str>) -> Result<DevToolsCAStatus, String> {
    let managed_bundle = managed_git_ca_bundle_path();
    Ok(evaluate_devtools_ca_status(
        cfg!(target_os = "windows"),
        &managed_bundle,
        bundle_status(&managed_bundle, expected),
        &read_current_devtool_env_map()?,
    ))
}

#[tauri::command]
pub async fn desktop_devtools_ca_status(
    state: State<'_, AppState>,
) -> Result<DevToolsCAStatus, String> {
    let expected = if managed_git_ca_bundle_path().exists() {
        state.core.get_text("/api/v1/ca/bundle").await.ok()
    } else {
        None
    };
    tokio::task::spawn_blocking(move || query_devtools_ca_status_blocking(expected.as_deref()))
        .await
        .map_err(|e| format!("devtools CA status task failed: {}", e))?
}

#[tauri::command]
pub async fn desktop_apply_devtool_ca(
    state: State<'_, AppState>,
    tool: String,
) -> Result<DevToolsCAStatus, String> {
    let (_, vars) = lookup_devtool_spec(&tool)?;
    let pem = state.core.get_text("/api/v1/ca/bundle").await?;
    tokio::task::spawn_blocking(move || -> Result<DevToolsCAStatus, String> {
        let _guard = CA_CONFIG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let managed_bundle = managed_git_ca_bundle_path();
        let env = read_current_devtool_env_map()?;
        check_devtool_conflicts(vars, &env, &managed_bundle, cfg!(target_os = "windows"))?;
        #[cfg(unix)]
        let edits = plan_profile_edits(unix_profile_paths(true)?, vars, &managed_bundle, true)?;
        write_ca_bundle_atomic(&managed_bundle, &pem)?;

        #[cfg(target_os = "windows")]
        {
            for &var in vars {
                if !env.contains_key(var) {
                    win_env::set_user_env_var(var, &managed_bundle.to_string_lossy())?;
                }
            }
            win_env::broadcast_environment_change();
        }
        #[cfg(unix)]
        commit_profile_edits(edits)?;
        query_devtools_ca_status_blocking(Some(&pem))
    })
    .await
    .map_err(|e| format!("apply devtool CA task failed: {}", e))?
}

#[tauri::command]
pub async fn desktop_remove_devtool_ca(
    state: State<'_, AppState>,
    tool: String,
) -> Result<DevToolsCAStatus, String> {
    let (_, vars) = lookup_devtool_spec(&tool)?;
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let _guard = CA_CONFIG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let managed_bundle = managed_git_ca_bundle_path();
        #[cfg(target_os = "windows")]
        {
            let mut changed = false;
            for &var in vars {
                if let Some(cur) = win_env::query_user_env_var(var)? {
                    if paths_match_managed_bundle(&cur, &managed_bundle, true)
                        && win_env::delete_user_env_var(var)?
                    {
                        changed = true;
                    }
                }
            }
            if changed {
                win_env::broadcast_environment_change();
            }
        }
        #[cfg(unix)]
        commit_profile_edits(plan_profile_edits(
            unix_profile_paths(false)?,
            vars,
            &managed_bundle,
            false,
        )?)?;
        remove_unused_ca_bundle(&managed_bundle);
        Ok(())
    })
    .await
    .map_err(|e| format!("remove devtool CA task failed: {}", e))??;
    desktop_devtools_ca_status(state).await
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

    #[test]
    fn git_ca_status_detects_managed_schannel_and_bundle_and_preserves_custom_configs() {
        assert_eq!(
            parse_git_version_output("git version 2.47.1.windows.1\n"),
            Some("git version 2.47.1.windows.1".to_string())
        );
        assert_eq!(parse_git_version_output("   \n"), None);

        let win_bundle =
            PathBuf::from(r"C:\Users\Alice\AppData\Local\NetworkHelper Desktop\ca-bundle.pem");
        assert!(paths_match_managed_bundle(
            r"c:/users/alice/appdata/local/networkhelper desktop/ca-bundle.pem",
            &win_bundle,
            true
        ));
        assert!(!paths_match_managed_bundle(
            r"C:\Users\Alice\custom-corp-ca.pem",
            &win_bundle,
            true
        ));

        // 1. Git unavailable
        let missing = evaluate_git_ca_status("windows", None, None, None, &win_bundle, true, None);
        assert!(!missing.git_available);
        assert!(!missing.configured);
        assert!(!missing.managed_by_network_helper);

        // 2. A working user/TUI SChannel setting is usable, not Desktop-owned.
        let win_sc = evaluate_git_ca_status(
            "windows",
            Some("git version 2.47.1".into()),
            Some("schannel".into()),
            None,
            &win_bundle,
            true,
            None,
        );
        assert!(win_sc.git_available);
        assert!(win_sc.configured);
        assert_eq!(win_sc.mode.as_deref(), Some("schannel"));
        assert!(!win_sc.managed_by_network_helper);

        // 3. An untrusted CA must not imply ownership either.
        let win_sc_untrusted = evaluate_git_ca_status(
            "windows",
            Some("git version 2.47.1".into()),
            Some("schannel".into()),
            None,
            &win_bundle,
            false,
            None,
        );
        assert!(!win_sc_untrusted.configured);
        assert_eq!(win_sc_untrusted.mode.as_deref(), Some("schannel"));
        assert!(!win_sc_untrusted.managed_by_network_helper);

        // 4. Managed bundle configured on Linux/macOS/Windows => mode="bundle", managed=true
        let unix_bundle =
            PathBuf::from("/home/alice/.local/share/NetworkHelper Desktop/ca-bundle.pem");
        let managed = evaluate_git_ca_status(
            "linux",
            Some("git version 2.43.0".into()),
            None,
            Some("/home/alice/.local/share/NetworkHelper Desktop/ca-bundle.pem".into()),
            &unix_bundle,
            true,
            None,
        );
        assert!(managed.configured);
        assert_eq!(managed.mode.as_deref(), Some("bundle"));
        assert!(managed.managed_by_network_helper);

        // 5. Unrelated custom http.sslCAInfo => managed=false (must never be clobbered)
        let custom = evaluate_git_ca_status(
            "linux",
            Some("git version 2.43.0".into()),
            None,
            Some("/etc/ssl/corp-ca.pem".into()),
            &unix_bundle,
            true,
            None,
        );
        assert!(!custom.configured);
        assert!(!custom.managed_by_network_helper);
        assert_eq!(custom.ssl_ca_info.as_deref(), Some("/etc/ssl/corp-ca.pem"));

        // 6. PEM bundle validator rejects private keys and non-cert inputs
        assert!(validate_ca_bundle_pem(
            "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n"
        )
        .is_ok());
        assert!(validate_ca_bundle_pem("not a cert").is_err());
        assert!(validate_ca_bundle_pem(
            "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n-----BEGIN PRIVATE KEY-----\nSECRET\n-----END PRIVATE KEY-----\n"
        )
        .is_err());
    }

    #[test]
    fn schannel_ownership_requires_a_valid_desktop_marker() {
        let dir = std::env::temp_dir().join(format!("nh-schannel-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(!owns_git_schannel(&dir));
        std::fs::write(dir.join("git-ca-state.json"), r#"{"mode":"schannel"}"#).unwrap();
        assert!(!owns_git_schannel(&dir));
        record_git_schannel(&dir, true).unwrap();
        assert!(owns_git_schannel(&dir));
        record_git_schannel(&dir, false).unwrap();
        assert!(!owns_git_schannel(&dir));
        assert!(dir.join("git-ca-state.json").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn multi_value_and_failed_git_reads_keep_the_shared_bundle() {
        let key = "http.sslCAInfo";
        let path = Path::new("managed.pem");
        for (code, stdout, stderr) in [
            (0, b"managed.pem\0custom.pem\0".as_slice(), b"".as_slice()),
            (0, b"custom.pem\0managed.pem\0", b""),
            (0, b"\0managed.pem\0", b""),
            (0, b"managed.pem\ncustom.pem\0", b""),
            (1, b"", b"config read failed"),
            (128, b"", b"invalid config"),
        ] {
            let read = parse_git_setting(key, Some(code), stdout, stderr);
            assert!(read.is_err());
            assert!(!can_remove_bundle(path, read, Ok(DevEnv::new())));
        }
        assert!(matches!(
            parse_git_setting(key, Some(1), b"", b""),
            Ok(None)
        ));
        assert!(
            matches!(parse_git_setting(key, Some(0), b"managed.pem\0", b""), Ok(Some(v)) if v == "managed.pem")
        );
    }

    #[test]
    fn ca_cleanup_requires_successful_lookup_and_zero_remaining_references() {
        let path = Path::new("managed.pem");
        let mut env = DevEnv::from([
            ("NODE_EXTRA_CA_CERTS".into(), "managed.pem".into()),
            ("CARGO_HTTP_CAINFO".into(), "managed.pem".into()),
        ]);
        assert!(!can_remove_bundle(path, Ok(None), Ok(env.clone())));
        env.remove("NODE_EXTRA_CA_CERTS");
        assert!(!can_remove_bundle(path, Ok(None), Ok(env.clone())));
        env.remove("CARGO_HTTP_CAINFO");
        assert!(!can_remove_bundle(
            path,
            Ok(Some("managed.pem".into())),
            Ok(env.clone())
        ));
        assert!(!can_remove_bundle(
            path,
            Err(GitExecError::NotFound),
            Ok(env.clone())
        ));
        assert!(!can_remove_bundle(
            path,
            Ok(None),
            Err("profile read failed".into())
        ));
        assert!(can_remove_bundle(
            path,
            Ok(Some("custom.pem".into())),
            Ok(env.clone())
        ));
        assert!(can_remove_bundle(path, Ok(None), Ok(env)));
    }

    #[test]
    fn devtool_bundle_freshness_partial_status_and_custom_value_preflight() {
        let dir = std::env::temp_dir().join(format!("nh-bundle-status-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let bundle = dir.join("ca.pem");
        let current = "-----BEGIN CERTIFICATE-----\nNEW\n-----END CERTIFICATE-----";
        let env = DevEnv::from([
            (
                "NODE_EXTRA_CA_CERTS".into(),
                bundle.to_string_lossy().into_owned(),
            ),
            (
                "REQUESTS_CA_BUNDLE".into(),
                bundle.to_string_lossy().into_owned(),
            ),
            ("SSL_CERT_FILE".into(), "custom.pem".into()),
        ]);
        let python = lookup_devtool_spec("python").unwrap().1;
        assert!(check_devtool_conflicts(python, &env, &bundle, true).is_err());
        assert_eq!(env["SSL_CERT_FILE"], "custom.pem");
        assert!(check_devtool_conflicts(&["NODE_EXTRA_CA_CERTS"], &env, &bundle, true).is_ok());
        let check = || bundle_status(&bundle, Some(current));
        assert_eq!(check(), BundleStatus::Missing);
        assert!(!evaluate_devtools_ca_status(false, &bundle, check(), &env).tools[0].configured);
        std::fs::write(&bundle, "invalid").unwrap();
        assert_eq!(check(), BundleStatus::Unreadable);
        std::fs::write(&bundle, current.replace("NEW", "OLD")).unwrap();
        assert_eq!(check(), BundleStatus::Stale);
        assert!(!evaluate_devtools_ca_status(false, &bundle, check(), &env).tools[0].configured);
        std::fs::write(&bundle, current).unwrap();
        assert_eq!(check(), BundleStatus::Current);
        assert_eq!(bundle_status(&bundle, None), BundleStatus::Unknown);
        let status = evaluate_devtools_ca_status(false, &bundle, check(), &env);
        assert!(status.tools[0].configured);
        let py = &status.tools[1];
        assert!(!py.configured && py.managed_by_network_helper && py.custom_preserved);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn devtools_ca_unix_block_merge_remove_preserves_unrelated_lines_and_evaluates_status() {
        use std::collections::BTreeMap;

        assert!(lookup_devtool_spec("node").is_ok());
        assert!(lookup_devtool_spec("PYTHON").is_ok());
        assert!(lookup_devtool_spec("cargo").is_ok());
        assert!(lookup_devtool_spec("ruby").is_err());

        let initial = "# User profile\nexport PATH=\"$HOME/bin:$PATH\"\nalias ll='ls -la'\n";
        let bundle = "/home/alice/.local/share/NetworkHelper Desktop/ca-bundle.pem";

        // Add Node + Python
        let mut vars = BTreeMap::new();
        vars.insert("NODE_EXTRA_CA_CERTS".to_string(), bundle.to_string());
        vars.insert("REQUESTS_CA_BUNDLE".to_string(), bundle.to_string());
        vars.insert("SSL_CERT_FILE".to_string(), bundle.to_string());

        let after_add = update_unix_profile_ca_block(initial, &vars).expect("add block");
        assert!(after_add.contains("export PATH=\"$HOME/bin:$PATH\""));
        assert!(after_add.contains("alias ll='ls -la'"));
        assert!(after_add.contains(UNIX_CA_BLOCK_BEGIN));
        assert!(after_add.contains(UNIX_CA_BLOCK_END));
        assert!(after_add.contains("export NODE_EXTRA_CA_CERTS="));
        assert!(after_add.contains("export REQUESTS_CA_BUNDLE="));
        assert!(after_add.contains("export SSL_CERT_FILE="));

        // Parse back managed vars accurately
        let parsed = parse_unix_profile_ca_vars(&after_add).unwrap();
        assert_eq!(parsed.managed, vars);
        assert!(parsed.external.is_empty());

        // Remove Python only -> Node stays, user lines stay intact
        vars.remove("REQUESTS_CA_BUNDLE");
        vars.remove("SSL_CERT_FILE");
        let after_remove_py = update_unix_profile_ca_block(&after_add, &vars).expect("remove py");
        assert!(after_remove_py.contains("export NODE_EXTRA_CA_CERTS="));
        assert!(!after_remove_py.contains("REQUESTS_CA_BUNDLE"));
        assert!(after_remove_py.contains("alias ll='ls -la'"));

        // Remove all -> markers disappear cleanly, original lines untouched
        vars.clear();
        let after_clear = update_unix_profile_ca_block(&after_remove_py, &vars).expect("clear");
        assert!(!after_clear.contains(UNIX_CA_BLOCK_BEGIN));
        assert!(!after_clear.contains(UNIX_CA_BLOCK_END));
        assert_eq!(after_clear, initial);

        // Status evaluation distinguishes managed, custom preserved, and unconfigured tools
        let bundle_path =
            Path::new(r"C:\Users\Alice\AppData\Local\NetworkHelper Desktop\ca-bundle.pem");
        let mut cur = BTreeMap::new();
        cur.insert(
            "NODE_EXTRA_CA_CERTS".into(),
            r"c:/users/alice/appdata/local/networkhelper desktop/ca-bundle.pem".into(),
        );
        cur.insert("REQUESTS_CA_BUNDLE".into(), r"C:\Corp\custom-ca.pem".into());
        let st = evaluate_devtools_ca_status(true, bundle_path, BundleStatus::Current, &cur);
        assert_eq!(st.tools.len(), 3);
        let node = st.tools.iter().find(|t| t.tool == "node").unwrap();
        assert!(node.configured);
        assert!(node.managed_by_network_helper);
        assert!(!node.custom_preserved);
        let py = st.tools.iter().find(|t| t.tool == "python").unwrap();
        assert!(!py.configured);
        assert!(!py.managed_by_network_helper);
        assert!(py.custom_preserved);
        assert_eq!(py.current_value.as_deref(), Some(r"C:\Corp\custom-ca.pem"));
        let cargo = st.tools.iter().find(|t| t.tool == "cargo").unwrap();
        assert!(!cargo.configured);
        assert!(!cargo.managed_by_network_helper);
        assert!(!cargo.custom_preserved);

        // Atomic profile write + symlink refusal
        let dir = std::env::temp_dir().join(format!("nh-devtool-ca-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let prof = dir.join(".profile");
        write_unix_profile_atomic(&prof, &after_add).expect("write profile");
        assert_eq!(
            read_safe_profile_text(&prof).unwrap().as_deref(),
            Some(after_add.as_str())
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let access = || std::fs::metadata(&prof).unwrap().permissions().mode() & 0o077;
            assert_eq!(access(), 0);
            write_unix_profile_atomic(&prof, &after_clear).expect("replace private profile");
            assert_eq!(access(), 0);
            let link = dir.join(".zshrc");
            std::os::unix::fs::symlink(&prof, &link).unwrap();
            assert!(write_unix_profile_atomic(&link, "evil").is_err());
            assert!(read_safe_profile_text(&link).is_err());
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
