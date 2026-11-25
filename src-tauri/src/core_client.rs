use crate::service_bridge::{ipc_http_exchange_with_headers, ServiceBridge};
use futures_util::StreamExt;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::{watch, RwLock};
use tracing::{debug, info, warn};
use url::{Host, Url};

const MAX_SSE_BUFFER_BYTES: usize = 2 * 1024 * 1024;
const MAX_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const SSE_CHUNK_TIMEOUT_SECS: u64 = 45;
const IPC_REQUEST_TIMEOUT_SECS: u64 = 30;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointConfig {
    pub http_url: String,
    #[serde(default)]
    pub ipc_path: Option<String>,
    pub secret: Option<String>,
    pub mode: String, // "service" | "sidecar" | "external"
}

impl Default for EndpointConfig {
    fn default() -> Self {
        Self {
            http_url: "http://127.0.0.1:35566".to_string(),
            ipc_path: None,
            secret: None,
            mode: "external".to_string(),
        }
    }
}

/// Sanitized endpoint projection safe to return to the React WebView (never contains plaintext Bearer secret).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicEndpointView {
    pub http_url: String,
    pub ipc_path: Option<String>,
    pub mode: String,
    pub secret_configured: bool,
}

impl From<&EndpointConfig> for PublicEndpointView {
    fn from(ep: &EndpointConfig) -> Self {
        Self {
            http_url: ep.http_url.clone(),
            ipc_path: ep.ipc_path.clone(),
            mode: ep.mode.clone(),
            secret_configured: ep
                .secret
                .as_deref()
                .map(|s| !s.trim().is_empty())
                .unwrap_or(false),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EndpointFile {
    http_url: Option<String>,
    ipc_path: Option<String>,
    secret: Option<String>,
    mode: Option<String>,
}

struct ManagedEndpoint {
    config: EndpointConfig,
    manual_override: bool,
}

fn is_loopback_host(host: &Host<&str>) -> bool {
    match host {
        Host::Ipv4(ip) => ip.is_loopback(),
        Host::Ipv6(ip) => ip.is_loopback(),
        Host::Domain(d) => d.eq_ignore_ascii_case("localhost"),
    }
}

/// Validates and canonicalizes an endpoint URL strictly to origin form (`scheme://host[:port]`):
/// - `http://` is permitted STRICTLY for loopback hosts (`127.0.0.1`, `::1`, `localhost`)
/// - Remote hosts require `https://` so Bearer tokens never traverse networks in cleartext
/// - Embedded credentials, non-empty paths, queries, and fragments are rejected
pub fn validate_endpoint_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches('/');
    let parsed = Url::parse(trimmed).map_err(|e| format!("invalid Core URL: {}", e))?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("Core endpoint URL must use http:// (loopback) or https://".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Core endpoint URL must not contain embedded credentials".into());
    }
    if (!parsed.path().is_empty() && parsed.path() != "/")
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(
            "Core endpoint URL must be an origin only (no path, query, or fragment)".into(),
        );
    }
    let host = parsed
        .host()
        .ok_or_else(|| "Core endpoint URL missing hostname".to_string())?;
    if scheme == "http" && !is_loopback_host(&host) {
        return Err(
            "Cleartext http:// Core endpoints are restricted to loopback; use https:// for remote hosts"
                .into(),
        );
    }
    let host_str = match host {
        Host::Ipv6(ip) => format!("[{}]", ip),
        _ => parsed.host_str().unwrap_or_default().to_string(),
    };
    let origin = match parsed.port() {
        Some(p) => format!("{}://{}:{}", scheme, host_str, p),
        None => format!("{}://{}", scheme, host_str),
    };
    Ok(origin)
}

/// Validates a local IPC endpoint path (local Windows Named Pipe `\\.\pipe\...` or absolute non-symlink Unix socket),
/// preventing UNC/SMB remote pipe connections (`\\attacker\pipe\...`) and path traversal.
pub fn validate_ipc_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 260 {
        return Err("IPC path must be 1..260 characters".into());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("IPC path must not contain control characters".into());
    }
    #[cfg(target_os = "windows")]
    {
        let lower = trimmed.to_ascii_lowercase();
        if !lower.starts_with(r"\\.\pipe\") {
            return Err("Windows IPC path must be a local named pipe (\\\\.\\pipe\\...)".into());
        }
        let name = &trimmed[r"\\.\pipe\".len()..];
        if name.is_empty() || name.contains('\\') || name.contains('/') || name.contains("..") {
            return Err("invalid Windows named pipe name".into());
        }
    }
    #[cfg(unix)]
    {
        let p = std::path::Path::new(trimmed);
        if !p.is_absolute() {
            return Err("Unix IPC socket path must be absolute".into());
        }
        if p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return Err("Unix IPC socket path must not contain parent traversal".into());
        }
        if let Ok(meta) = std::fs::symlink_metadata(p) {
            if meta.file_type().is_symlink() {
                return Err("Unix IPC socket path must not be a symlink".into());
            }
        }
    }
    Ok(trimmed.to_string())
}

