use futures_util::StreamExt;
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::RwLock;
use tracing::{debug, info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointConfig {
    pub http_url: String,
    pub secret: Option<String>,
    pub mode: String, // "service" | "sidecar" | "external"
}

impl Default for EndpointConfig {
    fn default() -> Self {
        Self {
            http_url: "http://127.0.0.1:35566".to_string(),
            secret: None,
            mode: "external".to_string(),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EndpointFile {
    http_url: Option<String>,
    secret: Option<String>,
    mode: Option<String>,
}

/// Async typed client for NetworkHelper-Core Control API v1.
#[derive(Clone)]
pub struct CoreClient {
    http: reqwest::Client,
    endpoint: Arc<RwLock<EndpointConfig>>,
    locale: Arc<RwLock<String>>,
}

impl CoreClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("build reqwest client");
        let initial = Self::discover_endpoint().unwrap_or_default();
        let initial_locale = crate::i18n::Locale::detect_system().as_str().to_string();
        Self {
            http,
            endpoint: Arc::new(RwLock::new(initial)),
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

    /// Discovers core-endpoint.json prioritizing SYSTEM service data directory, then user data directory.
    pub fn discover_endpoint() -> Option<EndpointConfig> {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Ok(env_dir) = std::env::var("NETWORKHELPER_DATA_DIR") {
            if !env_dir.trim().is_empty() {
                candidates.push(PathBuf::from(env_dir).join("core-endpoint.json"));
            }
        }
        #[cfg(target_os = "windows")]
        {
            candidates.push(PathBuf::from(r"C:\ProgramData\NetworkHelper\core\core-endpoint.json"));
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
            candidates.push(PathBuf::from("/var/lib/networkhelper-core/core-endpoint.json"));
            if let Ok(home) = std::env::var("HOME") {
                candidates.push(
                    PathBuf::from(home)
                        .join(".config/networkhelper-core/core-endpoint.json"),
                );
            }
        }

        for path in candidates {
            if let Ok(raw) = std::fs::read_to_string(&path) {
                if let Ok(parsed) = serde_json::from_str::<EndpointFile>(&raw) {
                    if let Some(url) = parsed.http_url {
                        if !url.trim().is_empty() {
                            return Some(EndpointConfig {
                                http_url: url.trim_end_matches('/').to_string(),
                                secret: parsed.secret,
                                mode: parsed.mode.unwrap_or_else(|| "external".into()),
                            });
                        }
                    }
                }
            }
        }
        None
    }

    pub async fn set_endpoint(&self, ep: EndpointConfig) {
        let mut w = self.endpoint.write().await;
        *w = ep;
    }

    pub async fn get_endpoint(&self) -> EndpointConfig {
        self.endpoint.read().await.clone()
    }

    pub async fn refresh_discovered_endpoint(&self) -> EndpointConfig {
        if let Some(found) = Self::discover_endpoint() {
            self.set_endpoint(found.clone()).await;
            return found;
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
        let status = resp.status();
        let text = resp
            .text()
            .await
            .map_err(|e| format!("Failed reading Core response: {}", e))?;

        if !status.is_success() {
            if let Ok(val) = serde_json::from_str::<Value>(&text) {
                if let Some(msg) = val.pointer("/error/message").and_then(|v| v.as_str()) {
                    let code = val
                        .pointer("/error/code")
                        .and_then(|v| v.as_str())
                        .unwrap_or("CORE_ERROR");
                    return Err(format!("[{}] {}", code, msg));
                }
            }
            return Err(format!("HTTP {}: {}", status.as_u16(), text.trim()));
        }

        if text.trim().is_empty() {
            return Ok(serde_json::json!({}));
        }
        serde_json::from_str(&text).map_err(|e| format!("Decode Core JSON failed: {}", e))
    }

    pub async fn get_text(&self, path: &str) -> Result<String, String> {
        let ep = self.get_endpoint().await;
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
        resp.text().await.map_err(|e| e.to_string())
    }

    /// Spawns a resilient background SSE forwarder pushing Core events to Tauri's frontend as `core-event`.
    pub fn spawn_sse_forwarder(self, app: AppHandle) {
        tauri::async_runtime::spawn(async move {
            let sse_http = reqwest::Client::builder().build().expect("sse client");
            let mut cursor: i64 = 0;

            loop {
                let ep = self.refresh_discovered_endpoint().await;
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

                match req.send().await {
                    Ok(resp) if resp.status().is_success() => {
                        info!("Connected to NetworkHelper-Core SSE event stream");
                        let _ = app.emit("core-connection", serde_json::json!({ "connected": true }));
                        let mut stream = resp.bytes_stream();
                        let mut buf = String::new();

                        while let Some(chunk) = stream.next().await {
                            match chunk {
                                Ok(bytes) => {
                                    buf.push_str(&String::from_utf8_lossy(&bytes));
                                    while let Some(idx) = buf.find("\n\n") {
                                        let frame = buf[..idx].to_string();
                                        buf.drain(..idx + 2);
                                        for line in frame.lines() {
                                            if let Some(data) = line.strip_prefix("data:") {
                                                if let Ok(val) = serde_json::from_str::<Value>(data.trim()) {
                                                    if let Some(seq) = val.get("seq").and_then(|s| s.as_i64()) {
                                                        cursor = seq;
                                                    }
                                                    let _ = app.emit("core-event", val);
                                                }
                                            }
                                        }
                                    }
                                }
                                Err(e) => {
                                    warn!("Core SSE stream read error: {}", e);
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
                let _ = app.emit("core-connection", serde_json::json!({ "connected": false }));
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }
}
