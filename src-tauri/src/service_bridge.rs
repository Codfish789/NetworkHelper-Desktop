use crate::core_client::{CoreClient, EndpointConfig};
use networkhelper_service_protocol::{default_install_bin_dir, default_service_ipc_endpoint};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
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

    pub fn service_ipc_endpoint() -> String {
        default_service_ipc_endpoint()
    }

    /// Queries the running SYSTEM service over OS-authenticated local IPC for Core's live endpoint
    /// (primary discovery path in Service Mode when `C:\ProgramData\...\core-endpoint.json` is admin-only).
    pub async fn query_service_core_endpoint() -> Option<EndpointConfig> {
        let ep_addr = Self::service_ipc_endpoint();
        let raw = tokio::time::timeout(
            Duration::from_secs(2),
            ipc_http_exchange(&ep_addr, "GET", "/service/v1/core/endpoint", &[]),
        )
        .await
        .ok()?
        .ok()?;
        if !(200..300).contains(&raw.status) {
            return None;
        }
        let val: Value = serde_json::from_str(&raw.body).ok()?;
        let http_url = val
            .get("httpUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let ipc_path = val
            .get("ipcPath")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        if http_url.is_empty() && ipc_path.is_none() {
            return None;
        }
        Some(EndpointConfig {
            http_url,
            ipc_path,
            secret: val
                .get("secret")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string()),
            mode: "service".to_string(),
        })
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
            search.push(
                cwd.join("..")
                    .join("NetworkHelper-Core")
                    .join("bin")
                    .join(&exe_name),
            );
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
        timeout_secs: u64,
    ) -> Result<Value, String> {
        let payload = match body {
            Some(v) => serde_json::to_vec(&v).map_err(|e| e.to_string())?,
            None => Vec::new(),
        };
        let ep_addr = Self::service_ipc_endpoint();
        let raw_resp = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            ipc_http_exchange(&ep_addr, method, path, &payload),
        )
        .await
        .map_err(|_| "Service IPC request timed out".to_string())??;

        if !(200..300).contains(&raw_resp.status) {
            return Err(format!(
                "Service HTTP {}: {}",
                raw_resp.status, raw_resp.body
            ));
        }
        serde_json::from_str(&raw_resp.body).map_err(|e| e.to_string())
    }

    pub async fn status(&self) -> ServiceBridgeStatus {
        let svc_info = self
            .service_request("GET", "/service/v1/status", None, 4)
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

    /// Requests OS privilege elevation (in a blocking worker thread so the async runtime never stalls)
    /// to install pinned binaries into root/Administrator-owned storage and start `networkhelper-service`.
    pub async fn install_system_service(&self) -> Result<String, String> {
        let svc_bin = Self::locate_binary("networkhelper-service").ok_or_else(|| {
            "networkhelper-service binary not found beside desktop app".to_string()
        })?;
        let core_bin = Self::locate_binary("networkhelper-core")
            .ok_or_else(|| "networkhelper-core binary not found beside desktop app".to_string())?;
        let svc_clone = svc_bin.clone();
        let core_clone = core_bin.clone();
        tokio::task::spawn_blocking(move || {
            run_elevated_service_action(&svc_clone, "install", Some(&core_clone))
        })
        .await
        .map_err(|e| format!("elevation task join failed: {}", e))??;

        tokio::time::sleep(Duration::from_millis(600)).await;
        Ok(format!(
            "Installed and started pinned SYSTEM service using {}",
            svc_bin.display()
        ))
    }

    /// Requests OS privilege elevation to stop and remove `networkhelper-service`.
    /// Prefers the root/Administrator-installed pinned service binary when present.
    pub async fn uninstall_system_service(&self) -> Result<String, String> {
        let svc_name = if cfg!(target_os = "windows") {
            "networkhelper-service.exe"
        } else {
            "networkhelper-service"
        };
        let pinned = default_install_bin_dir().join(svc_name);
        let svc_bin = if std::fs::symlink_metadata(&pinned)
            .map(|m| !m.file_type().is_symlink() && m.is_file())
            .unwrap_or(false)
        {
            pinned
        } else {
            Self::locate_binary("networkhelper-service").ok_or_else(|| {
                "networkhelper-service binary not found beside desktop app".to_string()
            })?
        };
        let svc_clone = svc_bin.clone();
        tokio::task::spawn_blocking(move || {
            run_elevated_service_action(&svc_clone, "uninstall", None)
        })
        .await
        .map_err(|e| format!("elevation task join failed: {}", e))??;
        Ok("Uninstalled SYSTEM service".to_string())
    }

    async fn poll_and_bind_service_core_endpoint(&self, core_client: &CoreClient) {
        for _ in 0..12 {
            if let Some(ep) = Self::query_service_core_endpoint().await {
                if core_client.set_endpoint(ep, false).await.is_ok() {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// Instructs the SYSTEM service to start its root-pinned `NetworkHelper-Core` binary and binds CoreClient.
    pub async fn start_core_via_service(&self, core_client: &CoreClient) -> Result<Value, String> {
        let info = self
            .service_request(
                "POST",
                "/service/v1/core/start",
                Some(serde_json::json!({})),
                10,
            )
            .await?;
        self.poll_and_bind_service_core_endpoint(core_client).await;
        Ok(info)
    }

    pub async fn stop_core_via_service(&self) -> Result<Value, String> {
        self.service_request(
            "POST",
            "/service/v1/core/stop",
            Some(serde_json::json!({})),
            15,
        )
        .await
    }

    pub async fn restart_core_via_service(
        &self,
        core_client: &CoreClient,
    ) -> Result<Value, String> {
        let info = self
            .service_request(
                "POST",
                "/service/v1/core/restart",
                Some(serde_json::json!({})),
                15,
            )
            .await?;
        self.poll_and_bind_service_core_endpoint(core_client).await;
        Ok(info)
    }

    /// Launches `networkhelper-core` in non-elevated User Sidecar Mode when SYSTEM service is not installed.
    /// In release builds, arbitrary WebView-supplied binary paths are strictly rejected.
    pub async fn start_user_sidecar(
        &self,
        core_client: &CoreClient,
        explicit_core_bin: Option<String>,
    ) -> Result<String, String> {
        let bin = match explicit_core_bin.filter(|s| !s.trim().is_empty()) {
            Some(p) => {
                #[cfg(not(debug_assertions))]
                {
                    let _ = p;
                    return Err(
                        "custom sidecar binary paths are disabled in release builds; bundled networkhelper-core is required"
                            .into(),
                    );
                }
                #[cfg(debug_assertions)]
                {
                    let pb = PathBuf::from(p);
                    let meta = std::fs::symlink_metadata(&pb).map_err(|_| {
                        "explicit sidecar core binary must be an absolute existing file"
                    })?;
                    if !pb.is_absolute() || meta.file_type().is_symlink() || !meta.is_file() {
                        return Err(
                            "explicit sidecar core binary must be an absolute non-symlink file"
                                .into(),
                        );
                    }
                    pb
                }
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

        for _ in 0..8 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            core_client.refresh_discovered_endpoint().await;
            if core_client
                .request(reqwest::Method::GET, "/api/v1/healthz", None)
                .await
                .is_ok()
            {
                break;
            }
        }
        info!(pid, "Started NetworkHelper-Core in user sidecar mode");
        Ok(format!("Started user sidecar (PID {})", pid))
    }

    pub async fn stop_user_sidecar(&self) -> Result<String, String> {
        let child_opt = {
            let mut guard = self.sidecar_child.lock().await;
            guard.take()
        };
        if let Some(mut ch) = child_opt {
            let _ = tokio::task::spawn_blocking(move || {
                if matches!(ch.try_wait(), Ok(None)) {
                    let _ = ch.kill();
                    let _ = ch.wait();
                }
            })
            .await;
            return Ok("Stopped user sidecar".into());
        }
        Ok("User sidecar is not running".into())
    }

    pub async fn stop_user_sidecar_graceful(&self, core_client: &CoreClient) {
        let sidecar_pid = {
            let mut guard = self.sidecar_child.lock().await;
            match guard.as_mut() {
                Some(ch) => {
                    if matches!(ch.try_wait(), Ok(None)) {
                        Some(ch.id())
                    } else {
                        None
                    }
                }
                None => None,
            }
        };
        let Some(expected_pid) = sidecar_pid else {
            return;
        };
        // Only send /api/v1/shutdown if core_client is targeting a loopback endpoint belonging
        // to OUR tracked sidecar PID (never shut down an unrelated SYSTEM or external Core!).
        let ep = core_client.get_endpoint().await;
        let is_local_http = ep.http_url.starts_with("http://127.0.0.1:")
            || ep.http_url.starts_with("http://[::1]:")
            || ep.http_url.starts_with("http://localhost:");
        if is_local_http || ep.http_url.trim().is_empty() {
            let pid_matches = match tokio::time::timeout(
                Duration::from_secs(1),
                core_client.request(reqwest::Method::GET, "/api/v1/info", None),
            )
            .await
            {
                Ok(Ok(info)) => {
                    info.get("pid").and_then(|v| v.as_u64()) == Some(expected_pid as u64)
                }
                _ => false,
            };
            if pid_matches {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    core_client.request(
                        reqwest::Method::POST,
                        "/api/v1/shutdown",
                        Some(serde_json::json!({})),
                    ),
                )
                .await;
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
        let _ = self.stop_user_sidecar().await;
    }
}

pub(crate) struct RawIpcResponse {
    pub(crate) status: u16,
    pub(crate) body: String,
}

pub(crate) async fn ipc_http_exchange(
    endpoint: &str,
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    ipc_http_exchange_with_headers(endpoint, method, path, &[], body).await
}

pub(crate) async fn ipc_http_exchange_with_headers(
    endpoint: &str,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    #[cfg(target_os = "windows")]
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        const ERROR_PIPE_BUSY: i32 = 231;
        const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
        const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
        let deadline = Instant::now() + Duration::from_secs(3);
        let stream = loop {
            let mut opts = ClientOptions::new();
            opts.security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION);
            match opts.open(endpoint) {
                Ok(s) => break s,
                Err(e)
                    if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(e) => {
                    return Err(format!("IPC pipe unavailable ({}): {}", endpoint, e));
                }
            }
        };
        http1_over_stream(stream, method, path, extra_headers, body).await
    }
    #[cfg(unix)]
    {
        let _ = Instant::now();
        let stream = tokio::net::UnixStream::connect(endpoint)
            .await
            .map_err(|e| format!("IPC socket unavailable ({}): {}", endpoint, e))?;
        http1_over_stream(stream, method, path, extra_headers, body).await
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let _ = (endpoint, method, path, extra_headers, body);
        Err("IPC unsupported on this OS".into())
    }
}

async fn http1_over_stream<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    if path.contains('\r') || path.contains('\n') {
        return Err("invalid IPC request path".into());
    }
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    for (k, v) in extra_headers {
        if !k.contains('\r') && !k.contains('\n') && !v.contains('\r') && !v.contains('\n') {
            req.push_str(&format!("{}: {}\r\n", k, v));
        }
    }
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
        if raw.len() + n > 4 * 1024 * 1024 {
            return Err("IPC response exceeded 4 MiB limit".into());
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

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    for l in head.lines().skip(1) {
        if let Some((k, v)) = l.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            } else if key == "content-length" {
                content_length = val.parse::<usize>().ok();
            }
        }
    }
    let body_bytes = &raw[sep + 4..];
    let decoded = if is_chunked {
        decode_chunked(body_bytes)?
    } else {
        if let Some(expected) = content_length {
            if body_bytes.len() < expected {
                return Err("truncated IPC HTTP response body".into());
            }
            body_bytes[..expected].to_vec()
        } else {
            body_bytes.to_vec()
        }
    };
    Ok(RawIpcResponse {
        status,
        body: String::from_utf8_lossy(&decoded).to_string(),
    })
}

fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut saw_terminator = false;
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
            saw_terminator = true;
            break;
        }
        let needed = size
            .checked_add(2)
            .ok_or_else(|| "chunk size overflow".to_string())?;
        if data.len() < needed {
            return Err("truncated chunked IPC response".into());
        }
        if &data[size..needed] != b"\r\n" {
            return Err("malformed chunk terminator in IPC response".into());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[needed..];
    }
    if !saw_terminator {
        return Err("missing terminating 0-length chunk in IPC response".into());
    }
    Ok(out)
}

