#[cfg(any(target_os = "windows", unix))]
use crate::service_bridge::connect_local_ipc;
use crate::service_bridge::{ipc_http_exchange_with_headers, ServiceBridge};
use futures_util::StreamExt;
use networkhelper_service_protocol::http_util::ChunkedBodyDecoder;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{watch, RwLock};
use tracing::{debug, info, warn};
use url::{Host, Url};

const MAX_SSE_BUFFER_BYTES: usize = 2 * 1024 * 1024;
const MAX_SSE_HEADER_BYTES: usize = 32 * 1024;
const MAX_HTTP_RESPONSE_BYTES: usize = 16 * 1024 * 1024;
const SSE_CHUNK_TIMEOUT_SECS: u64 = 45;
const SSE_HEADER_TIMEOUT_SECS: u64 = 10;
pub const DEFAULT_REQUEST_TIMEOUT_SECS: u64 = 30;
pub const SLOW_REQUEST_TIMEOUT_SECS: u64 = 120;
const DISCOVERY_PROBE_TIMEOUT_MS: u64 = 400;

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
#[allow(dead_code)]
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
    #[serde(default)]
    secret_configured: Option<bool>,
    #[serde(default)]
    secret_source: Option<String>,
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

/// Validates a file-discovered Core endpoint URL strictly to loopback origins
/// (`http://127.0.0.1`, `http://[::1]`, `http://localhost`, or loopback `https://`)
/// so a tampered `core-endpoint.json` can never redirect Desktop API requests or Bearer tokens
/// to a remote server.
pub fn validate_loopback_endpoint_url(raw: &str) -> Result<String, String> {
    let origin = validate_endpoint_url(raw)?;
    let parsed = Url::parse(&origin).map_err(|e| format!("invalid Core URL: {}", e))?;
    let host = parsed
        .host()
        .ok_or_else(|| "Core endpoint URL missing hostname".to_string())?;
    if !is_loopback_host(&host) {
        return Err(
            "File-discovered Core endpoint URL must target strictly a loopback host".into(),
        );
    }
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

/// Lock-free deduplicator for `core-connection` events so repeated reconnect ticks do not spam
/// identical `{ "connected": false }` payloads to the WebView.
#[derive(Clone, Default)]
struct ConnectionStateEmitter {
    /// `0` = never emitted, `1` = disconnected (`false`), `2` = connected (`true`).
    state: Arc<AtomicU8>,
}

impl ConnectionStateEmitter {
    fn should_emit(&self, connected: bool) -> bool {
        let next = if connected { 2 } else { 1 };
        self.state.swap(next, Ordering::AcqRel) != next
    }

    fn emit_if_changed(&self, app: &AppHandle, connected: bool) {
        if self.should_emit(connected) {
            let _ = app.emit(
                "core-connection",
                serde_json::json!({ "connected": connected }),
            );
        }
    }
}

struct RequestError {
    message: String,
    is_transport: bool,
}

impl RequestError {
    fn transport(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            is_transport: true,
        }
    }

    fn other(msg: impl Into<String>) -> Self {
        Self {
            message: msg.into(),
            is_transport: false,
        }
    }
}

fn endpoints_differ(a: &EndpointConfig, b: &EndpointConfig) -> bool {
    a.http_url != b.http_url || a.ipc_path != b.ipc_path || a.secret != b.secret
}

fn ipc_fallback_endpoint(ep: &EndpointConfig) -> Option<EndpointConfig> {
    if ep.http_url.trim().is_empty() {
        return None;
    }
    let ipc = ep
        .ipc_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    Some(EndpointConfig {
        http_url: String::new(),
        ipc_path: Some(ipc.to_string()),
        secret: ep.secret.clone(),
        mode: ep.mode.clone(),
    })
}

/// Async typed client for NetworkHelper-Core Control API v1.
#[derive(Clone)]
pub struct CoreClient {
    http: reqwest::Client,
    endpoint: Arc<RwLock<ManagedEndpoint>>,
    endpoint_gen: Arc<watch::Sender<u64>>,
    locale: Arc<RwLock<String>>,
}

const SSE_HEALTHY_MIN_DURATION: Duration = Duration::from_secs(5);
const SSE_BACKOFF_JITTER_MAX_MS: u64 = 250;
/// Minimum spacing between `warn!` logs for repeated SSE auth rejections (HTTP 401/403), so a
/// misconfigured secret is visible in logs without flooding them on every reconnect attempt.
const SSE_AUTH_WARN_INTERVAL: Duration = Duration::from_secs(60);

/// Returns true when an SSE HTTP status indicates an authentication/authorization rejection.
fn is_sse_auth_rejection(status: u16) -> bool {
    status == 401 || status == 403
}

/// Pure rate limiter for SSE auth-rejection warnings. Time is injected via `Instant` arguments so
/// the policy is deterministic and unit-testable.
#[derive(Debug, Default)]
struct SseAuthWarnLimiter {
    last_warned_at: Option<std::time::Instant>,
    suppressed: u64,
}

impl SseAuthWarnLimiter {
    /// Records an auth rejection observed at `now`. Returns `Some(suppressed_since_last_warn)` when
    /// a warning should be emitted, or `None` when it must be suppressed (within the interval).
    fn on_rejection(&mut self, now: std::time::Instant) -> Option<u64> {
        match self.last_warned_at {
            Some(prev) if now.saturating_duration_since(prev) < SSE_AUTH_WARN_INTERVAL => {
                self.suppressed = self.suppressed.saturating_add(1);
                None
            }
            _ => {
                self.last_warned_at = Some(now);
                Some(std::mem::take(&mut self.suppressed))
            }
        }
    }

    /// Clears limiter state after a successful connection so a fresh auth failure warns at once.
    fn reset(&mut self) {
        self.last_warned_at = None;
        self.suppressed = 0;
    }
}

/// Computes the next SSE reconnect backoff. Resets to 1s ONLY when the stream stayed open
/// continuously for at least 5 seconds (ignoring `received_event`, since Core emits an initial
/// `connected` frame immediately upon HTTP 200); otherwise backs off exponentially up to 15s so
/// rapid post-connect disconnects can never trigger a 1-second reconnect storm.
fn next_sse_backoff_secs(
    current_backoff: u64,
    connected_for: Duration,
    _received_event: bool,
) -> u64 {
    if connected_for >= SSE_HEALTHY_MIN_DURATION {
        1
    } else {
        (current_backoff.max(1) * 2).min(15)
    }
}

/// Resolves `(sleep_secs, next_backoff_secs, warn_immediate_close)` so the logged `backoff_secs`
/// ALWAYS equals the base duration passed to `tokio::time::sleep`.
fn resolve_sse_backoff(
    current_backoff: u64,
    stream_outcome: Option<(Duration, bool)>,
) -> (u64, u64, bool) {
    let cur = current_backoff.max(1);
    match stream_outcome {
        Some((elapsed, received_event)) => {
            if elapsed >= SSE_HEALTHY_MIN_DURATION {
                (1, 2, false)
            } else {
                (
                    cur,
                    next_sse_backoff_secs(cur, elapsed, received_event),
                    true,
                )
            }
        }
        None => (cur, (cur * 2).min(15), false),
    }
}

/// Returns small pseudo-random jitter in `0..=250` ms to desynchronize rapid SSE reconnect attempts.
fn sse_backoff_jitter_ms(attempt_seed: u64) -> u64 {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    (nanos ^ attempt_seed.wrapping_mul(0x9e37_79b9)) % (SSE_BACKOFF_JITTER_MAX_MS + 1)
}