/// Async typed client for NetworkHelper-Core Control API v1.
#[derive(Clone)]
pub struct CoreClient {
    http: reqwest::Client,
    endpoint: Arc<RwLock<ManagedEndpoint>>,
    endpoint_gen: Arc<watch::Sender<u64>>,
    locale: Arc<RwLock<String>>,
}

impl CoreClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .expect("build reqwest client");
        let initial = Self::discover_endpoint_from_files().unwrap_or_default();
        let initial_locale = crate::i18n::Locale::detect_system().as_str().to_string();
        let (tx, _) = watch::channel(0u64);
        Self {
            http,
            endpoint: Arc::new(RwLock::new(ManagedEndpoint {
                config: initial,
                manual_override: false,
            })),
            endpoint_gen: Arc::new(tx),
            locale: Arc::new(RwLock::new(initial_locale)),
        }
    }

    pub async fn set_locale(&self, locale: &str) {
        let normalized = crate::i18n::Locale::from_tag(locale).as_str().to_string();
        let mut w = self.locale.write().await;
        *w = normalized;
    }

    pub async fn get_locale(&self) -> String {
        self.locale.read().await.clone()
    }

    /// Discovers core-endpoint.json from local files (prioritizing env override, SYSTEM data dir, then user data dir).
    pub fn discover_endpoint_from_files() -> Option<EndpointConfig> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(env_dir) = std::env::var("NETWORKHELPER_DATA_DIR") {
            if !env_dir.trim().is_empty() {
                candidates.push(PathBuf::from(env_dir).join("core-endpoint.json"));
            }
        }
        #[cfg(target_os = "windows")]
        {
            candidates.push(PathBuf::from(
                r"C:\ProgramData\NetworkHelper\core\core-endpoint.json",
            ));
            if let Ok(appdata) = std::env::var("APPDATA") {
                candidates.push(
                    PathBuf::from(appdata)
                        .join("networkhelper-core")
                        .join("core-endpoint.json"),
                );
            }
        }
        #[cfg(target_os = "macos")]
        {
            candidates.push(PathBuf::from(
                "/Library/Application Support/NetworkHelper/core/core-endpoint.json",
            ));
            if let Ok(home) = std::env::var("HOME") {
                candidates.push(
                    PathBuf::from(home)
                        .join("Library/Application Support/networkhelper-core/core-endpoint.json"),
                );
            }
        }
        #[cfg(target_os = "linux")]
        {
            candidates.push(PathBuf::from(
                "/var/lib/networkhelper-core/core-endpoint.json",
            ));
            if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
                if !xdg.trim().is_empty() {
                    candidates
                        .push(PathBuf::from(xdg).join("networkhelper-core/core-endpoint.json"));
                }
            }
            if let Ok(home) = std::env::var("HOME") {
                candidates.push(
                    PathBuf::from(home).join(".config/networkhelper-core/core-endpoint.json"),
                );
            }
        }

        for path in candidates {
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 32 * 1024 {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&path) {
                if let Ok(parsed) = serde_json::from_str::<EndpointFile>(&raw) {
                    let valid_http = parsed
                        .http_url
                        .as_deref()
                        .and_then(|u| validate_endpoint_url(u).ok());
                    let ipc_path = parsed
                        .ipc_path
                        .as_deref()
                        .and_then(|p| validate_ipc_path(p).ok());
                    if valid_http.is_some() || ipc_path.is_some() {
                        return Some(EndpointConfig {
                            http_url: valid_http.unwrap_or_default(),
                            ipc_path,
                            secret: parsed.secret,
                            mode: parsed.mode.unwrap_or_else(|| "external".into()),
                        });
                    }
                }
            }
        }
        None
    }

    pub async fn set_endpoint(
        &self,
        mut ep: EndpointConfig,
        manual_override: bool,
    ) -> Result<PublicEndpointView, String> {
        if !ep.http_url.trim().is_empty() {
            ep.http_url = validate_endpoint_url(&ep.http_url)?;
        }
        if let Some(ref raw_ipc) = ep.ipc_path {
            if raw_ipc.trim().is_empty() {
                ep.ipc_path = None;
            } else {
                ep.ipc_path = Some(validate_ipc_path(raw_ipc)?);
            }
        }
        if ep.http_url.trim().is_empty() && ep.ipc_path.is_none() {
            return Err("Core endpoint requires either httpUrl or ipcPath".into());
        }
        let changed = {
            let mut w = self.endpoint.write().await;
            // When updating settings on the SAME URL without typing a replacement secret, retain current secret.
            // Never leak a locally discovered bearer secret onto a different manually configured host!
            if manual_override && ep.secret.is_none() {
                if w.config.http_url == ep.http_url {
                    ep.secret = w.config.secret.clone();
                } else {
                    ep.secret = None;
                }
            }
            let changed = w.config.http_url != ep.http_url
                || w.config.ipc_path != ep.ipc_path
                || w.config.secret != ep.secret;
            w.config = ep.clone();
            w.manual_override = manual_override;
            changed
        };
        if changed {
            let next = self.endpoint_gen.borrow().wrapping_add(1);
            let _ = self.endpoint_gen.send(next);
        }
        Ok(PublicEndpointView::from(&ep))
    }

    pub async fn get_endpoint(&self) -> EndpointConfig {
        self.endpoint.read().await.config.clone()
    }

    pub async fn get_public_endpoint(&self) -> PublicEndpointView {
        let ep = self.get_endpoint().await;
        PublicEndpointView::from(&ep)
    }

    /// Clears any manual endpoint override and re-runs automatic Service IPC / file discovery.
    pub async fn reset_to_auto_discovery(&self) -> PublicEndpointView {
        {
            let mut w = self.endpoint.write().await;
            w.manual_override = false;
        }
        let ep = self.refresh_discovered_endpoint().await;
        let next = self.endpoint_gen.borrow().wrapping_add(1);
        let _ = self.endpoint_gen.send(next);
        PublicEndpointView::from(&ep)
    }

    /// Refreshes auto-discovered endpoint (prioritizing authorized Service IPC in Service Mode, then files)
    /// unless the user explicitly configured a manual endpoint.
    pub async fn refresh_discovered_endpoint(&self) -> EndpointConfig {
        {
            let r = self.endpoint.read().await;
            if r.manual_override {
                return r.config.clone();
            }
        }
        if let Some(svc_ep) = ServiceBridge::query_service_core_endpoint().await {
            if self.set_endpoint(svc_ep.clone(), false).await.is_ok() {
                return svc_ep;
            }
        }
        if let Some(found) = Self::discover_endpoint_from_files() {
            if self.set_endpoint(found.clone(), false).await.is_ok() {
                return found;
            }
        }
        self.get_endpoint().await
    }

    pub async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let ep = self.get_endpoint().await;
        let loc = self.get_locale().await;

        // If HTTP is disabled ("") and local IPC is configured, speak Control API over local Named Pipe / UDS.
        if ep.http_url.trim().is_empty() {
            if let Some(ref ipc) = ep.ipc_path {
                let payload = match body {
                    Some(v) => serde_json::to_vec(&v).map_err(|e| e.to_string())?,
                    None => Vec::new(),
                };
                let mut headers: Vec<(&str, String)> = Vec::new();
                if !loc.is_empty() {
                    headers.push(("Accept-Language", loc));
                }
                if method != Method::GET && method != Method::HEAD {
                    headers.push(("X-NH-Control", "1".to_string()));
                }
                if let Some(ref secret) = ep.secret {
                    if !secret.is_empty() {
                        headers.push(("Authorization", format!("Bearer {}", secret)));
                    }
                }
                let header_refs: Vec<(&str, &str)> =
                    headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
                let resp = tokio::time::timeout(
                    Duration::from_secs(IPC_REQUEST_TIMEOUT_SECS),
                    ipc_http_exchange_with_headers(
                        ipc,
                        method.as_str(),
                        path,
                        &header_refs,
                        &payload,
                    ),
                )
                .await
                .map_err(|_| "Core IPC request timed out".to_string())??;
                return decode_core_json_response(resp.status, &resp.body);
            }
        }

        let url = format!("{}{}", ep.http_url.trim_end_matches('/'), path);
        let mut req = self.http.request(method.clone(), &url);
        req = req.header("Accept", "application/json");
        if !loc.is_empty() {
            req = req.header("Accept-Language", loc);
        }
        if method != Method::GET && method != Method::HEAD {
            req = req.header("X-NH-Control", "1");
        }
        if let Some(ref secret) = ep.secret {
            if !secret.is_empty() {
                req = req.bearer_auth(secret);
            }
        }
        if let Some(payload) = body {
            req = req.json(&payload);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("Core unreachable ({}): {}", url, e))?;
        let status = resp.status().as_u16();
        let text = read_bounded_response_text(resp).await?;
        decode_core_json_response(status, &text)
    }

    pub async fn get_text(&self, path: &str) -> Result<String, String> {
        let ep = self.get_endpoint().await;
        if ep.http_url.trim().is_empty() {
            if let Some(ref ipc) = ep.ipc_path {
                let mut headers: Vec<(&str, String)> = Vec::new();
                if let Some(ref secret) = ep.secret {
                    if !secret.is_empty() {
                        headers.push(("Authorization", format!("Bearer {}", secret)));
                    }
                }
                let header_refs: Vec<(&str, &str)> =
                    headers.iter().map(|(k, v)| (*k, v.as_str())).collect();
                let resp = tokio::time::timeout(
                    Duration::from_secs(IPC_REQUEST_TIMEOUT_SECS),
                    ipc_http_exchange_with_headers(ipc, "GET", path, &header_refs, &[]),
                )
                .await
                .map_err(|_| "Core IPC request timed out".to_string())??;
                if !(200..300).contains(&resp.status) {
                    return Err(format!("HTTP {}", resp.status));
                }
                return Ok(resp.body);
            }
        }
        let url = format!("{}{}", ep.http_url.trim_end_matches('/'), path);
        let mut req = self.http.get(&url);
        if let Some(ref secret) = ep.secret {
            if !secret.is_empty() {
                req = req.bearer_auth(secret);
            }
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }
        read_bounded_response_text(resp).await
    }

    /// Spawns a resilient byte-buffered SSE forwarder pushing Core events to Tauri's frontend as `core-event`.
    /// Immediately cancels & reconnects on endpoint changes, enforces a 45s read timeout (heartbeat is 20s),
    /// applies exponential backoff on disconnects, and resets cursor when Core restarts with a new `instanceId`.
    pub fn spawn_sse_forwarder(self, app: AppHandle) {
        let mut ep_watch = self.endpoint_gen.subscribe();
        tauri::async_runtime::spawn(async move {
            let sse_http = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .connect_timeout(Duration::from_secs(5))
                .build()
                .expect("sse client");
            let mut cursor: i64 = 0;
            let mut last_instance_id: Option<String> = None;
            let mut backoff_secs: u64 = 1;

            loop {
                let ep = self.refresh_discovered_endpoint().await;
                // Mark the endpoint watch generation seen after our own discovery refresh so we don't
                // immediately self-cancel the connection we are about to establish.
                let _ = ep_watch.borrow_and_update();
                if ep.http_url.trim().is_empty() {
                    let _ = app.emit("core-connection", serde_json::json!({ "connected": false }));
                    tokio::select! {
                        _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {}
                        _ = ep_watch.changed() => { backoff_secs = 1; }
                    }
                    backoff_secs = (backoff_secs * 2).min(15);
                    continue;
                }

                let url = format!(
                    "{}/api/v1/events?cursor={}",
                    ep.http_url.trim_end_matches('/'),
                    cursor
                );
                let mut req = sse_http.get(&url).header("Accept", "text/event-stream");
                if let Some(ref secret) = ep.secret {
                    if !secret.is_empty() {
                        req = req.bearer_auth(secret);
                    }
                }

                let send_res = tokio::select! {
                    res = req.send() => Some(res),
                    _ = ep_watch.changed() => {
                        backoff_secs = 1;
                        cursor = 0;
                        None
                    }
                };

                if let Some(res) = send_res {
                    match res {
                        Ok(resp) if resp.status().is_success() => {
                            info!("Connected to NetworkHelper-Core SSE event stream");
                            backoff_secs = 1;
                            let _ = app
                                .emit("core-connection", serde_json::json!({ "connected": true }));
                            let mut stream = resp.bytes_stream();
                            let mut raw_buf: Vec<u8> = Vec::with_capacity(8192);

                            loop {
                                let next_item = tokio::select! {
                                    item = tokio::time::timeout(
                                        Duration::from_secs(SSE_CHUNK_TIMEOUT_SECS),
                                        stream.next(),
                                    ) => item,
                                    _ = ep_watch.changed() => {
                                        info!("Core endpoint changed; reconnecting SSE stream");
                                        cursor = 0;
                                        backoff_secs = 1;
                                        break;
                                    }
                                };
                                match next_item {
                                    Ok(Some(Ok(bytes))) => {
                                        if raw_buf.len() + bytes.len() > MAX_SSE_BUFFER_BYTES {
                                            warn!("SSE frame exceeded 2 MiB cap; resetting stream");
                                            raw_buf.clear();
                                            break;
                                        }
                                        raw_buf.extend_from_slice(&bytes);
                                        for frame in drain_sse_frames(&mut raw_buf) {
                                            let mut data_lines: Vec<&str> = Vec::new();
                                            for line in frame.lines() {
                                                if let Some(rest) = line.strip_prefix("data:") {
                                                    let val =
                                                        rest.strip_prefix(' ').unwrap_or(rest);
                                                    data_lines.push(val);
                                                }
                                            }
                                            if data_lines.is_empty() {
                                                continue;
                                            }
                                            let joined = data_lines.join("\n");
                                            if let Ok(val) = serde_json::from_str::<Value>(&joined)
                                            {
                                                if let Some(inst) =
                                                    val.get("instanceId").and_then(|s| s.as_str())
                                                {
                                                    if last_instance_id.as_deref() != Some(inst) {
                                                        last_instance_id = Some(inst.to_string());
                                                        cursor = 0;
                                                    }
                                                }
                                                if let Some(seq) =
                                                    val.get("seq").and_then(|s| s.as_i64())
                                                {
                                                    cursor = seq;
                                                }
                                                let _ = app.emit("core-event", val);
                                            }
                                        }
                                    }
                                    Ok(Some(Err(e))) => {
                                        warn!("Core SSE stream read error: {}", e);
                                        break;
                                    }
                                    Ok(None) => {
                                        debug!("Core SSE stream closed by server");
                                        break;
                                    }
                                    Err(_) => {
                                        warn!("Core SSE stream timed out without heartbeat; reconnecting");
                                        break;
                                    }
                                }
                            }
                        }
                        Ok(resp) => {
                            debug!("Core SSE returned HTTP {}", resp.status().as_u16());
                        }
                        Err(e) => {
                            debug!("Core SSE connect retry: {}", e);
                        }
                    }
                }

                let _ = app.emit("core-connection", serde_json::json!({ "connected": false }));
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(backoff_secs)) => {
                        backoff_secs = (backoff_secs * 2).min(15);
                    }
                    _ = ep_watch.changed() => {
                        backoff_secs = 1;
                    }
                }
            }
        });
    }
}

