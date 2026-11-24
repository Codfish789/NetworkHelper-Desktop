use crate::core_client::{CoreClient, EndpointConfig};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Mutex;
use tracing::info;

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

/// Manages OS-authenticated local IPC communication with `networkhelper-service`
/// (Named Pipe on Windows, Unix Domain Socket on Linux/macOS) as well as fallback User Sidecar launching.
#[derive(Clone)]
pub struct ServiceBridge {
    sidecar_child: Arc<Mutex<Option<Child>>>,
}

impl ServiceBridge {
    pub fn new() -> Self {
        Self {
            sidecar_child: Arc::new(Mutex::new(None)),
        }
    }

    pub fn service_ipc_endpoint() -> &'static str {
        #[cfg(target_os = "windows")]
        {
            r"\\.\pipe\networkhelper-service"
        }
        #[cfg(target_os = "macos")]
        {
            "/var/run/networkhelper-service.sock"
        }
        #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
        {
            "/run/networkhelper-service/service.sock"
        }
    }

    /// Locates bundled companion binaries strictly relative to current_exe() in release builds.
    /// Development sibling workspace paths are enabled only under `cfg(debug_assertions)`.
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
                #[cfg(debug_assertions)]
                {
                    search.push(
                        dir.join("..")
                            .join("..")
                            .join("..")
                            .join("NetworkHelper-Core")
                            .join("bin")
                            .join(&exe_name),
                    );
                    search.push(dir.join("..").join("..").join(&exe_name));
                }
            }
        }
        #[cfg(debug_assertions)]
        if let Ok(cwd) = std::env::current_dir() {
            search.push(cwd.join("..").join("NetworkHelper-Core").join("bin").join(&exe_name));
            search.push(cwd.join("target").join("release").join(&exe_name));
            search.push(cwd.join("target").join("debug").join(&exe_name));
        }

        for cand in search {
            if let Ok(meta) = std::fs::symlink_metadata(&cand) {
                if meta.file_type().is_symlink() {
                    continue;
                }
            }
            if let Ok(canon) = cand.canonicalize() {
                if canon.is_file() {
                    return Some(canon);
                }
            }
        }
        None
    }

    async fn service_request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let payload = match body {
            Some(v) => serde_json::to_vec(&v).map_err(|e| e.to_string())?,
            None => Vec::new(),
        };
        let raw_resp = tokio::time::timeout(
            Duration::from_secs(6),
            ipc_http_exchange(Self::service_ipc_endpoint(), method, path, &payload),
        )
        .await
        .map_err(|_| "Service IPC request timed out".to_string())??;

        if !(200..300).contains(&raw_resp.status) {
            return Err(format!("Service HTTP {}: {}", raw_resp.status, raw_resp.body));
        }
        serde_json::from_str(&raw_resp.body).map_err(|e| e.to_string())
    }

    pub async fn status(&self) -> ServiceBridgeStatus {
        let svc_info = self
            .service_request("GET", "/service/v1/status", None)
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

    /// Requests OS privilege elevation to install pinned binaries into root/Administrator-owned
    /// storage and start `networkhelper-service`.
    pub async fn install_system_service(&self) -> Result<String, String> {
        let svc_bin = Self::locate_binary("networkhelper-service").ok_or_else(|| {
            "networkhelper-service binary not found beside desktop app".to_string()
        })?;
        let core_bin = Self::locate_binary("networkhelper-core").ok_or_else(|| {
            "networkhelper-core binary not found beside desktop app".to_string()
        })?;
        run_elevated_service_action(&svc_bin, "install", Some(&core_bin))?;
        tokio::time::sleep(Duration::from_millis(800)).await;
        Ok(format!(
            "Requested pinned SYSTEM service installation using {}",
            svc_bin.display()
        ))
    }

    /// Requests OS privilege elevation to stop and remove `networkhelper-service`.
    pub async fn uninstall_system_service(&self) -> Result<String, String> {
        let svc_bin = Self::locate_binary("networkhelper-service").ok_or_else(|| {
            "networkhelper-service binary not found beside desktop app".to_string()
        })?;
        run_elevated_service_action(&svc_bin, "uninstall", None)?;
        Ok("Requested SYSTEM service removal".to_string())
    }

    /// Instructs the SYSTEM service to start its root-pinned `NetworkHelper-Core` binary and connects CoreClient.
    pub async fn start_core_via_service(
        &self,
        core_client: &CoreClient,
    ) -> Result<Value, String> {
        let info = self
            .service_request("POST", "/service/v1/core/start", Some(serde_json::json!({})))
            .await?;

        tokio::time::sleep(Duration::from_millis(600)).await;
        if let Ok(ep) = self
            .service_request("GET", "/service/v1/core/endpoint", None)
            .await
        {
            if let Some(url) = ep.get("httpUrl").and_then(|v| v.as_str()) {
                let _ = core_client
                    .set_endpoint(
                        EndpointConfig {
                            http_url: url.to_string(),
                            secret: ep
                                .get("secret")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string()),
                            mode: "service".to_string(),
                        },
                        false,
                    )
                    .await;
            }
        }
        Ok(info)
    }

    pub async fn stop_core_via_service(&self) -> Result<Value, String> {
        self.service_request("POST", "/service/v1/core/stop", Some(serde_json::json!({})))
            .await
    }

    pub async fn restart_core_via_service(&self) -> Result<Value, String> {
        self.service_request(
            "POST",
            "/service/v1/core/restart",
            Some(serde_json::json!({})),
        )
        .await
    }

    /// Launches `networkhelper-core` in non-elevated User Sidecar Mode when SYSTEM service is not installed.
    pub async fn start_user_sidecar(
        &self,
        core_client: &CoreClient,
        explicit_core_bin: Option<String>,
    ) -> Result<String, String> {
        let bin = match explicit_core_bin.filter(|s| !s.trim().is_empty()) {
            Some(p) => {
                let pb = PathBuf::from(p);
                if !pb.is_absolute() || !pb.is_file() {
                    return Err("explicit sidecar core binary must be an absolute existing file".into());
                }
                pb
            }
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

    pub async fn stop_user_sidecar_graceful(&self, core_client: &CoreClient) {
        let has_sidecar = {
            let mut guard = self.sidecar_child.lock().await;
            match guard.as_mut() {
                Some(ch) => matches!(ch.try_wait(), Ok(None)),
                None => false,
            }
        };
        if !has_sidecar {
            return;
        }
        let _ = core_client
            .request(
                reqwest::Method::POST,
                "/api/v1/shutdown",
                Some(serde_json::json!({})),
            )
            .await;
        tokio::time::sleep(Duration::from_millis(500)).await;
        let _ = self.stop_user_sidecar().await;
    }
}

struct RawIpcResponse {
    status: u16,
    body: String,
}

async fn ipc_http_exchange(
    endpoint: &str,
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    #[cfg(target_os = "windows")]
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        let stream = ClientOptions::new()
            .open(endpoint)
            .map_err(|e| format!("Service IPC pipe unavailable ({}): {}", endpoint, e))?;
        http1_over_stream(stream, method, path, body).await
    }
    #[cfg(unix)]
    {
        let stream = tokio::net::UnixStream::connect(endpoint)
            .await
            .map_err(|e| format!("Service IPC socket unavailable ({}): {}", endpoint, e))?;
        http1_over_stream(stream, method, path, body).await
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let _ = (endpoint, method, path, body);
        Err("Service IPC unsupported on this OS".into())
    }
}