impl CoreClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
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

    pub async fn is_manual_override(&self) -> bool {
        self.endpoint.read().await.manual_override
    }

    pub async fn set_locale(&self, locale: &str) {
        let normalized = crate::i18n::Locale::from_tag(locale).as_str().to_string();
        let mut w = self.locale.write().await;
        *w = normalized;
    }

    pub async fn get_locale(&self) -> String {
        self.locale.read().await.clone()
    }

    fn parse_endpoint_file(path: &std::path::Path) -> Option<EndpointConfig> {
        use std::io::Read;
        const MAX_ENDPOINT_FILE_BYTES: u64 = 32 * 1024;

        let file = {
            #[cfg(target_os = "windows")]
            {
                use std::os::windows::fs::OpenOptionsExt;
                use std::os::windows::io::AsRawHandle;
                use windows_sys::Win32::Foundation::HANDLE;
                use windows_sys::Win32::Storage::FileSystem::{
                    GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
                    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
                    FILE_FLAG_OPEN_REPARSE_POINT,
                };

                networkhelper_service_protocol::win_hardening::verify_no_reparse_ancestors(path)
                    .ok()?;
                let f = std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(path)
                    .ok()?;
                let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
                if unsafe { GetFileInformationByHandle(f.as_raw_handle() as HANDLE, &mut info) }
                    == 0
                {
                    return None;
                }
                if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
                    || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
                    || info.nNumberOfLinks != 1
                {
                    return None;
                }
                f
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
                let f = std::fs::OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(path)
                    .ok()?;
                let meta = f.metadata().ok()?;
                if !meta.is_file() || meta.nlink() != 1 {
                    return None;
                }
                f
            }
            #[cfg(not(any(target_os = "windows", unix)))]
            {
                std::fs::File::open(path).ok()?
            }
        };

        let meta = file.metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_ENDPOINT_FILE_BYTES {
            return None;
        }
        let mut buf = Vec::new();
        file.take(MAX_ENDPOINT_FILE_BYTES + 1)
            .read_to_end(&mut buf)
            .ok()?;
        if buf.len() as u64 > MAX_ENDPOINT_FILE_BYTES {
            return None;
        }
        let raw = String::from_utf8(buf).ok()?;
        let parsed = serde_json::from_str::<EndpointFile>(&raw).ok()?;
        let valid_http = parsed
            .http_url
            .as_deref()
            .and_then(|u| validate_loopback_endpoint_url(u).ok());
        let ipc_path = parsed
            .ipc_path
            .as_deref()
            .and_then(|p| validate_ipc_path(p).ok());
        if valid_http.is_none() && ipc_path.is_none() {
            return None;
        }
        let secret_missing = parsed
            .secret
            .as_deref()
            .map(|s| s.trim().is_empty())
            .unwrap_or(true);
        if parsed.secret_configured == Some(true) && secret_missing {
            warn!(
                path = %path.display(),
                secret_source = parsed.secret_source.as_deref().unwrap_or("external"),
                "core-endpoint.json reports secretConfigured=true without an embedded secret; Core API requests may return HTTP 401"
            );
        }
        Some(EndpointConfig {
            http_url: valid_http.unwrap_or_default(),
            ipc_path,
            secret: parsed.secret.filter(|s| !s.trim().is_empty()),
            mode: parsed.mode.unwrap_or_else(|| "external".into()),
        })
    }

    fn collect_endpoint_file_paths(
        privileged: bool,
        env_data_dir: Option<&str>,
        appdata: Option<&str>,
        fallback_user_dir: Option<&std::path::Path>,
    ) -> Vec<PathBuf> {
        let system_ep =
            networkhelper_service_protocol::default_system_data_dir().join("core-endpoint.json");
        if privileged {
            // Privileged processes (elevated Windows or root on Unix) MUST NEVER read ambient
            // user-writable endpoint descriptors; restrict discovery strictly to the system dir.
            return vec![system_ep];
        }

        let mut paths: Vec<PathBuf> = Vec::new();
        if let Some(env_dir) = env_data_dir.map(str::trim).filter(|s| !s.is_empty()) {
            paths.push(PathBuf::from(env_dir).join("core-endpoint.json"));
        }
        paths.push(system_ep);

        #[cfg(target_os = "windows")]
        {
            if let Some(ad) = appdata.map(str::trim).filter(|s| !s.is_empty()) {
                paths.push(
                    PathBuf::from(ad)
                        .join("networkhelper-core")
                        .join("core-endpoint.json"),
                );
            }
            if let Some(fb) = fallback_user_dir {
                paths.push(fb.join("core-endpoint.json"));
            }
        }
        #[cfg(not(target_os = "windows"))]
        let _ = (appdata, fallback_user_dir);
        #[cfg(target_os = "macos")]
        {
            if let Ok(home) = std::env::var("HOME") {
                if !home.trim().is_empty() {
                    paths.push(
                        PathBuf::from(home).join(
                            "Library/Application Support/networkhelper-core/core-endpoint.json",
                        ),
                    );
                }
            }
        }
        #[cfg(target_os = "linux")]
        {
            if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME") {
                if !xdg.trim().is_empty() {
                    paths.push(PathBuf::from(xdg).join("networkhelper-core/core-endpoint.json"));
                }
            }
            if let Ok(home) = std::env::var("HOME") {
                if !home.trim().is_empty() {
                    paths.push(
                        PathBuf::from(home).join(".config/networkhelper-core/core-endpoint.json"),
                    );
                }
            }
        }
        paths
    }

    fn collect_endpoint_file_candidates() -> Vec<EndpointConfig> {
        #[cfg(target_os = "windows")]
        let privileged = crate::service_bridge::is_process_elevated();
        #[cfg(unix)]
        let privileged = networkhelper_service_protocol::unix_hardening::is_root();
        #[cfg(not(any(target_os = "windows", unix)))]
        let privileged = false;

        let env_dir = std::env::var("NETWORKHELPER_DATA_DIR").ok();
        #[cfg(target_os = "windows")]
        let appdata = std::env::var("APPDATA").ok();
        #[cfg(not(target_os = "windows"))]
        let appdata: Option<String> = None;
        #[cfg(target_os = "windows")]
        let fallback_dir = Some(crate::logging::fallback_user_core_data_dir());
        #[cfg(not(target_os = "windows"))]
        let fallback_dir: Option<PathBuf> = None;

        let paths = Self::collect_endpoint_file_paths(
            privileged,
            env_dir.as_deref(),
            appdata.as_deref(),
            fallback_dir.as_deref(),
        );

        let mut out: Vec<EndpointConfig> = Vec::new();
        for path in paths {
            #[cfg(target_os = "windows")]
            if privileged
                && networkhelper_service_protocol::win_hardening::verify_admin_write_protected(
                    &path, true,
                )
                .is_err()
            {
                continue;
            }
            #[cfg(unix)]
            if privileged
                && networkhelper_service_protocol::unix_hardening::verify_root_write_protected(
                    &path,
                )
                .is_err()
            {
                continue;
            }
            if let Some(ep) = Self::parse_endpoint_file(&path) {
                let duplicate = out.iter().any(|existing| {
                    existing.http_url == ep.http_url && existing.ipc_path == ep.ipc_path
                });
                if !duplicate {
                    out.push(ep);
                }
            }
        }
        out
    }

    /// Discovers core-endpoint.json from local files (prioritizing env override, SYSTEM data dir, then user data dir).
    /// When multiple candidate descriptors exist, verifies quick reachability (~400ms) so a stale System descriptor
    /// cannot shadow a live User descriptor (falling back to the first valid descriptor if none respond yet).
    pub fn discover_endpoint_from_files() -> Option<EndpointConfig> {
        let candidates = Self::collect_endpoint_file_candidates();
        if candidates.len() <= 1 {
            return candidates.into_iter().next();
        }
        let probe_timeout = Duration::from_millis(DISCOVERY_PROBE_TIMEOUT_MS);
        for cand in &candidates {
            if check_endpoint_reachable_sync(cand, probe_timeout) {
                return Some(cand.clone());
            }
        }
        candidates.into_iter().next()
    }

    async fn check_endpoint_reachable(&self, ep: &EndpointConfig) -> bool {
        let timeout = Duration::from_millis(DISCOVERY_PROBE_TIMEOUT_MS);
        // Probe authenticated `GET /api/v1/info` (requiring HTTP 2xx) rather than unauthenticated
        // `/api/v1/healthz` so an endpoint we cannot authenticate to (HTTP 401) is never treated
        // as reachable/ready.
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
                return matches!(
                    tokio::time::timeout(
                        timeout,
                        ipc_http_exchange_with_headers(ipc, "GET", "/api/v1/info", &header_refs, &[]),
                    )
                    .await,
                    Ok(Ok(resp)) if (200..300).contains(&resp.status)
                );
            }
            return false;
        }
        let url = format!("{}/api/v1/info", ep.http_url.trim_end_matches('/'));
        let mut req = self.http.get(&url).timeout(timeout);
        if let Some(ref secret) = ep.secret {
            if !secret.is_empty() {
                req = req.bearer_auth(secret);
            }
        }
        matches!(
            tokio::time::timeout(timeout, req.send()).await,
            Ok(Ok(resp)) if resp.status().is_success()
        )
    }

    async fn discover_endpoint_from_files_checked(&self) -> Option<EndpointConfig> {
        let candidates = Self::collect_endpoint_file_candidates();
        let client = self.clone();
        select_reachable_endpoint(candidates, move |ep| {
            let c = client.clone();
            async move { c.check_endpoint_reachable(&ep).await }
        })
        .await
    }

    pub async fn set_endpoint(
        &self,
        mut ep: EndpointConfig,
        manual_override: bool,
    ) -> Result<PublicEndpointView, String> {
        if !ep.http_url.trim().is_empty() {
            // Auto-discovered / service-IPC endpoints MUST strictly target loopback so a tampered
            // local descriptor or pipe response can never redirect Desktop traffic off-host;
            // remote `https://` hosts are accepted ONLY on explicit manual user override.
            ep.http_url = if manual_override {
                validate_endpoint_url(&ep.http_url)?
            } else {
                validate_loopback_endpoint_url(&ep.http_url)?
            };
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

    #[allow(dead_code)]
    pub async fn get_public_endpoint(&self) -> PublicEndpointView {
        let ep = self.get_endpoint().await;
        PublicEndpointView::from(&ep)
    }

    /// Clears any manual endpoint override and re-runs automatic Service IPC / file discovery.
    #[allow(dead_code)]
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
        if let Some(found) = self.discover_endpoint_from_files_checked().await {
            if self.set_endpoint(found.clone(), false).await.is_ok() {
                return found;
            }
        }
        self.get_endpoint().await
    }

    async fn execute_raw_request(
        &self,
        ep: &EndpointConfig,
        loc: &str,
        method: &Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<(u16, String), RequestError> {
        // If HTTP is disabled ("") and local IPC is configured, speak Control API over local Named Pipe / UDS.
        if ep.http_url.trim().is_empty() {
            if let Some(ref ipc) = ep.ipc_path {
                let payload = match body {
                    Some(v) => {
                        serde_json::to_vec(v).map_err(|e| RequestError::other(e.to_string()))?
                    }
                    None => Vec::new(),
                };
                let mut headers: Vec<(&str, String)> = Vec::new();
                if !loc.is_empty() {
                    headers.push(("Accept-Language", loc.to_string()));
                }
                if *method != Method::GET && *method != Method::HEAD {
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
                    timeout,
                    ipc_http_exchange_with_headers(
                        ipc,
                        method.as_str(),
                        path,
                        &header_refs,
                        &payload,
                    ),
                )
                .await
                .map_err(|_| {
                    RequestError::transport(format!(
                        "Core IPC request timed out after {}s",
                        timeout.as_secs()
                    ))
                })?
                .map_err(RequestError::transport)?;
                return Ok((resp.status, resp.body));
            }
        }

        let url = format!("{}{}", ep.http_url.trim_end_matches('/'), path);
        let mut req = self.http.request(method.clone(), &url).timeout(timeout);
        req = req.header("Accept", "application/json");
        if !loc.is_empty() {
            req = req.header("Accept-Language", loc);
        }
        if *method != Method::GET && *method != Method::HEAD {
            req = req.header("X-NH-Control", "1");
        }
        if let Some(ref secret) = ep.secret {
            if !secret.is_empty() {
                req = req.bearer_auth(secret);
            }
        }
        if let Some(payload) = body {
            req = req.json(payload);
        }

        let resp = req
            .send()
            .await
            .map_err(|e| RequestError::transport(format!("Core unreachable ({}): {}", url, e)))?;
        let status = resp.status().as_u16();
        let text = tokio::time::timeout(timeout, read_bounded_response_text(resp))
            .await
            .map_err(|_| {
                RequestError::other(format!(
                    "Core response read timed out after {}s",
                    timeout.as_secs()
                ))
            })?
            .map_err(RequestError::other)?;
        Ok((status, text))
    }

    pub async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let timeout = default_timeout_for_path(path);
        self.request_with_timeout(method, path, body, timeout).await
    }

    async fn resolve_transport_retry_target(
        &self,
        failed_ep: &EndpointConfig,
    ) -> Option<EndpointConfig> {
        if self.is_manual_override().await {
            return None;
        }
        let refreshed = self.refresh_discovered_endpoint().await;
        if endpoints_differ(failed_ep, &refreshed) {
            return Some(refreshed);
        }
        ipc_fallback_endpoint(&refreshed)
    }

    pub async fn request_with_timeout(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
        timeout: Duration,
    ) -> Result<Value, String> {
        let ep = self.get_endpoint().await;
        let loc = self.get_locale().await;
        let (status, text) = match self
            .execute_raw_request(&ep, &loc, &method, path, body.as_ref(), timeout)
            .await
        {
            Ok(ok) => ok,
            Err(err) if err.is_transport && is_safe_retry_method(&method) => {
                if let Some(retry_ep) = self.resolve_transport_retry_target(&ep).await {
                    let (retry_status, retry_text) = self
                        .execute_raw_request(&retry_ep, &loc, &method, path, body.as_ref(), timeout)
                        .await
                        .map_err(|e| e.message)?;
                    return decode_core_json_response(retry_status, &retry_text);
                }
                return Err(err.message);
            }
            Err(err) => return Err(err.message),
        };

        if status == 401 && !self.is_manual_override().await {
            let refreshed = self.refresh_discovered_endpoint().await;
            if endpoints_differ(&ep, &refreshed) && is_safe_retry_method(&method) {
                let (retry_status, retry_text) = self
                    .execute_raw_request(&refreshed, &loc, &method, path, body.as_ref(), timeout)
                    .await
                    .map_err(|e| e.message)?;
                return decode_core_json_response(retry_status, &retry_text);
            }
        }
        decode_core_json_response(status, &text)
    }

    async fn execute_text_once(
        &self,
        ep: &EndpointConfig,
        path: &str,
        timeout: Duration,
    ) -> Result<(u16, String), RequestError> {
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
                    timeout,
                    ipc_http_exchange_with_headers(ipc, "GET", path, &header_refs, &[]),
                )
                .await
                .map_err(|_| {
                    RequestError::transport(format!(
                        "Core IPC request timed out after {}s",
                        timeout.as_secs()
                    ))
                })?
                .map_err(RequestError::transport)?;
                return Ok((resp.status, resp.body));
            }
        }
        let url = format!("{}{}", ep.http_url.trim_end_matches('/'), path);
        let mut req = self.http.get(&url).timeout(timeout);
        if let Some(ref secret) = ep.secret {
            if !secret.is_empty() {
                req = req.bearer_auth(secret);
            }
        }
        let resp = req
            .send()
            .await
            .map_err(|e| RequestError::transport(format!("Core unreachable ({}): {}", url, e)))?;
        let status = resp.status().as_u16();
        let text = tokio::time::timeout(timeout, read_bounded_response_text(resp))
            .await
            .map_err(|_| {
                RequestError::other(format!(
                    "Core response read timed out after {}s",
                    timeout.as_secs()
                ))
            })?
            .map_err(RequestError::other)?;
        Ok((status, text))
    }

    pub async fn get_text(&self, path: &str) -> Result<String, String> {
        let timeout = Duration::from_secs(DEFAULT_REQUEST_TIMEOUT_SECS);
        let ep = self.get_endpoint().await;
        let (mut status, mut text) = match self.execute_text_once(&ep, path, timeout).await {
            Ok(ok) => ok,
            Err(err) if err.is_transport => {
                if let Some(retry_ep) = self.resolve_transport_retry_target(&ep).await {
                    let (retry_status, retry_text) = self
                        .execute_text_once(&retry_ep, path, timeout)
                        .await
                        .map_err(|e| e.message)?;
                    if !(200..300).contains(&retry_status) {
                        return Err(format_core_http_error(retry_status, &retry_text));
                    }
                    return Ok(retry_text);
                }
                return Err(err.message);
            }
            Err(err) => return Err(err.message),
        };
        if status == 401 && !self.is_manual_override().await {
            let refreshed = self.refresh_discovered_endpoint().await;
            if endpoints_differ(&ep, &refreshed) {
                let (retry_status, retry_text) = self
                    .execute_text_once(&refreshed, path, timeout)
                    .await
                    .map_err(|e| e.message)?;
                status = retry_status;
                text = retry_text;
            }
        }
        if !(200..300).contains(&status) {
            return Err(format_core_http_error(status, &text));
        }
        Ok(text)
    }

    /// Spawns a resilient byte-buffered SSE forwarder pushing Core events to Tauri's frontend as `core-event`.
    /// Immediately cancels & reconnects on endpoint changes, enforces a 45s read timeout (heartbeat is 20s),
    /// applies exponential backoff on disconnects, and resets cursor when Core restarts or endpoint/secret changes.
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
            let mut last_ep_key: Option<(String, Option<String>, Option<String>)> = None;
            let mut backoff_secs: u64 = 1;
            let mut reconnect_attempt: u64 = 0;
            let mut log_next_connect_info = true;
            let mut auth_warn_limiter = SseAuthWarnLimiter::default();
            let conn_emitter = ConnectionStateEmitter::default();

            loop {
                let ep = self.refresh_discovered_endpoint().await;
                let ep_key = (ep.http_url.clone(), ep.ipc_path.clone(), ep.secret.clone());
                if last_ep_key.as_ref() != Some(&ep_key) {
                    if last_ep_key.is_some() {
                        cursor = 0;
                        last_instance_id = None;
                        log_next_connect_info = true;
                        auth_warn_limiter.reset();
                    }
                    last_ep_key = Some(ep_key);
                }
                // Mark the endpoint watch generation seen after our own discovery refresh so we don't
                // immediately self-cancel the connection we are about to establish.
                let _ = ep_watch.borrow_and_update();
                if ep.http_url.trim().is_empty() {
                    let mut endpoint_changed = false;
                    let mut stream_outcome: Option<(Duration, bool)> = None;
                    #[cfg(any(target_os = "windows", unix))]
                    if let Some(ref ipc) = ep.ipc_path {
                        if validate_ipc_path(ipc).is_ok() {
                            let connect_res = tokio::select! {
                                res = tokio::time::timeout(
                                    Duration::from_secs(5),
                                    connect_local_ipc(ipc),
                                ) => Some(res),
                                _ = ep_watch.changed() => {
                                    endpoint_changed = true;
                                    cursor = 0;
                                    last_instance_id = None;
                                    backoff_secs = 1;
                                    log_next_connect_info = true;
                                    None
                                }
                            };
                            if let Some(Ok(Ok(stream))) = connect_res {
                                let app_for_conn = app.clone();
                                let app_for_ev = app.clone();
                                let emitter_for_conn = conn_emitter.clone();
                                let locale_for_ev = Arc::clone(&self.locale);
                                let mut connected_at: Option<std::time::Instant> = None;
                                let mut received_event = false;
                                match stream_sse_over_http1(
                                    stream,
                                    &mut cursor,
                                    ep.secret.as_deref(),
                                    &mut ep_watch,
                                    &mut last_instance_id,
                                    || {
                                        connected_at = Some(std::time::Instant::now());
                                        auth_warn_limiter.reset();
                                        if log_next_connect_info {
                                            info!("Connected to NetworkHelper-Core SSE event stream via local IPC");
                                            log_next_connect_info = false;
                                        } else {
                                            debug!("Reconnected to NetworkHelper-Core SSE event stream via local IPC");
                                        }
                                        emitter_for_conn.emit_if_changed(&app_for_conn, true);
                                    },
                                    |val| {
                                        received_event = true;
                                        let loc = locale_for_ev
                                            .try_read()
                                            .map(|l| crate::i18n::Locale::from_tag(&l))
                                            .unwrap_or(crate::i18n::Locale::EnUS);
                                        crate::tray::inspect_sse_event_for_tray(
                                            &app_for_ev,
                                            loc,
                                            &val,
                                        );
                                        let _ = app_for_ev.emit("core-event", val);
                                    },
                                )
                                .await
                                {
                                    Ok(SseStreamExit::EndpointChanged) => {
                                        info!("Core endpoint changed; reconnecting IPC SSE stream");
                                        endpoint_changed = true;
                                        cursor = 0;
                                        last_instance_id = None;
                                        backoff_secs = 1;
                                        log_next_connect_info = true;
                                    }
                                    Ok(SseStreamExit::Closed) => {
                                        let mut logged_healthy_close = false;
                                        if let Some(started) = connected_at {
                                            let elapsed = started.elapsed();
                                            if elapsed >= SSE_HEALTHY_MIN_DURATION {
                                                log_next_connect_info = true;
                                                logged_healthy_close = true;
                                                info!(
                                                    uptime_secs = elapsed.as_secs(),
                                                    cursor,
                                                    transport = "ipc",
                                                    "Core SSE stream closed by server; reconnecting"
                                                );
                                            }
                                            stream_outcome = Some((elapsed, received_event));
                                        }
                                        if !logged_healthy_close {
                                            debug!("Core IPC SSE stream closed by server");
                                        }
                                    }
                                    Err(SseStreamError::HttpStatus(status)) => {
                                        if is_sse_auth_rejection(status) {
                                            match auth_warn_limiter
                                                .on_rejection(std::time::Instant::now())
                                            {
                                                Some(suppressed) => warn!(
                                                    status,
                                                    transport = "ipc",
                                                    suppressed_since_last_warn = suppressed,
                                                    "Core IPC SSE request rejected (unauthorized); check the Core API secret"
                                                ),
                                                None => debug!(
                                                    "Core IPC SSE returned HTTP {}",
                                                    status
                                                ),
                                            }
                                        } else {
                                            debug!("Core IPC SSE returned HTTP {}", status);
                                        }
                                    }
                                    Err(SseStreamError::Other(err)) => {
                                        if let Some(started) = connected_at {
                                            if started.elapsed() >= SSE_HEALTHY_MIN_DURATION {
                                                backoff_secs = 1;
                                                log_next_connect_info = true;
                                            }
                                        }
                                        warn!("Core IPC SSE stream ended: {}", err);
                                    }
                                }
                            } else if let Some(Ok(Err(e))) = connect_res {
                                debug!("Core IPC SSE connect retry: {}", e);
                            } else if let Some(Err(_)) = connect_res {
                                debug!("Core IPC SSE connect timed out");
                            }
                        }
                    }

                    conn_emitter.emit_if_changed(&app, false);
                    if endpoint_changed {
                        continue;
                    }
                    let (sleep_secs, next_backoff, warn_immediate) =
                        resolve_sse_backoff(backoff_secs, stream_outcome);
                    if warn_immediate {
                        warn!(
                            backoff_secs = sleep_secs,
                            "Core IPC SSE stream closed immediately after connect; backing off"
                        );
                    }
                    reconnect_attempt = reconnect_attempt.wrapping_add(1);
                    let sleep_dur = Duration::from_secs(sleep_secs)
                        + Duration::from_millis(sse_backoff_jitter_ms(reconnect_attempt));
                    tokio::select! {
                        _ = tokio::time::sleep(sleep_dur) => {
                            backoff_secs = next_backoff;
                        }
                        _ = ep_watch.changed() => {
                            cursor = 0;
                            last_instance_id = None;
                            backoff_secs = 1;
                            log_next_connect_info = true;
                        }
                    }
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

                let mut endpoint_changed = false;
                let mut stream_outcome: Option<(Duration, bool)> = None;
                let send_res = tokio::select! {
                    res = tokio::time::timeout(
                        Duration::from_secs(SSE_HEADER_TIMEOUT_SECS),
                        req.send(),
                    ) => Some(res),
                    _ = ep_watch.changed() => {
                        endpoint_changed = true;
                        backoff_secs = 1;
                        cursor = 0;
                        last_instance_id = None;
                        log_next_connect_info = true;
                        None
                    }
                };

                if let Some(timeout_res) = send_res {
                    match timeout_res {
                        Ok(Ok(resp)) if resp.status().is_success() => {
                            let connected_at = std::time::Instant::now();
                            let mut received_event = false;
                            let mut closed_by_server = false;
                            auth_warn_limiter.reset();
                            if log_next_connect_info {
                                info!("Connected to NetworkHelper-Core SSE event stream");
                                log_next_connect_info = false;
                            } else {
                                debug!("Reconnected to NetworkHelper-Core SSE event stream");
                            }
                            conn_emitter.emit_if_changed(&app, true);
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
                                        endpoint_changed = true;
                                        cursor = 0;
                                        last_instance_id = None;
                                        backoff_secs = 1;
                                        log_next_connect_info = true;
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
                                        parse_and_track_sse_frames(
                                            &mut raw_buf,
                                            &mut cursor,
                                            &mut last_instance_id,
                                            |val| {
                                                received_event = true;
                                                let loc = self
                                                    .locale
                                                    .try_read()
                                                    .map(|l| crate::i18n::Locale::from_tag(&l))
                                                    .unwrap_or(crate::i18n::Locale::EnUS);
                                                crate::tray::inspect_sse_event_for_tray(
                                                    &app, loc, &val,
                                                );
                                                let _ = app.emit("core-event", val);
                                            },
                                        );
                                    }
                                    Ok(Some(Err(e))) => {
                                        warn!("Core SSE stream read error: {}", e);
                                        break;
                                    }
                                    Ok(None) => {
                                        closed_by_server = true;
                                        break;
                                    }
                                    Err(_) => {
                                        warn!("Core SSE stream timed out without heartbeat; reconnecting");
                                        break;
                                    }
                                }
                            }
                            if !endpoint_changed {
                                let elapsed = connected_at.elapsed();
                                if elapsed >= SSE_HEALTHY_MIN_DURATION {
                                    log_next_connect_info = true;
                                }
                                if closed_by_server {
                                    if elapsed >= SSE_HEALTHY_MIN_DURATION {
                                        info!(
                                            uptime_secs = elapsed.as_secs(),
                                            cursor,
                                            transport = "http",
                                            "Core SSE stream closed by server; reconnecting"
                                        );
                                    } else {
                                        debug!("Core SSE stream closed by server");
                                    }
                                    stream_outcome = Some((elapsed, received_event));
                                } else if elapsed >= SSE_HEALTHY_MIN_DURATION {
                                    backoff_secs = 1;
                                }
                            }
                        }
                        Ok(Ok(resp)) => {
                            let status = resp.status().as_u16();
                            if is_sse_auth_rejection(status) {
                                match auth_warn_limiter.on_rejection(std::time::Instant::now()) {
                                    Some(suppressed) => warn!(
                                        status,
                                        suppressed_since_last_warn = suppressed,
                                        "Core SSE request rejected (unauthorized); check the Core API secret"
                                    ),
                                    None => debug!("Core SSE returned HTTP {}", status),
                                }
                            } else {
                                debug!("Core SSE returned HTTP {}", status);
                            }
                        }
                        Ok(Err(e)) => {
                            debug!("Core SSE connect retry: {}", e);
                        }
                        Err(_) => {
                            debug!(
                                "Core SSE response header timed out after {}s",
                                SSE_HEADER_TIMEOUT_SECS
                            );
                        }
                    }
                }

                conn_emitter.emit_if_changed(&app, false);
                if endpoint_changed {
                    continue;
                }
                let (sleep_secs, next_backoff, warn_immediate) =
                    resolve_sse_backoff(backoff_secs, stream_outcome);
                if warn_immediate {
                    warn!(
                        backoff_secs = sleep_secs,
                        "Core SSE stream closed immediately after connect; backing off"
                    );
                }
                reconnect_attempt = reconnect_attempt.wrapping_add(1);
                let sleep_dur = Duration::from_secs(sleep_secs)
                    + Duration::from_millis(sse_backoff_jitter_ms(reconnect_attempt));
                tokio::select! {
                    _ = tokio::time::sleep(sleep_dur) => {
                        backoff_secs = next_backoff;
                    }
                    _ = ep_watch.changed() => {
                        cursor = 0;
                        last_instance_id = None;
                        backoff_secs = 1;
                        log_next_connect_info = true;
                    }
                }
            }
        });
    }
}

