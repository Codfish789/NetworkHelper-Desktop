use crate::core_client::{CoreClient, EndpointConfig, PublicEndpointView};
use crate::i18n::Locale;
use crate::service_bridge::{ServiceBridge, ServiceBridgeStatus};
use crate::tray::update_tray_locale;
use reqwest::Method;
use serde_json::Value;
use tauri::{AppHandle, State};

pub struct AppState {
    pub core: CoreClient,
    pub service: ServiceBridge,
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
pub async fn get_core_endpoint(state: State<'_, AppState>) -> Result<PublicEndpointView, String> {
    let _ = state.core.refresh_discovered_endpoint().await;
    Ok(state.core.get_public_endpoint().await)
}

#[tauri::command]
pub async fn set_core_endpoint(
    state: State<'_, AppState>,
    http_url: String,
    secret: Option<String>,
    mode: Option<String>,
) -> Result<PublicEndpointView, String> {
    let ep = EndpointConfig {
        http_url,
        ipc_path: None,
        secret: secret.filter(|s| !s.trim().is_empty()),
        mode: mode.unwrap_or_else(|| "external".into()),
    };
    state.core.set_endpoint(ep, true).await
}

#[tauri::command]
pub async fn reset_core_endpoint(state: State<'_, AppState>) -> Result<PublicEndpointView, String> {
    Ok(state.core.reset_to_auto_discovery().await)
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

#[tauri::command]
pub async fn core_logs(
    state: State<'_, AppState>,
    level: Option<String>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let bounded = limit.unwrap_or(200).clamp(1, 1000);
    let path = format!(
        "/api/v1/logs?level={}&limit={}",
        encode_uri_component(&level.unwrap_or_default()),
        bounded
    );
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_audit_logs(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let bounded = limit.unwrap_or(100).clamp(1, 1000);
    let path = format!("/api/v1/audit?limit={}", bounded);
    state.core.request(Method::GET, &path, None).await
}

#[tauri::command]
pub async fn core_support_bundle(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/support-bundle", None)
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

#[tauri::command]
pub async fn core_start_probe(
    state: State<'_, AppState>,
    rule_ids: Option<Vec<String>>,
    fresh: bool,
    with_speed: bool,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/jobs/probe",
            Some(serde_json::json!({
                "ruleIds": rule_ids.unwrap_or_default(),
                "fresh": fresh,
                "withSpeed": with_speed,
                "source": "desktop"
            })),
        )
        .await
}

#[tauri::command]
pub async fn core_start_preview(
    state: State<'_, AppState>,
    rule_ids: Option<Vec<String>>,
    fresh: bool,
    with_speed: bool,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/apply/previews",
            Some(serde_json::json!({
                "ruleIds": rule_ids.unwrap_or_default(),
                "fresh": fresh,
                "withSpeed": with_speed,
                "source": "desktop"
            })),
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
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/hosts/restore",
            Some(serde_json::json!({ "fromBackup": from_backup })),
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
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/rules/import",
            Some(serde_json::json!({
                "content": content.unwrap_or_default(),
                "url": url.unwrap_or_default()
            })),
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

#[tauri::command]
pub async fn core_cloudflare_refresh(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/cloudflare/refresh",
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_list_subscriptions(state: State<'_, AppState>) -> Result<Value, String> {
    state
        .core
        .request(Method::GET, "/api/v1/subscriptions", None)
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
        .request(
            Method::POST,
            &format!(
                "/api/v1/subscriptions/{}/preview",
                encode_uri_component(sid)
            ),
            Some(serde_json::json!({})),
        )
        .await
}

#[tauri::command]
pub async fn core_sync_subscription(
    state: State<'_, AppState>,
    id: String,
    force: Option<bool>,
    apply: Option<bool>,
) -> Result<Value, String> {
    let sid = require_non_empty_id(&id, "subscriptionId")?;
    state
        .core
        .request(
            Method::POST,
            &format!("/api/v1/subscriptions/{}/sync", encode_uri_component(sid)),
            Some(serde_json::json!({
                "force": force.unwrap_or(false),
                "apply": apply.unwrap_or(false),
            })),
        )
        .await
}

#[tauri::command]
pub async fn core_sync_all_subscriptions(
    state: State<'_, AppState>,
    force: Option<bool>,
    apply: Option<bool>,
) -> Result<Value, String> {
    state
        .core
        .request(
            Method::POST,
            "/api/v1/subscriptions/sync-all",
            Some(serde_json::json!({
                "force": force.unwrap_or(false),
                "apply": apply.unwrap_or(false),
            })),
        )
        .await
}

#[tauri::command]
pub async fn core_ip_update_action(
    state: State<'_, AppState>,
    action: String,
) -> Result<Value, String> {
    let path = match action.as_str() {
        "start" => "/api/v1/ip-update/start",
        "stop" => "/api/v1/ip-update/stop",
        "run" => "/api/v1/ip-update/run",
        _ => return Err(format!("invalid ip-update action: {}", action)),
    };
    state
        .core
        .request(Method::POST, path, Some(serde_json::json!({})))
        .await
}

// --- SYSTEM Service Mode & User Sidecar commands ---

#[tauri::command]
pub async fn service_status(state: State<'_, AppState>) -> Result<ServiceBridgeStatus, String> {
    Ok(state.service.status().await)
}

#[tauri::command]
pub async fn service_install(state: State<'_, AppState>) -> Result<String, String> {
    state.service.install_system_service().await
}

#[tauri::command]
pub async fn service_uninstall(state: State<'_, AppState>) -> Result<String, String> {
    state.service.uninstall_system_service().await
}

#[tauri::command]
pub async fn service_start_core(state: State<'_, AppState>) -> Result<Value, String> {
    state.service.start_core_via_service(&state.core).await
}

#[tauri::command]
pub async fn service_stop_core(state: State<'_, AppState>) -> Result<Value, String> {
    state.service.stop_core_via_service().await
}

#[tauri::command]
pub async fn service_restart_core(state: State<'_, AppState>) -> Result<Value, String> {
    state.service.restart_core_via_service(&state.core).await
}

#[tauri::command]
pub async fn sidecar_start_core(
    state: State<'_, AppState>,
    core_binary: Option<String>,
) -> Result<String, String> {
    state
        .service
        .start_user_sidecar(&state.core, core_binary)
        .await
}

#[tauri::command]
pub async fn sidecar_stop_core(state: State<'_, AppState>) -> Result<String, String> {
    state.service.stop_user_sidecar().await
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
}