async fn read_bounded_response_text(resp: reqwest::Response) -> Result<String, String> {
    let mut stream = resp.bytes_stream();
    let mut buf = Vec::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|e| format!("Failed reading Core response: {}", e))?;
        if buf.len() + bytes.len() > MAX_HTTP_RESPONSE_BYTES {
            return Err("Core response exceeded 16 MiB limit".into());
        }
        buf.extend_from_slice(&bytes);
    }
    String::from_utf8(buf).map_err(|e| format!("Core response is not valid UTF-8: {}", e))
}

fn decode_core_json_response(status: u16, text: &str) -> Result<Value, String> {
    if !(200..300).contains(&status) {
        if let Ok(val) = serde_json::from_str::<Value>(text) {
            if let Some(msg) = val.pointer("/error/message").and_then(|v| v.as_str()) {
                let code = val
                    .pointer("/error/code")
                    .and_then(|v| v.as_str())
                    .unwrap_or("CORE_ERROR");
                return Err(format!("[{}] {}", code, msg));
            }
        }
        return Err(format!("HTTP {}: {}", status, text.trim()));
    }
    if text.trim().is_empty() {
        return Ok(serde_json::json!({}));
    }
    serde_json::from_str(text).map_err(|e| format!("Decode Core JSON failed: {}", e))
}