pub(crate) fn default_timeout_for_path(path: &str) -> Duration {
    let base = path.split('?').next().unwrap_or(path);
    let is_slow = base == "/api/v1/ip-update/run"
        || base == "/api/v1/subscriptions/sync-all"
        || base == "/api/v1/cloudflare/refresh"
        || (base.starts_with("/api/v1/subscriptions/")
            && (base.ends_with("/sync") || base.ends_with("/preview")));
    if is_slow {
        Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
    } else {
        Duration::from_secs(DEFAULT_REQUEST_TIMEOUT_SECS)
    }
}

fn is_safe_retry_method(method: &Method) -> bool {
    *method == Method::GET || *method == Method::HEAD
}

fn check_endpoint_reachable_sync(ep: &EndpointConfig, timeout: Duration) -> bool {
    if !ep.http_url.trim().is_empty() {
        let Ok(parsed) = Url::parse(&ep.http_url) else {
            return false;
        };
        let Ok(addrs) = parsed.socket_addrs(|| None) else {
            return false;
        };
        for addr in addrs {
            if std::net::TcpStream::connect_timeout(&addr, timeout).is_ok() {
                return true;
            }
        }
        return false;
    }
    if let Some(ref ipc) = ep.ipc_path {
        if validate_ipc_path(ipc).is_err() {
            return false;
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::fs::OpenOptionsExt;
            const ERROR_PIPE_BUSY: i32 = 231;
            const PIPE_CLIENT_ACCESS_MASK: u32 = 0x0012_019b;
            const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
            const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
            match std::fs::OpenOptions::new()
                .access_mode(PIPE_CLIENT_ACCESS_MASK)
                .custom_flags(SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION)
                .open(ipc)
            {
                Ok(_) => return true,
                Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => return true,
                Err(_) => return false,
            }
        }
        #[cfg(unix)]
        {
            return std::os::unix::net::UnixStream::connect(ipc).is_ok();
        }
    }
    false
}

