use crate::core_client::{CoreClient, EndpointConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tracing::info;

const SERVICE_IPC_BASE: &str = "http://127.0.0.1:35568";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceBridgeStatus {
    pub service_reachable: bool,
    pub service_mode_active: bool,
    pub sidecar_running: bool,
    pub core_binary_path: Option<String>,
    pub service_binary_path: Option<String>,
    pub service_info: Option<Value>,
    pub os: String,
    pub arch: String,
}

/// Manages communication with the SYSTEM-level `networkhelper-service` daemon
/// as well as fallback User Sidecar launching.
#[derive(Clone)]
pub struct ServiceBridge {
    http: reqwest::Client,
    sidecar_child: Arc<Mutex<Option<Child>>>,
}

impl ServiceBridge {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .build()
            .expect("service bridge http client");
        Self {
            http,
            sidecar_child: Arc::new(Mutex::new(None)),
        }
    }

    pub fn service_secret_path() -> PathBuf {
        #[cfg(target_os = "windows")]
        {
            PathBuf::from(r"C:\ProgramData\NetworkHelper\service\service.secret")
        }
        #[cfg(target_os = "macos")]
        {
            PathBuf::from("/Library/Application Support/NetworkHelper/service/service.secret")
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            PathBuf::from("/var/lib/networkhelper-service/service.secret")
        }
    }

    fn read_service_secret() -> Option<String> {
        std::fs::read_to_string(Self::service_secret_path())
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }

    pub fn locate_binary(base_name: &str) -> Option<PathBuf> {
        let exe_name = if cfg!(target_os = "windows") {
            format!("{}.exe", base_name)
        } else {
            base_name.to_string()
        };

        let mut search: Vec<PathBuf> = Vec::new();
        if let Ok(cur) = std::env::current_exe() {
            if let Some(dir) = cur.parent() {
                search.push(dir.join(&exe_name));
                search.push(dir.join("binaries").join(&exe_name));
                // Dev workspace sibling locations
                search.push(dir.join("..").join("..").join("..").join("NetworkHelper-Core").join("bin").join(&exe_name));
                search.push(dir.join("..").join("..").join(&exe_name));
            }
        }
        if let Ok(cwd) = std::env::current_dir() {
            search.push(cwd.join("..").join("NetworkHelper-Core").join("bin").join(&exe_name));
            search.push(cwd.join("target").join("release").join(&exe_name));
            search.push(cwd.join("target").join("debug").join(&exe_name));
        }

        for cand in search {
            if let Ok(canon) = cand.canonicalize() {
                if canon.is_file() {
                    return Some(canon);
                }
            }
        }
        None
    }

    async fn service_request(&self, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, String> {
        let secret = Self::read_service_secret()
            .ok_or_else(|| "SYSTEM service secret not found; install Service Mode first".to_string())?;
        let url = format!("{}{}", SERVICE_IPC_BASE, path);
        let mut req = self.http.request(method, &url).bearer_auth(secret);
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(|e| format!("Service IPC error: {}", e))?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("Service HTTP {}: {}", status.as_u16(), text));
        }
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }

    pub async fn status(&self) -> ServiceBridgeStatus {
        let svc_info = self
            .service_request(reqwest::Method::GET, "/service/v1/status", None)
            .await
            .ok();
        let service_reachable = svc_info.is_some();
        let service_mode_active = svc_info
            .as_ref()
            .and_then(|v| v.get("coreRunning"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        let mut sc = self.sidecar_child.lock().await;
        let sidecar_running = if let Some(ref mut ch) = *sc {
            matches!(ch.try_wait(), Ok(None))
        } else {
            false
        };

        ServiceBridgeStatus {
            service_reachable,
            service_mode_active,
            sidecar_running,
            core_binary_path: Self::locate_binary("networkhelper-core")
                .map(|p| p.to_string_lossy().to_string()),
            service_binary_path: Self::locate_binary("networkhelper-service")
                .map(|p| p.to_string_lossy().to_string()),
            service_info: svc_info,
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
        }
    }

    /// Requests OS privilege elevation (UAC on Windows, pkexec on Linux, osascript on macOS)
    /// to install and start the SYSTEM-level `networkhelper-service`.
    pub async fn install_system_service(&self) -> Result<String, String> {
        let svc_bin = Self::locate_binary("networkhelper-service").ok_or_else(|| {
            "networkhelper-service binary not found beside desktop app".to_string()
        })?;
        run_elevated_service_action(&svc_bin, "install")?;
        tokio::time::sleep(Duration::from_millis(800)).await;
        Ok(format!(
            "Requested SYSTEM service installation using {}",
            svc_bin.display()
        ))
    }

    /// Requests OS privilege elevation to stop and remove `networkhelper-service`.
    pub async fn uninstall_system_service(&self) -> Result<String, String> {
        let svc_bin = Self::locate_binary("networkhelper-service").ok_or_else(|| {
            "networkhelper-service binary not found beside desktop app".to_string()
        })?;
        run_elevated_service_action(&svc_bin, "uninstall")?;
        Ok("Requested SYSTEM service removal".to_string())
    }

    /// Instructs the SYSTEM service to start privileged `NetworkHelper-Core` and connects CoreClient.
    pub async fn start_core_via_service(
        &self,
        core_client: &CoreClient,
        explicit_core_bin: Option<String>,
    ) -> Result<Value, String> {
        let bin = match explicit_core_bin.filter(|s| !s.trim().is_empty()) {
            Some(p) => p,
            None => Self::locate_binary("networkhelper-core")
                .ok_or_else(|| "networkhelper-core binary not found".to_string())?
                .to_string_lossy()
                .to_string(),
        };

        let info = self
            .service_request(
                reqwest::Method::POST,
                "/service/v1/core/start",
                Some(serde_json::json!({ "coreBinary": bin })),
            )
            .await?;

        tokio::time::sleep(Duration::from_millis(600)).await;
        if let Ok(ep) = self
            .service_request(reqwest::Method::GET, "/service/v1/core/endpoint", None)
            .await
        {
            if let Some(url) = ep.get("httpUrl").and_then(|v| v.as_str()) {
                core_client
                    .set_endpoint(EndpointConfig {
                        http_url: url.to_string(),
                        secret: ep.get("secret").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        mode: "service".to_string(),
                    })
                    .await;
            }
        }
        Ok(info)
    }

    pub async fn stop_core_via_service(&self) -> Result<Value, String> {
        self.service_request(reqwest::Method::POST, "/service/v1/core/stop", Some(serde_json::json!({})))
            .await
    }

    pub async fn restart_core_via_service(&self) -> Result<Value, String> {
        self.service_request(reqwest::Method::POST, "/service/v1/core/restart", Some(serde_json::json!({})))
            .await
    }

    /// Launches `networkhelper-core` in non-elevated User Sidecar Mode when SYSTEM service is not installed.
    pub async fn start_user_sidecar(
        &self,
        core_client: &CoreClient,
        explicit_core_bin: Option<String>,
    ) -> Result<String, String> {
        let bin = match explicit_core_bin.filter(|s| !s.trim().is_empty()) {
            Some(p) => PathBuf::from(p),
            None => Self::locate_binary("networkhelper-core")
                .ok_or_else(|| "networkhelper-core binary not found".to_string())?,
        };
        let mut guard = self.sidecar_child.lock().await;
        if let Some(ref mut ch) = *guard {
            if matches!(ch.try_wait(), Ok(None)) {
                return Ok("User sidecar already running".into());
            }
        }

        let mut cmd = Command::new(&bin);
        cmd.args(["serve", "--mode", "user"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = cmd
            .spawn()
            .map_err(|e| format!("spawn user sidecar {}: {}", bin.display(), e))?;
        let pid = child.id();
        *guard = Some(child);
        drop(guard);

        tokio::time::sleep(Duration::from_millis(600)).await;
        core_client.refresh_discovered_endpoint().await;
        info!(pid, "Started NetworkHelper-Core in user sidecar mode");
        Ok(format!("Started user sidecar (PID {})", pid))
    }

    pub async fn stop_user_sidecar(&self) -> Result<String, String> {
        let mut guard = self.sidecar_child.lock().await;
        if let Some(mut ch) = guard.take() {
            let _ = ch.kill();
            let _ = ch.wait();
            return Ok("Stopped user sidecar".into());
        }
        Ok("User sidecar is not running".into())
    }
}

fn run_elevated_service_action(service_bin: &PathBuf, action: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        // Trigger standard Windows UAC elevation prompt via Start-Process -Verb RunAs.
        let ps_cmd = format!(
            "Start-Process -FilePath '{}' -ArgumentList '{}' -Verb RunAs -Wait",
            service_bin.display().to_string().replace('\'', "''"),
            action
        );
        let status = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps_cmd])
            .status()
            .map_err(|e| format!("UAC elevation trigger failed: {}", e))?;
        if !status.success() {
            return Err("UAC elevation was canceled or failed".into());
        }
        Ok(())
    }
    #[cfg(target_os = "linux")]
    {
        let status = Command::new("pkexec")
            .arg(service_bin)
            .arg(action)
            .status()
            .map_err(|e| format!("pkexec elevation failed: {}", e))?;
        if !status.success() {
            return Err("pkexec authentication failed or canceled".into());
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let script = format!(
            "do shell script \"'{}' {}\" with administrator privileges",
            service_bin.display(),
            action
        );
        let status = Command::new("osascript")
            .args(["-e", &script])
            .status()
            .map_err(|e| format!("osascript elevation failed: {}", e))?;
        if !status.success() {
            return Err("macOS administrator authorization canceled or failed".into());
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = (service_bin, action);
        Err("elevated service action unsupported on this OS".into())
    }
}