/// Extracts complete SSE frames separated by `\n\n` or `\r\n\r\n` from a raw byte buffer,
/// preserving incomplete multi-byte UTF-8 sequences cleanly across network chunks.
pub fn drain_sse_frames(buf: &mut Vec<u8>) -> Vec<String> {
    let mut frames = Vec::new();
    loop {
        let lf = buf.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2));
        let crlf = buf
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|p| (p, 4));
        let next = match (lf, crlf) {
            (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let Some((pos, delim_len)) = next else {
            break;
        };
        let frame_bytes: Vec<u8> = buf.drain(..pos + delim_len).take(pos).collect();
        frames.push(String::from_utf8_lossy(&frame_bytes).replace('\r', ""));
    }
    frames
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sse_frame_parser_preserves_split_multibyte_utf8() {
        let payload = "data: {\"msg\":\"网络助手\"}\r\n\r\n".as_bytes();
        let split_at = 16;
        let mut buf = Vec::new();
        buf.extend_from_slice(&payload[..split_at]);
        assert!(drain_sse_frames(&mut buf).is_empty());
        buf.extend_from_slice(&payload[split_at..]);
        let frames = drain_sse_frames(&mut buf);
        assert_eq!(frames.len(), 1);
        assert!(frames[0].contains("网络助手"));
        assert!(!frames[0].contains('\u{FFFD}'));
    }

    #[test]
    fn validate_endpoint_url_enforces_loopback_http_and_blocks_cleartext_remote() {
        assert_eq!(
            validate_endpoint_url("http://127.0.0.1:35566/").unwrap(),
            "http://127.0.0.1:35566"
        );
        assert_eq!(
            validate_endpoint_url("http://[::1]:35566").unwrap(),
            "http://[::1]:35566"
        );
        assert!(validate_endpoint_url("http://localhost:35566").is_ok());
        assert!(validate_endpoint_url("https://core.example.com:35566").is_ok());
        // Reject non-origin paths/queries/fragments so crafted URLs cannot hijack API routes.
        assert!(validate_endpoint_url("http://127.0.0.1:35566/prefix").is_err());
        assert!(validate_endpoint_url("http://127.0.0.1:35566/?x=1").is_err());
        // Cleartext remote HTTP must be rejected so Bearer secrets never leak!
        assert!(validate_endpoint_url("http://192.168.1.50:35566").is_err());
        assert!(validate_endpoint_url("http://example.com:35566").is_err());
        assert!(validate_endpoint_url("file:///etc/passwd").is_err());
        assert!(validate_endpoint_url("http://user:pass@127.0.0.1:35566").is_err());
    }

    #[test]
    fn validate_ipc_path_blocks_remote_unc_and_traversal() {
        #[cfg(target_os = "windows")]
        {
            assert!(validate_ipc_path(r"\\.\pipe\networkhelper-core").is_ok());
            assert!(validate_ipc_path(r"\\attacker.local\pipe\networkhelper-core").is_err());
            assert!(validate_ipc_path(r"\\.\pipe\..\evil").is_err());
            assert!(validate_ipc_path(r"\\.\pipe\").is_err());
        }
        #[cfg(unix)]
        {
            assert!(validate_ipc_path("/run/networkhelper-core/core.sock").is_ok());
            assert!(validate_ipc_path("relative/core.sock").is_err());
            assert!(validate_ipc_path("/run/../tmp/core.sock").is_err());
        }
    }

    #[test]
    fn public_endpoint_view_never_exposes_plaintext_secret() {
        let ep = EndpointConfig {
            http_url: "http://127.0.0.1:35566".into(),
            ipc_path: None,
            secret: Some("super-secret-bearer".into()),
            mode: "service".into(),
        };
        let pub_view = PublicEndpointView::from(&ep);
        assert!(pub_view.secret_configured);
        let serialized = serde_json::to_string(&pub_view).unwrap();
        assert!(!serialized.contains("super-secret-bearer"));
    }
}