async fn select_reachable_endpoint<F, Fut>(
    candidates: Vec<EndpointConfig>,
    mut probe: F,
) -> Option<EndpointConfig>
where
    F: FnMut(EndpointConfig) -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    if candidates.len() <= 1 {
        return candidates.into_iter().next();
    }
    for cand in &candidates {
        if probe(cand.clone()).await {
            return Some(cand.clone());
        }
    }
    candidates.into_iter().next()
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

fn format_core_http_error(status: u16, text: &str) -> String {
    if let Ok(val) = serde_json::from_str::<Value>(text) {
        // The backup UI may replay a write only after Core explicitly reports
        // a retryable rate limit. Keep the marker independent of free-form
        // error text. All ordinary errors retain their [CODE] or HTTP prefix.
        if status == 429
            && val.pointer("/error/code").and_then(Value::as_str) == Some("RATE_LIMITED")
            && val.pointer("/error/retryable").and_then(Value::as_bool) == Some(true)
        {
            if let Some(seconds) = val
                .pointer("/error/details/retryAfterSec")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
                .filter(|&n| n > 0)
            {
                return format!(
                    "Core HTTP 429 [RATE_LIMITED] retryable=true retryAfterSec={seconds}"
                );
            }
        }
        if let Some(msg) = val.pointer("/error/message").and_then(|v| v.as_str()) {
            let code = val
                .pointer("/error/code")
                .and_then(|v| v.as_str())
                .unwrap_or("CORE_ERROR");
            return format!("[{}] {}", code, msg);
        }
    }
    let trimmed = text.trim();
    if trimmed.is_empty() {
        format!("HTTP {}", status)
    } else {
        format!("HTTP {}: {}", status, trimmed)
    }
}