async fn http1_over_stream<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    if !body.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("IPC write header: {}", e))?;
    if !body.is_empty() {
        stream
            .write_all(body)
            .await
            .map_err(|e| format!("IPC write body: {}", e))?;
    }
    stream
        .flush()
        .await
        .map_err(|e| format!("IPC flush: {}", e))?;

    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| format!("IPC read: {}", e))?;
        if n == 0 {
            break;
        }
        if raw.len() + n > 1024 * 1024 {
            return Err("Service IPC response exceeded 1 MiB limit".into());
        }
        raw.extend_from_slice(&chunk[..n]);
    }
    parse_http1_response(&raw)
}

fn parse_http1_response(raw: &[u8]) -> Result<RawIpcResponse, String> {
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "malformed Service IPC HTTP response".to_string())?;
    let head = String::from_utf8_lossy(&raw[..sep]);
    let status_line = head.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("invalid HTTP status line: {}", status_line))?;

    let is_chunked = head.lines().any(|l| {
        let low = l.to_ascii_lowercase();
        low.starts_with("transfer-encoding:") && low.contains("chunked")
    });
    let body_bytes = &raw[sep + 4..];
    let decoded = if is_chunked {
        decode_chunked(body_bytes)?
    } else {
        body_bytes.to_vec()
    };
    Ok(RawIpcResponse {
        status,
        body: String::from_utf8_lossy(&decoded).to_string(),
    })
}

fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    while let Some(crlf) = data.windows(2).position(|w| w == b"\r\n") {
        let size_str = std::str::from_utf8(&data[..crlf])
            .map_err(|_| "invalid chunk size")?
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(size_str, 16).map_err(|_| "invalid hex chunk size")?;
        data = &data[crlf + 2..];
        if size == 0 {
            break;
        }
        if data.len() < size + 2 {
            return Err("truncated chunked IPC response".into());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size + 2..];
    }
    Ok(out)
}

#[allow(dead_code)]
pub fn escape_posix_single_quoted(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[allow(dead_code)]
pub fn escape_applescript_string(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

fn run_elevated_service_action(
    service_bin: &Path,
    action: &str,
    core_src: Option<&Path>,
) -> Result<(), String> {
    if action != "install" && action != "uninstall" {
        return Err(format!("unsupported elevated action: {}", action));
    }
    #[cfg(target_os = "windows")]
    {
        let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
        let ps_exe = PathBuf::from(root)
            .join("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");

        let esc_ps = |s: &str| s.replace('\'', "''");
        let svc_escaped = esc_ps(&service_bin.to_string_lossy());
        let arg_list = match core_src {
            Some(c) => format!(
                "@('{}','--core-src','{}')",
                action,
                esc_ps(&c.to_string_lossy())
            ),
            None => format!("@('{}')", action),
        };
        let ps_cmd = format!(
            "Start-Process -FilePath '{}' -ArgumentList {} -Verb RunAs -Wait",
            svc_escaped, arg_list
        );
        let status = Command::new(ps_exe)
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
        let pkexec = if Path::new("/usr/bin/pkexec").exists() {
            "/usr/bin/pkexec"
        } else {
            "/bin/pkexec"
        };
        let mut cmd = Command::new(pkexec);
        cmd.arg(service_bin).arg(action);
        if let Some(c) = core_src {
            cmd.arg("--core-src").arg(c);
        }
        let status = cmd
            .status()
            .map_err(|e| format!("pkexec elevation failed: {}", e))?;
        if !status.success() {
            return Err("pkexec authentication failed or canceled".into());
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let mut shell_cmd = format!(
            "{} {}",
            escape_posix_single_quoted(&service_bin.to_string_lossy()),
            action
        );
        if let Some(c) = core_src {
            shell_cmd.push_str(&format!(
                " --core-src {}",
                escape_posix_single_quoted(&c.to_string_lossy())
            ));
        }
        let script = format!(
            "do shell script \"{}\" with administrator privileges",
            escape_applescript_string(&shell_cmd)
        );
        let status = Command::new("/usr/bin/osascript")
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
        let _ = (service_bin, action, core_src);
        Err("elevated service action unsupported on this OS".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_applescript_and_shell_safely() {
        let tricky = r#"/Users/O'Reilly/App "Test"\bin/svc"#;
        let sh = escape_posix_single_quoted(tricky);
        assert!(sh.contains(r"'\''"));
        let as_str = escape_applescript_string(&sh);
        assert!(as_str.contains(r#"\""#));
        assert!(as_str.contains(r"\\"));
    }

    #[test]
    fn parses_http1_and_chunked_ipc_responses() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"ok\":true}";
        let parsed = parse_http1_response(raw).unwrap();
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.body, "{\"ok\":true}");

        let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        let parsed2 = parse_http1_response(chunked).unwrap();
        assert_eq!(parsed2.body, "{\"a\":1}");
    }
}