/// Quotes a single argument according to Windows `CommandLineToArgvW` rules.
#[allow(dead_code)]
pub fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| c == ' ' || c == '\t' || c == '"') {
        return arg.to_string();
    }
    let mut out = String::with_capacity(arg.len() + 2);
    out.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}

#[allow(dead_code)]
pub fn escape_posix_single_quoted(s: &str) -> Result<String, String> {
    if s.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("refusing control character in elevated shell argument".into());
    }
    Ok(format!("'{}'", s.replace('\'', "'\\''")))
}

#[allow(dead_code)]
pub fn escape_applescript_string(s: &str) -> Result<String, String> {
    if s.chars().any(|c| c == '\0' || c == '\r' || c == '\n') {
        return Err("refusing control character in AppleScript argument".into());
    }
    Ok(s.replace('\\', "\\\\").replace('"', "\\\""))
}

#[cfg(target_os = "windows")]
fn current_windows_user_sid() -> Option<String> {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    unsafe {
        let mut token: HANDLE = INVALID_HANDLE_VALUE;
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let mut len = 0u32;
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
        if len == 0 {
            CloseHandle(token);
            return None;
        }
        let mut buf = vec![0u8; len as usize];
        let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut _, len, &mut len);
        CloseHandle(token);
        if ok == 0 {
            return None;
        }
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        let mut wide_ptr: *mut u16 = null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut wide_ptr) == 0 || wide_ptr.is_null() {
            return None;
        }
        let mut slen = 0usize;
        while *wide_ptr.add(slen) != 0 {
            slen += 1;
        }
        let out = String::from_utf16_lossy(std::slice::from_raw_parts(wide_ptr, slen));
        LocalFree(wide_ptr as HLOCAL);
        if out.starts_with("S-1-5-21-") || out.starts_with("S-1-12-1-") {
            Some(out)
        } else {
            None
        }
    }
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
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::null;
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, WaitForSingleObject};
        use windows_sys::Win32::UI::Shell::{
            ShellExecuteExW, SEE_MASK_NOASYNC, SEE_MASK_NOCLOSEPROCESS, SHELLEXECUTEINFOW,
        };
        use windows_sys::Win32::UI::WindowsAndMessaging::SW_HIDE;

        fn wide_null(s: &OsStr) -> Vec<u16> {
            s.encode_wide().chain(std::iter::once(0)).collect()
        }

        let mut args = vec![action.to_string()];
        if let Some(c) = core_src {
            args.push("--core-src".to_string());
            args.push(c.to_string_lossy().to_string());
        }
        if action == "install" {
            if let Some(sid) = current_windows_user_sid() {
                args.push("--allowed-sid".to_string());
                args.push(sid);
            }
        }
        let params_str = args
            .iter()
            .map(|a| quote_windows_arg(a))
            .collect::<Vec<_>>()
            .join(" ");

        let verb_w = wide_null(OsStr::new("runas"));
        let file_w = wide_null(service_bin.as_os_str());
        let params_w = wide_null(OsStr::new(&params_str));

        let mut sei: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        sei.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        sei.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        sei.lpVerb = verb_w.as_ptr();
        sei.lpFile = file_w.as_ptr();
        sei.lpParameters = params_w.as_ptr();
        sei.lpDirectory = null();
        sei.nShow = SW_HIDE;

        let ok = unsafe { ShellExecuteExW(&mut sei) };
        if ok == 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("UAC elevation was canceled or failed: {}", err));
        }
        if sei.hProcess == 0 {
            return Err("UAC elevation did not return a child process handle".into());
        }
        let wait_rc = unsafe { WaitForSingleObject(sei.hProcess, 180_000) };
        if wait_rc == WAIT_TIMEOUT {
            unsafe {
                CloseHandle(sei.hProcess);
            }
            return Err(format!(
                "elevated networkhelper-service {} timed out after 180s",
                action
            ));
        }
        let mut exit_code: u32 = 1;
        let got_code = unsafe { GetExitCodeProcess(sei.hProcess, &mut exit_code) };
        unsafe {
            CloseHandle(sei.hProcess);
        }
        if got_code == 0 || exit_code != 0 {
            return Err(format!(
                "elevated networkhelper-service {} failed with exit code {}",
                action, exit_code
            ));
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
        if action == "install" {
            let uid = unsafe { libc::geteuid() };
            cmd.arg("--allowed-uid").arg(uid.to_string());
        }
        let out = cmd
            .output()
            .map_err(|e| format!("pkexec elevation failed: {}", e))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "pkexec authentication failed or canceled".into()
            } else {
                format!("pkexec failed: {}", stderr)
            });
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        let mut shell_cmd = format!(
            "{} {}",
            escape_posix_single_quoted(&service_bin.to_string_lossy())?,
            action
        );
        if let Some(c) = core_src {
            shell_cmd.push_str(&format!(
                " --core-src {}",
                escape_posix_single_quoted(&c.to_string_lossy())?
            ));
        }
        if action == "install" {
            let uid = unsafe { libc::geteuid() };
            shell_cmd.push_str(&format!(" --allowed-uid {}", uid));
        }
        let script = format!(
            "do shell script \"{}\" with administrator privileges",
            escape_applescript_string(&shell_cmd)?
        );
        let out = Command::new("/usr/bin/osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| format!("osascript elevation failed: {}", e))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if stderr.is_empty() {
                "macOS administrator authorization canceled or failed".into()
            } else {
                format!("macOS elevation failed: {}", stderr)
            });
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
    fn escapes_applescript_shell_and_windows_args_safely() {
        let tricky = r#"/Users/O'Reilly/App "Test"\bin/svc"#;
        let sh = escape_posix_single_quoted(tricky).unwrap();
        assert!(sh.contains(r"'\''"));
        let as_str = escape_applescript_string(&sh).unwrap();
        assert!(as_str.contains(r#"\""#));
        assert!(as_str.contains(r"\\"));
        assert!(escape_applescript_string("bad\nline").is_err());

        assert_eq!(quote_windows_arg("install"), "install");
        assert_eq!(
            quote_windows_arg(r#"C:\Program Files\My "App"\"#),
            r#""C:\Program Files\My \"App\"\\""#
        );
    }

    #[test]
    fn parses_http1_and_rejects_truncated_chunked_ipc_responses() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        let parsed = parse_http1_response(raw).unwrap();
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.body, "{\"ok\":true}");

        let chunked =
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        let parsed2 = parse_http1_response(chunked).unwrap();
        assert_eq!(parsed2.body, "{\"a\":1}");

        // Missing terminating 0 chunk must fail cleanly
        let truncated = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n";
        assert!(parse_http1_response(truncated).is_err());
    }
}