fn decode_core_json_response(status: u16, text: &str) -> Result<Value, String> {
    if !(200..300).contains(&status) {
        return Err(format_core_http_error(status, text));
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

fn parse_and_track_sse_frames<F>(
    raw_buf: &mut Vec<u8>,
    cursor: &mut i64,
    last_instance_id: &mut Option<String>,
    mut on_event: F,
) where
    F: FnMut(Value),
{
    for frame in drain_sse_frames(raw_buf) {
        let mut data_lines: Vec<&str> = Vec::new();
        for line in frame.lines() {
            if let Some(rest) = line.strip_prefix("data:") {
                let val = rest.strip_prefix(' ').unwrap_or(rest);
                data_lines.push(val);
            }
        }
        if data_lines.is_empty() {
            continue;
        }
        let joined = data_lines.join("\n");
        match serde_json::from_str::<Value>(&joined) {
            Ok(val) => {
                if let Some(inst) = val.get("instanceId").and_then(|s| s.as_str()) {
                    if last_instance_id.as_deref() != Some(inst) {
                        *last_instance_id = Some(inst.to_string());
                        *cursor = 0;
                    }
                }
                if let Some(seq) = val.get("seq").and_then(|s| s.as_i64()) {
                    *cursor = seq;
                }
                on_event(val);
            }
            Err(err) => {
                debug!(
                    error = %err,
                    bytes = joined.len(),
                    "Ignoring malformed SSE JSON payload"
                );
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum SseStreamExit {
    Closed,
    EndpointChanged,
}

#[derive(Debug, PartialEq, Eq)]
enum SseStreamError {
    HttpStatus(u16),
    Other(String),
}

impl std::fmt::Display for SseStreamError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HttpStatus(status) => write!(f, "Core IPC SSE returned HTTP {}", status),
            Self::Other(msg) => f.write_str(msg),
        }
    }
}

impl From<String> for SseStreamError {
    fn from(msg: String) -> Self {
        Self::Other(msg)
    }
}

/// Streams HTTP/1.1 Server-Sent Events (`/api/v1/events`) over a local Named Pipe or Unix Domain
/// Socket when `NetworkHelper-Core` runs in IPC-only mode (`http_url` empty).
async fn stream_sse_over_http1<S, OnConnected, OnEvent>(
    mut stream: S,
    cursor: &mut i64,
    secret: Option<&str>,
    ep_watch: &mut watch::Receiver<u64>,
    last_instance_id: &mut Option<String>,
    on_connected: OnConnected,
    mut on_event: OnEvent,
) -> Result<SseStreamExit, SseStreamError>
where
    S: AsyncRead + AsyncWrite + Unpin,
    OnConnected: FnOnce(),
    OnEvent: FnMut(Value),
{
    let mut req = format!(
        "GET /api/v1/events?cursor={} HTTP/1.1\r\nHost: localhost\r\nAccept: text/event-stream\r\nConnection: close\r\n",
        *cursor
    );
    if let Some(sec) = secret {
        if !sec.is_empty() && !sec.contains('\r') && !sec.contains('\n') {
            req.push_str(&format!("Authorization: Bearer {}\r\n", sec));
        }
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("IPC SSE write request: {}", e))?;
    stream
        .flush()
        .await
        .map_err(|e| format!("IPC SSE flush request: {}", e))?;

    let mut header_buf: Vec<u8> = Vec::with_capacity(1024);
    let mut read_buf = [0u8; 4096];
    let header_deadline =
        tokio::time::Instant::now() + Duration::from_secs(SSE_HEADER_TIMEOUT_SECS);
    let header_end = loop {
        if let Some(pos) = header_buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break pos;
        }
        let read_res = tokio::select! {
            res = tokio::time::timeout_at(header_deadline, stream.read(&mut read_buf)) => res,
            _ = ep_watch.changed() => return Ok(SseStreamExit::EndpointChanged),
        };
        let n = read_res
            .map_err(|_| "IPC SSE response header timed out".to_string())?
            .map_err(|e| format!("IPC SSE read header: {}", e))?;
        if n == 0 {
            return Err(SseStreamError::Other(
                "IPC SSE closed before response headers".into(),
            ));
        }
        if header_buf.len() + n > MAX_SSE_HEADER_BYTES {
            return Err(SseStreamError::Other(
                "IPC SSE response headers exceeded 32 KiB cap".into(),
            ));
        }
        header_buf.extend_from_slice(&read_buf[..n]);
    };

    let head = String::from_utf8_lossy(&header_buf[..header_end]);
    let status_line = head.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("invalid IPC SSE HTTP status line: {}", status_line))?;
    if !(200..300).contains(&status) {
        return Err(SseStreamError::HttpStatus(status));
    }
    let mut is_chunked = false;
    for line in head.lines().skip(1) {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
        }
    }

    on_connected();

    let mut sse_buf: Vec<u8> = Vec::with_capacity(8192);
    let mut chunked = if is_chunked {
        Some(ChunkedBodyDecoder::new())
    } else {
        None
    };

    let initial_body = &header_buf[header_end + 4..];
    if !initial_body.is_empty() {
        let done = if let Some(ref mut dec) = chunked {
            dec.push(initial_body, &mut sse_buf, MAX_SSE_BUFFER_BYTES)?
        } else {
            if initial_body.len() > MAX_SSE_BUFFER_BYTES {
                return Err(SseStreamError::Other("SSE frame exceeded 2 MiB cap".into()));
            }
            sse_buf.extend_from_slice(initial_body);
            false
        };
        parse_and_track_sse_frames(&mut sse_buf, cursor, last_instance_id, &mut on_event);
        if done {
            return Ok(SseStreamExit::Closed);
        }
    }

    loop {
        let next_read = tokio::select! {
            res = tokio::time::timeout(
                Duration::from_secs(SSE_CHUNK_TIMEOUT_SECS),
                stream.read(&mut read_buf),
            ) => res,
            _ = ep_watch.changed() => return Ok(SseStreamExit::EndpointChanged),
        };
        match next_read {
            Ok(Ok(0)) => return Ok(SseStreamExit::Closed),
            Ok(Ok(n)) => {
                let done = if let Some(ref mut dec) = chunked {
                    dec.push(&read_buf[..n], &mut sse_buf, MAX_SSE_BUFFER_BYTES)?
                } else {
                    if sse_buf.len() + n > MAX_SSE_BUFFER_BYTES {
                        return Err(SseStreamError::Other("SSE frame exceeded 2 MiB cap".into()));
                    }
                    sse_buf.extend_from_slice(&read_buf[..n]);
                    false
                };
                parse_and_track_sse_frames(&mut sse_buf, cursor, last_instance_id, &mut on_event);
                if done {
                    return Ok(SseStreamExit::Closed);
                }
            }
            Ok(Err(e)) => {
                return Err(SseStreamError::Other(format!(
                    "IPC SSE stream read error: {}",
                    e
                )))
            }
            Err(_) => {
                return Err(SseStreamError::Other(
                    "Core IPC SSE stream timed out without heartbeat".into(),
                ));
            }
        }
    }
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

            // check_endpoint_reachable_sync must fail closed on remote UNC pipe paths before OS open.
            let remote_pipe_ep = EndpointConfig {
                http_url: String::new(),
                ipc_path: Some(r"\\attacker.local\pipe\networkhelper-core".into()),
                secret: None,
                mode: "service".into(),
            };
            assert!(!check_endpoint_reachable_sync(
                &remote_pipe_ep,
                Duration::from_millis(50)
            ));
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

    #[test]
    fn chunked_decoder_handles_byte_splits_and_multibyte_utf8() {
        let frame = "data: {\"msg\":\"网络助手\",\"seq\":7}\n\n";
        let wire = format!("{:x};ext=1\r\n{}\r\n0\r\n\r\n", frame.len(), frame);
        let mut dec = ChunkedBodyDecoder::new();
        let mut out = Vec::new();
        let mut done = false;
        for b in wire.as_bytes() {
            if dec.push(&[*b], &mut out, MAX_SSE_BUFFER_BYTES).unwrap() {
                done = true;
                break;
            }
        }
        assert!(done);
        let frames = drain_sse_frames(&mut out);
        assert_eq!(frames.len(), 1);
        assert!(frames[0].contains("网络助手"));

        // Reject invalid chunk size and bad terminator
        let mut bad = ChunkedBodyDecoder::new();
        let mut tmp = Vec::new();
        assert!(bad.push(b"ZZ\r\n", &mut tmp, MAX_SSE_BUFFER_BYTES).is_err());
        let mut bad_crlf = ChunkedBodyDecoder::new();
        assert!(bad_crlf
            .push(b"2\r\nabXX", &mut tmp, MAX_SSE_BUFFER_BYTES)
            .is_err());
    }

    #[tokio::test]
    async fn ipc_http1_sse_streams_chunked_events_and_tracks_cursor() {
        let (client, mut server) = tokio::io::duplex(4096);
        let server_task = tokio::spawn(async move {
            let mut req_buf = Vec::new();
            let mut tmp = [0u8; 512];
            while !req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = server.read(&mut tmp).await.unwrap();
                assert!(n > 0);
                req_buf.extend_from_slice(&tmp[..n]);
            }
            let req_text = String::from_utf8_lossy(&req_buf);
            assert!(req_text.starts_with("GET /api/v1/events?cursor=3 HTTP/1.1\r\n"));
            assert!(req_text.contains("Accept: text/event-stream\r\n"));
            assert!(req_text.contains("Authorization: Bearer tok-ipc-test-secret-0123456789ab\r\n"));

            let ev1 = "event: log.entry\ndata: {\"instanceId\":\"inst-1\",\"seq\":4,\"type\":\"log.entry\"}\n\n";
            let ev2 = "event: proxy.started\ndata: {\"instanceId\":\"inst-1\",\"seq\":5,\"type\":\"proxy.started\"}\n\n";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                ev1.len(),
                ev1,
                ev2.len(),
                ev2
            );
            server.write_all(resp.as_bytes()).await.unwrap();
            server.shutdown().await.unwrap();
        });

        let (_tx, mut rx) = watch::channel(0u64);
        let mut cursor = 3i64;
        let mut last_inst: Option<String> = None;
        let mut connected = false;
        let mut events: Vec<Value> = Vec::new();

        let exit = stream_sse_over_http1(
            client,
            &mut cursor,
            Some("tok-ipc-test-secret-0123456789ab"),
            &mut rx,
            &mut last_inst,
            || connected = true,
            |v| events.push(v),
        )
        .await
        .unwrap();

        server_task.await.unwrap();
        assert_eq!(exit, SseStreamExit::Closed);
        assert!(connected);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0]["type"], "log.entry");
        assert_eq!(events[1]["type"], "proxy.started");
        assert_eq!(cursor, 5);
        assert_eq!(last_inst.as_deref(), Some("inst-1"));
    }

    #[test]
    fn default_timeout_for_path_assigns_slow_budget_to_sync_and_refresh_routes() {
        assert_eq!(
            default_timeout_for_path("/api/v1/ip-update/run"),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
        );
        assert_eq!(
            default_timeout_for_path("/api/v1/subscriptions/sub-1/sync"),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
        );
        assert_eq!(
            default_timeout_for_path("/api/v1/subscriptions/sub-1/preview"),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
        );
        assert_eq!(
            default_timeout_for_path("/api/v1/subscriptions/sync-all"),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
        );
        assert_eq!(
            default_timeout_for_path("/api/v1/cloudflare/refresh"),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
        );
        assert_eq!(
            default_timeout_for_path("/api/v1/cloudflare/refresh?provider=bunny"),
            Duration::from_secs(SLOW_REQUEST_TIMEOUT_SECS)
        );
        assert_eq!(
            default_timeout_for_path("/api/v1/snapshot"),
            Duration::from_secs(DEFAULT_REQUEST_TIMEOUT_SECS)
        );
    }

    #[tokio::test]
    async fn select_reachable_endpoint_skips_stale_system_candidate_and_falls_back_when_none_live()
    {
        let stale_sys = EndpointConfig {
            http_url: "http://127.0.0.1:35566".into(),
            ipc_path: None,
            secret: Some("stale-endpoint-secret-0123456789".into()),
            mode: "service".into(),
        };
        let live_user = EndpointConfig {
            http_url: "http://127.0.0.1:45566".into(),
            ipc_path: None,
            secret: Some("live-endpoint-secret-01234567890".into()),
            mode: "user".into(),
        };

        let picked = select_reachable_endpoint(vec![stale_sys.clone(), live_user.clone()], |ep| {
            let is_live = ep.http_url == "http://127.0.0.1:45566";
            async move { is_live }
        })
        .await
        .unwrap();
        assert_eq!(picked.http_url, "http://127.0.0.1:45566");

        let fallback =
            select_reachable_endpoint(vec![stale_sys.clone(), live_user.clone()], |_ep| async {
                false
            })
            .await
            .unwrap();
        assert_eq!(fallback.http_url, "http://127.0.0.1:35566");
    }

    #[test]
    fn endpoint_file_deserializes_secret_configured_and_source() {
        let raw = r#"{"httpUrl":"http://127.0.0.1:35566","secretConfigured":true,"secretSource":"env","mode":"service"}"#;
        let parsed: EndpointFile = serde_json::from_str(raw).unwrap();
        assert_eq!(parsed.secret_configured, Some(true));
        assert_eq!(parsed.secret_source.as_deref(), Some("env"));
        assert!(parsed.secret.is_none());
    }

    #[test]
    fn file_discovered_endpoint_rejects_remote_urls_and_skips_user_paths_when_elevated() {
        assert!(validate_loopback_endpoint_url("http://127.0.0.1:35566").is_ok());
        assert!(validate_loopback_endpoint_url("http://[::1]:35566").is_ok());
        assert!(validate_loopback_endpoint_url("http://localhost:35566").is_ok());
        assert!(validate_loopback_endpoint_url("https://attacker.example.com:35566").is_err());
        assert!(validate_loopback_endpoint_url("https://192.168.1.5:35566").is_err());

        let dir =
            std::env::temp_dir().join(format!("nh-core-client-ep-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let remote_ep = dir.join("remote-endpoint.json");
        std::fs::write(
            &remote_ep,
            r#"{"httpUrl":"https://attacker.example.com:35566","secret":"test-endpoint-secret-0123456789a","mode":"external"}"#,
        )
        .unwrap();
        assert!(CoreClient::parse_endpoint_file(&remote_ep).is_none());

        let local_ep = dir.join("local-endpoint.json");
        std::fs::write(
            &local_ep,
            r#"{"httpUrl":"http://127.0.0.1:35566","secret":"test-endpoint-secret-0123456789a","mode":"service"}"#,
        )
        .unwrap();
        let parsed = CoreClient::parse_endpoint_file(&local_ep).expect("loopback endpoint");
        assert_eq!(parsed.http_url, "http://127.0.0.1:35566");

        // Elevated Windows mode MUST skip %APPDATA% / %LOCALAPPDATA% / env paths.
        let elevated_paths = CoreClient::collect_endpoint_file_paths(
            true,
            Some(r"C:\Users\Alice\evil-env"),
            Some(r"C:\Users\Alice\AppData\Roaming"),
            Some(std::path::Path::new(
                r"C:\Users\Alice\AppData\Local\NetworkHelper Desktop\core-data",
            )),
        );
        assert_eq!(elevated_paths.len(), 1);
        assert_eq!(
            elevated_paths[0],
            networkhelper_service_protocol::default_system_data_dir().join("core-endpoint.json")
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn check_endpoint_reachable_probes_authenticated_info_and_rejects_401() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    req.starts_with("GET /api/v1/info HTTP/1.1"),
                    "expected /api/v1/info probe, got: {}",
                    req
                );
                let resp = if req
                    .to_ascii_lowercase()
                    .contains("authorization: bearer valid-control-secret-01234567890")
                {
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}"
                } else {
                    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}"
                };
                sock.write_all(resp.as_bytes()).await.unwrap();
                let _ = sock.shutdown().await;
            }
        });

        let client = CoreClient::new();
        let unauth_ep = EndpointConfig {
            http_url: format!("http://{}", addr),
            ipc_path: None,
            secret: Some("wrong-control-secret-01234567890".into()),
            mode: "service".into(),
        };
        assert!(!client.check_endpoint_reachable(&unauth_ep).await);

        let auth_ep = EndpointConfig {
            http_url: format!("http://{}", addr),
            ipc_path: None,
            secret: Some("valid-control-secret-01234567890".into()),
            mode: "service".into(),
        };
        assert!(client.check_endpoint_reachable(&auth_ep).await);

        server.await.unwrap();
    }

    #[test]
    fn sse_backoff_grows_on_short_streams_even_after_events_and_resets_only_after_5s() {
        assert_eq!(
            next_sse_backoff_secs(1, Duration::from_millis(20), false),
            2
        );
        assert_eq!(
            next_sse_backoff_secs(2, Duration::from_millis(20), false),
            4
        );
        assert_eq!(
            next_sse_backoff_secs(8, Duration::from_millis(20), false),
            15
        );
        // Short 50ms stream that received an initial event MUST NOT reset backoff to 1s!
        assert_eq!(
            next_sse_backoff_secs(8, Duration::from_millis(50), true),
            15
        );
        assert_eq!(next_sse_backoff_secs(8, Duration::from_secs(6), false), 1);
        assert_eq!(next_sse_backoff_secs(15, Duration::from_secs(5), true), 1);

        // Logged backoff_secs (first element) must always match base sleep duration, advancing
        // exponentially across repeated short closes (1 -> 2 -> 4 -> 8 -> 15) even when
        // `received_event == true`, emitting the backoff warning every time.
        let (sleep1, next1, warn1) =
            resolve_sse_backoff(1, Some((Duration::from_millis(50), true)));
        assert_eq!((sleep1, next1, warn1), (1, 2, true));
        let (sleep2, next2, warn2) =
            resolve_sse_backoff(next1, Some((Duration::from_millis(50), true)));
        assert_eq!((sleep2, next2, warn2), (2, 4, true));
        let (sleep3, next3, warn3) =
            resolve_sse_backoff(next2, Some((Duration::from_millis(50), true)));
        assert_eq!((sleep3, next3, warn3), (4, 8, true));
        let (sleep4, next4, warn4) =
            resolve_sse_backoff(next3, Some((Duration::from_millis(50), true)));
        assert_eq!((sleep4, next4, warn4), (8, 15, true));
        let (sleep5, next5, warn5) =
            resolve_sse_backoff(next4, Some((Duration::from_millis(50), true)));
        assert_eq!((sleep5, next5, warn5), (15, 15, true));

        // Only a genuinely healthy stream (>= 5s) resets sleep back to 1s without immediate-close warning.
        assert_eq!(
            resolve_sse_backoff(15, Some((Duration::from_secs(6), false))),
            (1, 2, false)
        );
        assert_eq!(
            resolve_sse_backoff(15, Some((Duration::from_secs(5), true))),
            (1, 2, false)
        );

        // Bounded jitter stays within 0..=250 ms.
        for seed in 0..32 {
            assert!(sse_backoff_jitter_ms(seed) <= SSE_BACKOFF_JITTER_MAX_MS);
        }
    }

    #[tokio::test]
    async fn set_endpoint_rejects_remote_https_for_auto_discovery_and_allows_manual_override() {
        let client = CoreClient::new();
        let remote_ep = EndpointConfig {
            http_url: "https://remote-core.example.com:35566".into(),
            ipc_path: None,
            secret: Some("tok-0123456789abcdef".into()),
            mode: "service".into(),
        };
        assert!(
            client.set_endpoint(remote_ep.clone(), false).await.is_err(),
            "auto-discovered endpoint MUST reject non-loopback https://"
        );
        assert!(
            client.set_endpoint(remote_ep, true).await.is_ok(),
            "explicit manual override may target remote https://"
        );
    }

    #[test]
    fn parse_endpoint_file_rejects_oversized_and_hardlinked_descriptors() {
        let dir = std::env::temp_dir().join(format!(
            "nh-core-client-single-open-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // Reject file exceeding 32 KiB cap.
        let big = dir.join("big-endpoint.json");
        let pad = " ".repeat(33 * 1024);
        std::fs::write(
            &big,
            format!(r#"{{"httpUrl":"http://127.0.0.1:35566"{}}}"#, pad),
        )
        .unwrap();
        assert!(CoreClient::parse_endpoint_file(&big).is_none());

        // Reject hardlinked endpoint file (`nlink > 1`).
        let orig = dir.join("orig-endpoint.json");
        let link = dir.join("link-endpoint.json");
        std::fs::write(&orig, r#"{"httpUrl":"http://127.0.0.1:35566"}"#).unwrap();
        if std::fs::hard_link(&orig, &link).is_ok() {
            assert!(
                CoreClient::parse_endpoint_file(&link).is_none(),
                "hardlinked core-endpoint.json must be rejected"
            );
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sse_auth_warn_limiter_rate_limits_401_403_and_resets_after_connect() {
        assert!(is_sse_auth_rejection(401));
        assert!(is_sse_auth_rejection(403));
        assert!(!is_sse_auth_rejection(404));
        assert!(!is_sse_auth_rejection(500));

        let mut limiter = SseAuthWarnLimiter::default();
        let t0 = std::time::Instant::now();
        assert_eq!(limiter.on_rejection(t0), Some(0));
        assert_eq!(limiter.on_rejection(t0 + Duration::from_secs(10)), None);
        assert_eq!(limiter.on_rejection(t0 + Duration::from_secs(59)), None);
        assert_eq!(limiter.on_rejection(t0 + SSE_AUTH_WARN_INTERVAL), Some(2));
        limiter.reset();
        assert_eq!(
            limiter.on_rejection(t0 + SSE_AUTH_WARN_INTERVAL + Duration::from_secs(1)),
            Some(0)
        );
    }

    #[test]
    fn connection_state_emitter_deduplicates_identical_transitions() {
        let emitter = ConnectionStateEmitter::default();
        assert!(emitter.should_emit(false));
        assert!(!emitter.should_emit(false));
        assert!(emitter.should_emit(true));
        assert!(!emitter.should_emit(true));
        assert!(emitter.should_emit(false));
    }

    #[test]
    fn retryable_rate_limit_marker_requires_explicit_core_fields() {
        let marker = "Core HTTP 429 [RATE_LIMITED] retryable=true retryAfterSec=2";
        let normal = format!("[RATE_LIMITED] {marker}");
        let mut envelope = serde_json::json!({
            "error": {
                "code": "RATE_LIMITED",
                "message": marker,
                "retryable": true,
                "details": { "retryAfterSec": 2 }
            }
        });
        let decode = |status, body: &Value| {
            decode_core_json_response(status, &body.to_string()).unwrap_err()
        };
        assert_eq!(decode(429, &envelope), marker);
        assert_eq!(decode(503, &envelope), normal);
        assert_eq!(
            format_core_http_error(429, marker),
            format!("HTTP 429: {marker}")
        );

        envelope["error"]["code"] = Value::from("VERSION_CONFLICT");
        assert_eq!(
            decode(429, &envelope),
            format!("[VERSION_CONFLICT] {marker}")
        );
        envelope["error"]["code"] = Value::from("RATE_LIMITED");
        envelope["error"]
            .as_object_mut()
            .unwrap()
            .remove("retryable");
        assert_eq!(decode(429, &envelope), normal);
        for flag in [Value::from(false), Value::from("true"), Value::from(1)] {
            envelope["error"]["retryable"] = flag;
            assert_eq!(decode(429, &envelope), normal);
        }
        envelope["error"]["retryable"] = Value::Bool(true);
        envelope["error"]["details"] = serde_json::json!({});
        assert_eq!(decode(429, &envelope), normal);
        for invalid in [
            Value::Null,
            Value::from("2"),
            Value::from(0),
            Value::from(-1),
            Value::from(1.5),
            Value::from(u64::from(u32::MAX) + 1),
        ] {
            envelope["error"]["details"]["retryAfterSec"] = invalid;
            assert_eq!(decode(429, &envelope), normal);
        }
    }

    #[test]
    fn format_core_http_error_and_ipc_fallback_behave_cleanly() {
        assert_eq!(
            format_core_http_error(
                404,
                r#"{"error":{"code":"NOT_FOUND","message":"log file not found"}}"#
            ),
            "[NOT_FOUND] log file not found"
        );
        assert_eq!(format_core_http_error(502, ""), "HTTP 502");

        let dual = EndpointConfig {
            http_url: "http://127.0.0.1:35566".into(),
            ipc_path: Some(r"\\.\pipe\networkhelper-core".into()),
            secret: Some("tok".into()),
            mode: "service".into(),
        };
        let fb = ipc_fallback_endpoint(&dual).expect("ipc fallback");
        assert!(fb.http_url.is_empty());
        assert_eq!(fb.ipc_path.as_deref(), Some(r"\\.\pipe\networkhelper-core"));
        assert!(ipc_fallback_endpoint(&fb).is_none());
    }

    #[tokio::test]
    async fn ipc_http1_sse_reports_typed_http_status_for_401() {
        let (client, mut server) = tokio::io::duplex(2048);
        let server_task = tokio::spawn(async move {
            let mut buf = [0u8; 1024];
            let _ = server.read(&mut buf).await.unwrap();
            server
                .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
            let _ = server.shutdown().await;
        });
        let (_tx, mut rx) = watch::channel(0u64);
        let mut cursor = 0i64;
        let mut last_inst = None;
        let err = stream_sse_over_http1(
            client,
            &mut cursor,
            None,
            &mut rx,
            &mut last_inst,
            || panic!("must not report connected on 401"),
            |_| panic!("must not emit event on 401"),
        )
        .await
        .unwrap_err();
        server_task.await.unwrap();
        assert_eq!(err, SseStreamError::HttpStatus(401));
    }
}
