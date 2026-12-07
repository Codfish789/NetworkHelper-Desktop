use crate::core_client::{CoreClient, EndpointConfig};
use networkhelper_service_protocol::{default_service_data_dir, default_service_ipc_endpoint};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Mutex;
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureEngineReadyResult {
    pub ready: bool,
    pub mode: String,         // "service" | "sidecar" | "external" | "unavailable"
    pub action_taken: String, // "already_connected" | "connected_service" | "started_core_via_service" | "started_user_sidecar" | "service_access_denied" | "failed"
    pub service_reachable: bool,
    pub service_upgrade_needed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ServiceIpcError {
    AccessDenied(String),
    Other(String),
}

impl ServiceIpcError {
    fn into_string(self) -> String {
        match self {
            Self::AccessDenied(msg) | Self::Other(msg) => msg,
        }
    }
}

fn is_ipc_permission_denied_io_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        const ERROR_ACCESS_DENIED: i32 = 5;
        if err.raw_os_error() == Some(ERROR_ACCESS_DENIED) {
            return true;
        }
    }
    #[cfg(unix)]
    {
        if matches!(err.raw_os_error(), Some(libc::EACCES) | Some(libc::EPERM)) {
            return true;
        }
    }
    false
}

fn format_service_access_denied_detail(raw_err: &str) -> String {
    format!(
        "NetworkHelperService is installed on this machine, but denied IPC access to the current user account. Re-run the installer as this user or launch NetworkHelper Desktop as Administrator to authorize access. ({})",
        raw_err
    )
}

#[derive(Debug, Clone)]
struct CachedDigest {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    sha256: String,
}

#[cfg(target_os = "windows")]
struct WinJobGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(target_os = "windows")]
unsafe impl Send for WinJobGuard {}

#[cfg(target_os = "windows")]
impl Drop for WinJobGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn create_kill_on_close_job_object() -> Option<WinJobGuard> {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job == 0 {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            CloseHandle(job);
            return None;
        }
        Some(WinJobGuard(job))
    }
}

#[cfg(target_os = "windows")]
fn assign_handle_to_kill_on_close_job(raw_handle: *mut std::ffi::c_void) -> Option<WinJobGuard> {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

    let proc_handle = raw_handle as HANDLE;
    if proc_handle == 0 {
        return None;
    }
    let job = create_kill_on_close_job_object()?;
    let assigned = unsafe { AssignProcessToJobObject(job.0, proc_handle) };
    if assigned == 0 {
        return None;
    }
    Some(job)
}

struct ManagedSidecar {
    child: Child,
    #[cfg(target_os = "windows")]
    _job: Option<WinJobGuard>,
}

/// Manages OS-authenticated local IPC communication with `networkhelper-service`
/// (Named Pipe on Windows, Unix Domain Socket on Linux/macOS) as well as fallback User Sidecar launching.
#[derive(Clone)]
pub struct ServiceBridge {
    sidecar_child: Arc<Mutex<Option<ManagedSidecar>>>,
    engine_ready_mu: Arc<Mutex<()>>,
    core_digest_cache: Arc<std::sync::Mutex<Option<CachedDigest>>>,
}

impl ServiceBridge {
    pub fn new() -> Self {
        Self {
            sidecar_child: Arc::new(Mutex::new(None)),
            engine_ready_mu: Arc::new(Mutex::new(())),
            core_digest_cache: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    pub fn service_ipc_endpoint() -> String {
        default_service_ipc_endpoint()
    }

    pub fn bundled_version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    /// Returns true on Linux when running inside an AppImage user FUSE mount (`APPIMAGE` set),
    /// where `pkexec` / root cannot traverse the mounted binary path (`EACCES`).
    #[allow(dead_code)]
    pub fn is_running_in_appimage() -> bool {
        #[cfg(target_os = "linux")]
        {
            is_appimage_env_value(std::env::var_os("APPIMAGE").as_deref())
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    async fn compute_cached_core_sha256(&self, path: &Path) -> Option<String> {
        let meta = std::fs::symlink_metadata(path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return None;
        }
        let len = meta.len();
        let modified = meta.modified().ok();
        if let Ok(guard) = self.core_digest_cache.lock() {
            if let Some(ref cached) = *guard {
                if cached.path == path && cached.len == len && cached.modified == modified {
                    return Some(cached.sha256.clone());
                }
            }
        }
        let path_owned = path.to_path_buf();
        let digest = tokio::task::spawn_blocking(move || compute_file_sha256_hex(&path_owned))
            .await
            .ok()??;
        if let Ok(mut guard) = self.core_digest_cache.lock() {
            *guard = Some(CachedDigest {
                path: path.to_path_buf(),
                len,
                modified,
                sha256: digest.clone(),
            });
        }
        Some(digest)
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
                #[cfg(target_os = "macos")]
                {
                    // macOS .app bundle fallback: Contents/Resources/binaries/<exe>
                    search.push(
                        dir.join("..")
                            .join("Resources")
                            .join("binaries")
                            .join(&exe_name),
                    );
                }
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

    async fn service_request_detailed(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        timeout_secs: u64,
    ) -> Result<Value, ServiceIpcError> {
        let payload = match body {
            Some(v) => serde_json::to_vec(&v).map_err(|e| ServiceIpcError::Other(e.to_string()))?,
            None => Vec::new(),
        };
        let ep_addr = Self::service_ipc_endpoint();
        let raw_resp = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            ipc_http_exchange_detailed(&ep_addr, method, path, &[], &payload),
        )
        .await
        .map_err(|_| ServiceIpcError::Other("Service IPC request timed out".to_string()))??;

        if raw_resp.status == 401 || raw_resp.status == 403 {
            return Err(ServiceIpcError::AccessDenied(format!(
                "Service HTTP {}: {}",
                raw_resp.status, raw_resp.body
            )));
        }
        if !(200..300).contains(&raw_resp.status) {
            return Err(ServiceIpcError::Other(format!(
                "Service HTTP {}: {}",
                raw_resp.status, raw_resp.body
            )));
        }
        serde_json::from_str(&raw_resp.body).map_err(|e| ServiceIpcError::Other(e.to_string()))
    }

    async fn service_request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        timeout_secs: u64,
    ) -> Result<Value, String> {
        self.service_request_detailed(method, path, body, timeout_secs)
            .await
            .map_err(ServiceIpcError::into_string)
    }

    /// Seamlessly ensures a working NetworkHelper-Core engine is connected and healthy:
    /// 1. If a manual endpoint override is active and healthy, keep using it.
    /// 2. Otherwise, prefer the built-in SYSTEM service over OS-authenticated local IPC FIRST
    ///    (connecting or starting Core via the service) so an unprivileged `%APPDATA%` Core never
    ///    shadows the privileged SYSTEM service after installation.
    /// 3. If the SYSTEM service is unavailable, reuse any already reachable user/external Core.
    /// 4. Cleanly fall back to launching the bundled sidecar (confined to `--mode service` against
    ///    non-reparse `ProgramData` if Desktop is ever launched elevated on Windows).
    pub async fn ensure_engine_ready(&self, core_client: &CoreClient) -> EnsureEngineReadyResult {
        let _guard = self.engine_ready_mu.lock().await;
        let bundled_version = Self::bundled_version();
        let core_bin = Self::locate_binary("networkhelper-core");
        let bundled_core_sha256 = match core_bin.as_deref() {
            Some(p) => self.compute_cached_core_sha256(p).await,
            None => None,
        };

        let manual_override = core_client.is_manual_override().await;
        if manual_override {
            let ep = core_client.get_endpoint().await;
            if is_core_healthy(core_client, Duration::from_millis(1500)).await {
                return EnsureEngineReadyResult {
                    ready: true,
                    mode: ep.mode,
                    action_taken: "already_connected".to_string(),
                    service_reachable: false,
                    service_upgrade_needed: false,
                    detail: "Connected to configured NetworkHelper-Core endpoint".to_string(),
                };
            }
        }

        // 1. Prefer built-in SYSTEM service over OS-authenticated local IPC FIRST (when not manually overridden).
        let mut service_reachable = false;
        let mut service_upgrade_needed = false;
        if !manual_override {
            match self
                .service_request_detailed("GET", "/service/v1/status", None, 2)
                .await
            {
                Ok(svc_info) => {
                    service_reachable = true;
                    service_upgrade_needed = detect_service_upgrade_needed(
                        Some(&svc_info),
                        &bundled_version,
                        bundled_core_sha256.as_deref(),
                    );
                    let core_running = svc_info
                        .get("coreRunning")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    if core_running {
                        self.poll_and_bind_service_core_endpoint(core_client).await;
                        if is_core_healthy(core_client, Duration::from_millis(1500)).await {
                            return EnsureEngineReadyResult {
                                ready: true,
                                mode: "service".to_string(),
                                action_taken: "connected_service".to_string(),
                                service_reachable: true,
                                service_upgrade_needed,
                                detail: "Connected to built-in SYSTEM service".to_string(),
                            };
                        }
                    }

                    match self.start_core_via_service(core_client).await {
                        Ok(_) => {
                            for _ in 0..8 {
                                if is_core_healthy(core_client, Duration::from_millis(1000)).await {
                                    return EnsureEngineReadyResult {
                                        ready: true,
                                        mode: "service".to_string(),
                                        action_taken: "started_core_via_service".to_string(),
                                        service_reachable: true,
                                        service_upgrade_needed,
                                        detail:
                                            "Started NetworkHelper-Core via built-in SYSTEM service"
                                                .to_string(),
                                    };
                                }
                                tokio::time::sleep(Duration::from_millis(250)).await;
                            }
                            warn!(
                                "Built-in SYSTEM service accepted start request, but authenticated /api/v1/info did not respond in time; falling back to existing endpoint or sidecar"
                            );
                        }
                        Err(err) => {
                            warn!(
                                error = %err,
                                "Built-in SYSTEM service could not start Core; falling back to existing endpoint or sidecar"
                            );
                        }
                    }
                }
                Err(ServiceIpcError::AccessDenied(reason)) => {
                    warn!(
                        error = %reason,
                        "NetworkHelperService exists but denied IPC access to the current user; stopping bootstrap instead of falling into HTTP 401 loop"
                    );
                    return EnsureEngineReadyResult {
                        ready: false,
                        mode: "service".to_string(),
                        action_taken: "service_access_denied".to_string(),
                        service_reachable: false,
                        service_upgrade_needed: false,
                        detail: format_service_access_denied_detail(&reason),
                    };
                }
                Err(ServiceIpcError::Other(_)) => {}
            }
        }

        // 2. Fallback: check if a discovered user/external Core is already reachable.
        let ep = core_client.refresh_discovered_endpoint().await;
        if is_core_healthy(core_client, Duration::from_millis(1500)).await {
            return EnsureEngineReadyResult {
                ready: true,
                mode: ep.mode,
                action_taken: "already_connected".to_string(),
                service_reachable,
                service_upgrade_needed,
                detail: "Connected to active NetworkHelper-Core engine".to_string(),
            };
        }

        // 3. Clean fallback to bundled sidecar (dev mode, AppImage, portable, macOS .app).
        match self.start_user_sidecar(core_client, None).await {
            Ok(msg) => EnsureEngineReadyResult {
                ready: true,
                mode: "sidecar".to_string(),
                action_taken: "started_user_sidecar".to_string(),
                service_reachable,
                service_upgrade_needed,
                detail: msg,
            },
            Err(err) => EnsureEngineReadyResult {
                ready: false,
                mode: "unavailable".to_string(),
                action_taken: "failed".to_string(),
                service_reachable,
                service_upgrade_needed,
                detail: err,
            },
        }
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
        let already_running = {
            let mut guard = self.sidecar_child.lock().await;
            if let Some(ref mut managed) = *guard {
                if matches!(managed.child.try_wait(), Ok(None)) {
                    true
                } else {
                    *guard = None;
                    false
                }
            } else {
                false
            }
        };
        if already_running {
            core_client.refresh_discovered_endpoint().await;
            if is_core_healthy(core_client, Duration::from_millis(800)).await {
                return Ok("User sidecar already running".into());
            }
            warn!("Existing user sidecar is unresponsive to /api/v1/info; restarting it");
            let _ = self.stop_user_sidecar().await;
        }

        #[cfg(target_os = "windows")]
        let elevated = is_process_elevated();
        #[cfg(not(target_os = "windows"))]
        let elevated = false;

        let sidecar_args = if elevated {
            let service_data_dir = default_service_data_dir();
            #[cfg(target_os = "windows")]
            verify_safe_elevated_data_dir(&service_data_dir)?;
            warn!(
                data_dir = %service_data_dir.display(),
                "Desktop process is elevated on Windows; confining fallback sidecar to --mode service against ProgramData instead of user %APPDATA%"
            );
            build_sidecar_args(true, Some(&service_data_dir))?
        } else {
            #[cfg(target_os = "windows")]
            {
                let fallback_override = detect_locked_appdata_fallback_dir();
                if let Some(ref fb) = fallback_override {
                    verify_safe_non_reparse_dir(fb)?;
                    warn!(
                        data_dir = %fb.display(),
                        "Detected unreadable Admin-locked files in %APPDATA%\\networkhelper-core; launching non-elevated user sidecar against isolated user data directory"
                    );
                    build_user_sidecar_args(Some(fb))?
                } else {
                    build_sidecar_args(false, None)?
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                build_sidecar_args(false, None)?
            }
        };

        let mut guard = self.sidecar_child.lock().await;
        let mut cmd = Command::new(&bin);
        cmd.args(&sidecar_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            let parent_pid = unsafe { libc::getpid() };
            unsafe {
                cmd.pre_exec(move || {
                    libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                    if libc::getppid() != parent_pid {
                        libc::_exit(1);
                    }
                    Ok(())
                });
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn user sidecar {}: {}", bin.display(), e))?;
        #[cfg(target_os = "windows")]
        let job_guard = {
            use std::os::windows::io::AsRawHandle;
            let guard = assign_handle_to_kill_on_close_job(child.as_raw_handle());
            if guard.is_none() {
                warn!("Failed to bind fallback sidecar to Windows KILL_ON_JOB_CLOSE Job Object");
            }
            guard
        };
        let pid = child.id();
        let stderr_buf: Arc<std::sync::Mutex<String>> =
            Arc::new(std::sync::Mutex::new(String::new()));
        if let Some(mut stderr_pipe) = child.stderr.take() {
            let buf_clone = stderr_buf.clone();
            std::thread::spawn(move || {
                const MAX_STDERR_CAPTURE_BYTES: usize = 4096;
                let mut chunk = [0u8; 1024];
                loop {
                    match stderr_pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if let Ok(mut b) = buf_clone.lock() {
                                if b.len() < MAX_STDERR_CAPTURE_BYTES {
                                    let remain = MAX_STDERR_CAPTURE_BYTES - b.len();
                                    let slice = &chunk[..n.min(remain)];
                                    b.push_str(&String::from_utf8_lossy(slice));
                                }
                            }
                        }
                    }
                }
            });
        }
        *guard = Some(ManagedSidecar {
            child,
            #[cfg(target_os = "windows")]
            _job: job_guard,
        });
        drop(guard);

        let mut became_healthy = false;
        for _ in 0..16 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            {
                let mut g = self.sidecar_child.lock().await;
                if let Some(ref mut managed) = *g {
                    if let Ok(Some(exit_status)) = managed.child.try_wait() {
                        *g = None;
                        // Give the background stderr reader thread a brief moment to flush final lines.
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        let captured = stderr_buf.lock().map(|s| s.clone()).unwrap_or_default();
                        return Err(format_sidecar_exit_detail(
                            pid,
                            &exit_status.to_string(),
                            &captured,
                        ));
                    }
                }
            }
            core_client.refresh_discovered_endpoint().await;
            if is_core_healthy(core_client, Duration::from_millis(800)).await {
                became_healthy = true;
                break;
            }
        }
        if !became_healthy {
            let _ = self.stop_user_sidecar().await;
            let captured = stderr_buf.lock().map(|s| s.clone()).unwrap_or_default();
            let detail = summarize_stderr_tail(&captured);
            if detail.is_empty() {
                return Err(format!(
                    "User sidecar (PID {}) did not pass /api/v1/info within startup timeout",
                    pid
                ));
            }
            return Err(format!(
                "User sidecar (PID {}) did not pass /api/v1/info within startup timeout: {}",
                pid, detail
            ));
        }
        info!(pid, "Started NetworkHelper-Core in user sidecar mode");
        Ok(format!("Started user sidecar (PID {})", pid))
    }

    pub async fn stop_user_sidecar(&self) -> Result<String, String> {
        let child_opt = {
            let mut guard = self.sidecar_child.lock().await;
            guard.take()
        };
        if let Some(mut managed) = child_opt {
            let _ = tokio::task::spawn_blocking(move || {
                if matches!(managed.child.try_wait(), Ok(None)) {
                    let _ = managed.child.kill();
                    let _ = managed.child.wait();
                }
                drop(managed);
            })
            .await;
            return Ok("Stopped user sidecar".into());
        }
        Ok("User sidecar is not running".into())
    }

    pub async fn stop_user_sidecar_graceful(
        &self,
        core_client: &CoreClient,
    ) -> Result<String, String> {
        let sidecar_pid = {
            let mut guard = self.sidecar_child.lock().await;
            match guard.as_mut() {
                Some(managed) => {
                    if matches!(managed.child.try_wait(), Ok(None)) {
                        Some(managed.child.id())
                    } else {
                        *guard = None;
                        None
                    }
                }
                None => None,
            }
        };
        let Some(expected_pid) = sidecar_pid else {
            return Ok("User sidecar is not running".into());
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
                // Wait up to 2s for clean exit before falling back to forced kill.
                for _ in 0..10 {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    let mut guard = self.sidecar_child.lock().await;
                    if let Some(ref mut managed) = *guard {
                        if matches!(managed.child.try_wait(), Ok(Some(_))) {
                            *guard = None;
                            return Ok("Stopped user sidecar gracefully".into());
                        }
                    } else {
                        return Ok("Stopped user sidecar gracefully".into());
                    }
                }
            }
        }
        self.stop_user_sidecar().await
    }
}

async fn is_core_healthy(core_client: &CoreClient, timeout: Duration) -> bool {
    // Probe authenticated `GET /api/v1/info` (requiring HTTP 2xx) rather than unauthenticated
    // `/api/v1/healthz` so unauthorized endpoints (HTTP 401) never report `ready: true`.
    matches!(
        tokio::time::timeout(
            timeout,
            core_client.request(reqwest::Method::GET, "/api/v1/info", None),
        )
        .await,
        Ok(Ok(_))
    )
}

fn compute_file_sha256_hex(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(hex::encode(hasher.finalize()))
}

#[allow(dead_code)]
pub fn is_appimage_env_value(val: Option<&std::ffi::OsStr>) -> bool {
    val.map(|v| !v.is_empty()).unwrap_or(false)
}

/// Detects whether a running SYSTEM service has version or pinned-Core SHA-256 drift relative
/// to the Desktop bundle's embedded `networkhelper-service` version and `networkhelper-core` digest.
pub fn detect_service_upgrade_needed(
    service_info: Option<&Value>,
    bundled_version: &str,
    bundled_core_sha256: Option<&str>,
) -> bool {
    let Some(info) = service_info else {
        return false;
    };
    let installed_version = info.get("version").and_then(|v| v.as_str()).unwrap_or("");
    if !bundled_version.is_empty() && installed_version != bundled_version {
        return true;
    }
    if let Some(bundled_sha) = bundled_core_sha256.filter(|s| !s.trim().is_empty()) {
        match info.get("coreSha256").and_then(|v| v.as_str()) {
            Some(installed_sha) if !installed_sha.trim().is_empty() => {
                if !installed_sha
                    .trim()
                    .eq_ignore_ascii_case(bundled_sha.trim())
                {
                    return true;
                }
            }
            _ => return true,
        }
    }
    false
}

const MAX_IPC_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// Extracts a concise, single-line summary from captured sidecar stderr output.
pub fn summarize_stderr_tail(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    let start = lines.len().saturating_sub(2);
    let joined = lines[start..].join(" | ");
    if joined.len() > 360 {
        let mut end = 360;
        while end > 0 && !joined.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &joined[..end])
    } else {
        joined
    }
}

/// Formats an early sidecar exit diagnostic, preserving stderr cause and appending an
/// actionable recovery hint when legacy Windows `%APPDATA%\networkhelper-core` files are
/// locked to Administrators-only ACLs from an earlier elevated run.
pub fn format_sidecar_exit_detail(pid: u32, status: &str, stderr: &str) -> String {
    let summary = summarize_stderr_tail(stderr);
    if summary.is_empty() {
        return format!(
            "User sidecar (PID {}) exited immediately with {}",
            pid, status
        );
    }
    let lower = summary.to_ascii_lowercase();
    let is_appdata_acl_lock = (lower.contains("access is denied")
        || lower.contains("permission denied"))
        && lower.contains("networkhelper-core");
    if is_appdata_acl_lock {
        format!(
            "User sidecar (PID {}) exited immediately with {}: {} (Hint: existing files in %APPDATA%\\networkhelper-core are locked by an earlier Administrator run. Install via setup to use the SYSTEM service, or reset permissions on that folder.)",
            pid, status, summary
        )
    } else {
        format!(
            "User sidecar (PID {}) exited immediately with {}: {}",
            pid, status, summary
        )
    }
}

/// Builds CLI arguments for launching non-elevated `networkhelper-core --mode user`,
/// optionally targeting an explicit verified per-user fallback data directory when legacy
/// `%APPDATA%\networkhelper-core` files are locked to Administrators-only ACLs.
#[allow(dead_code)]
pub fn build_user_sidecar_args(user_data_dir: Option<&Path>) -> Result<Vec<String>, String> {
    let Some(dir) = user_data_dir else {
        return Ok(vec!["serve".into(), "--mode".into(), "user".into()]);
    };
    let dir_str = dir.to_string_lossy();
    let trimmed = dir_str.trim();
    let is_win_abs = dir.is_absolute()
        || (trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && matches!(trimmed.as_bytes()[2], b'\\' | b'/'));
    let has_parent_dir = dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
        || trimmed.split(['\\', '/']).any(|seg| seg == "..");
    if trimmed.is_empty() || !is_win_abs || has_parent_dir {
        return Err(format!(
            "refusing unsafe user sidecar data directory '{}'",
            dir.display()
        ));
    }
    Ok(vec![
        "serve".into(),
        "--mode".into(),
        "user".into(),
        "--data-dir".into(),
        trimmed.to_string(),
    ])
}

/// Returns true if any critical Core data file inside `dir` exists but cannot be opened
/// due to `PermissionDenied` (e.g. legacy files written by an earlier elevated run).
#[allow(dead_code)]
pub fn has_unreadable_core_files(dir: &Path) -> bool {
    for name in ["config.yaml", "rules.yaml", "state.json"] {
        let candidate = dir.join(name);
        if let Err(err) = std::fs::File::open(&candidate) {
            if err.kind() == std::io::ErrorKind::PermissionDenied {
                return true;
            }
        }
    }
    false
}

#[cfg(target_os = "windows")]
fn detect_locked_appdata_fallback_dir() -> Option<PathBuf> {
    if std::env::var("NETWORKHELPER_DATA_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
    {
        return None;
    }
    let appdata = std::env::var("APPDATA").ok()?;
    let trimmed = appdata.trim();
    if trimmed.is_empty() {
        return None;
    }
    let default_user_dir = PathBuf::from(trimmed).join("networkhelper-core");
    if has_unreadable_core_files(&default_user_dir) {
        Some(crate::logging::fallback_user_core_data_dir())
    } else {
        None
    }
}

/// Builds CLI arguments for spawning the fallback `networkhelper-core` sidecar.
/// On elevated Windows runs, NEVER spawns `--mode user` against Medium-IL-writable `%APPDATA%`;
/// instead confines Core to `--mode service --data-dir <ProgramData\NetworkHelper\core>`, failing closed
/// if no valid absolute non-traversal service data directory is provided.
pub fn build_sidecar_args(
    elevated_windows: bool,
    service_data_dir: Option<&Path>,
) -> Result<Vec<String>, String> {
    if !elevated_windows {
        return Ok(vec!["serve".into(), "--mode".into(), "user".into()]);
    }
    let dir = service_data_dir.ok_or_else(|| {
        "refusing elevated Windows sidecar without an explicit service data directory".to_string()
    })?;
    let dir_str = dir.to_string_lossy();
    let trimmed = dir_str.trim();
    let is_win_abs = dir.is_absolute()
        || (trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && matches!(trimmed.as_bytes()[2], b'\\' | b'/'));
    let has_parent_dir = dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
        || trimmed.split(['\\', '/']).any(|seg| seg == "..");
    if trimmed.is_empty() || !is_win_abs || has_parent_dir {
        return Err(format!(
            "refusing unsafe elevated sidecar data directory '{}'",
            dir.display()
        ));
    }
    Ok(vec![
        "serve".into(),
        "--mode".into(),
        "service".into(),
        "--data-dir".into(),
        trimmed.to_string(),
    ])
}

/// Returns true when the current Windows process token is elevated (Administrator / High IL).
#[cfg(target_os = "windows")]
pub fn is_process_elevated() -> bool {
    networkhelper_service_protocol::win_hardening::is_process_elevated()
}

/// Prepares a dedicated per-user WebView2 user-data directory
/// (`C:\ProgramData\NetworkHelper-WebView\<user_sid>`) with non-reparse/non-hardlink
/// verification and AppContainer-compatible ACLs when Desktop is explicitly run elevated on Windows.
#[cfg(target_os = "windows")]
pub fn ensure_elevated_webview_dir(dir: &Path) -> Result<PathBuf, String> {
    networkhelper_service_protocol::win_hardening::ensure_elevated_webview_dir(dir)?;
    Ok(dir.to_path_buf())
}

/// When Desktop is explicitly launched elevated on Windows, creates and hardens a per-user
/// profile under `C:\ProgramData\NetworkHelper-WebView\<user_sid>` BEFORE creating the WebView2
/// window and exports `WEBVIEW2_USER_DATA_FOLDER` so elevated WebView2 NEVER loads Medium-IL
/// `%LOCALAPPDATA%` and distinct Admin accounts never collide on a shared profile directory.
#[cfg(target_os = "windows")]
pub fn prepare_elevated_webview_profile() -> Result<Option<PathBuf>, String> {
    if !is_process_elevated() {
        return Ok(None);
    }
    let dir = networkhelper_service_protocol::default_elevated_webview_profile_dir()?;
    let hardened = ensure_elevated_webview_dir(&dir)?;
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &hardened);
    info!(
        webview_data_dir = %hardened.display(),
        "Isolated elevated Windows WebView2 profile to per-user admin-private ProgramData directory"
    );
    Ok(Some(hardened))
}

/// Enforces full admin-private ProgramData hardening on `data_dir` before launching an elevated
/// fallback sidecar: local disk prefix check, non-reparse on every ancestor and target,
/// owner SID (`SY`/`BA`), protected `SY`/`BA` DACL (`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`),
/// and rejection of NTFS hardlinks (`nNumberOfLinks > 1`) across the owned directory tree.
#[cfg(target_os = "windows")]
fn verify_safe_elevated_data_dir(data_dir: &Path) -> Result<(), String> {
    networkhelper_service_protocol::win_hardening::ensure_admin_private_dir(data_dir, true)
}

/// Non-elevated user-fallback check rejecting non-local prefixes, traversal, reparse points, and files.
#[cfg(target_os = "windows")]
fn verify_safe_non_reparse_dir(data_dir: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        INVALID_FILE_ATTRIBUTES,
    };

    networkhelper_service_protocol::win_hardening::validate_local_disk_path(data_dir)?;

    for (idx, anc) in data_dir.ancestors().enumerate() {
        if anc.parent().is_none() {
            break;
        }
        let wide: Vec<u16> = anc
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            let err = unsafe { GetLastError() };
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                continue;
            }
            return Err(format!(
                "GetFileAttributesW({}) failed with Win32 error {} (fail-closed)",
                anc.display(),
                err
            ));
        }
        if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!(
                "refusing reparse point / junction in sidecar data-dir chain: {}",
                anc.display()
            ));
        }
        if idx == 0 && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(format!(
                "refusing non-directory at sidecar data-dir path: {}",
                anc.display()
            ));
        }
    }
    Ok(())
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

#[cfg(target_os = "windows")]
pub(crate) type LocalIpcStream = tokio::net::windows::named_pipe::NamedPipeClient;
#[cfg(unix)]
pub(crate) type LocalIpcStream = tokio::net::UnixStream;

#[cfg(any(target_os = "windows", unix))]
async fn connect_local_ipc_detailed(endpoint: &str) -> Result<LocalIpcStream, ServiceIpcError> {
    #[cfg(target_os = "windows")]
    {
        use tokio::net::windows::named_pipe::ClientOptions;
        const ERROR_PIPE_BUSY: i32 = 231;
        const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
        const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let mut opts = ClientOptions::new();
            opts.security_qos_flags(SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION);
            match opts.open(endpoint) {
                Ok(s) => return Ok(s),
                Err(e)
                    if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(e) => {
                    let msg = format!("IPC pipe unavailable ({}): {}", endpoint, e);
                    if is_ipc_permission_denied_io_error(&e) {
                        return Err(ServiceIpcError::AccessDenied(msg));
                    }
                    return Err(ServiceIpcError::Other(msg));
                }
            }
        }
    }
    #[cfg(unix)]
    {
        let _ = Instant::now();
        tokio::net::UnixStream::connect(endpoint)
            .await
            .map_err(|e| {
                let msg = format!("IPC socket unavailable ({}): {}", endpoint, e);
                if is_ipc_permission_denied_io_error(&e) {
                    ServiceIpcError::AccessDenied(msg)
                } else {
                    ServiceIpcError::Other(msg)
                }
            })
    }
}

#[cfg(any(target_os = "windows", unix))]
pub(crate) async fn connect_local_ipc(endpoint: &str) -> Result<LocalIpcStream, String> {
    connect_local_ipc_detailed(endpoint)
        .await
        .map_err(ServiceIpcError::into_string)
}

async fn ipc_http_exchange_detailed(
    endpoint: &str,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<RawIpcResponse, ServiceIpcError> {
    #[cfg(any(target_os = "windows", unix))]
    {
        let stream = connect_local_ipc_detailed(endpoint).await?;
        http1_over_stream(stream, method, path, extra_headers, body)
            .await
            .map_err(ServiceIpcError::Other)
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let _ = (endpoint, method, path, extra_headers, body);
        Err(ServiceIpcError::Other("IPC unsupported on this OS".into()))
    }
}

pub(crate) async fn ipc_http_exchange_with_headers(
    endpoint: &str,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    ipc_http_exchange_detailed(endpoint, method, path, extra_headers, body)
        .await
        .map_err(ServiceIpcError::into_string)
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
        if raw.len() + n > MAX_IPC_RESPONSE_BYTES {
            return Err("IPC response exceeded 16 MiB limit".into());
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

#[cfg(test)]
mod tests {
    use super::*;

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

    #[test]
    fn detects_service_version_and_core_sha256_drift() {
        let same_sha = "a".repeat(64);
        let other_sha = "b".repeat(64);
        let info = serde_json::json!({
            "version": "1.2.0",
            "coreSha256": same_sha,
        });
        assert!(!detect_service_upgrade_needed(
            Some(&info),
            "1.2.0",
            Some(&same_sha)
        ));
        // Version drift triggers upgrade
        assert!(detect_service_upgrade_needed(
            Some(&info),
            "1.3.0",
            Some(&same_sha)
        ));
        // Core binary SHA-256 drift triggers upgrade
        assert!(detect_service_upgrade_needed(
            Some(&info),
            "1.2.0",
            Some(&other_sha)
        ));
        // Missing installed SHA when bundled SHA is known triggers upgrade
        let missing_sha_info = serde_json::json!({ "version": "1.2.0" });
        assert!(detect_service_upgrade_needed(
            Some(&missing_sha_info),
            "1.2.0",
            Some(&same_sha)
        ));
        // Unreachable service never reports upgrade needed
        assert!(!detect_service_upgrade_needed(
            None,
            "1.2.0",
            Some(&same_sha)
        ));
    }

    #[test]
    fn detects_appimage_env_cleanly() {
        assert!(!is_appimage_env_value(None));
        assert!(!is_appimage_env_value(Some(std::ffi::OsStr::new(""))));
        assert!(is_appimage_env_value(Some(std::ffi::OsStr::new(
            "/tmp/NetworkHelper.AppImage"
        ))));
    }

    #[test]
    fn build_sidecar_args_confines_elevated_windows_to_service_mode() {
        assert_eq!(
            build_sidecar_args(false, None).unwrap(),
            vec!["serve", "--mode", "user"]
        );

        let elevated_args =
            build_sidecar_args(true, Some(Path::new(r"C:\ProgramData\NetworkHelper\core")))
                .unwrap();
        assert_eq!(
            elevated_args,
            vec![
                "serve",
                "--mode",
                "service",
                "--data-dir",
                r"C:\ProgramData\NetworkHelper\core"
            ]
        );
        // Never allow elevated sidecar without a valid absolute non-traversal service data dir.
        assert!(build_sidecar_args(true, None).is_err());
        assert!(build_sidecar_args(true, Some(Path::new("relative/core"))).is_err());
        assert!(
            build_sidecar_args(true, Some(Path::new(r"C:\ProgramData\..\Users\victim"))).is_err()
        );
    }

    #[test]
    fn format_sidecar_exit_detail_surfaces_stderr_and_acl_recovery_hint() {
        assert_eq!(
            format_sidecar_exit_detail(3948, "exit code: 1", ""),
            "User sidecar (PID 3948) exited immediately with exit code: 1"
        );
        let acl_msg = format_sidecar_exit_detail(
            3948,
            "exit code: 1",
            "invalid config.yaml: open C:\\Users\\Alice\\AppData\\Roaming\\networkhelper-core\\config.yaml: Access is denied.\n",
        );
        assert!(acl_msg.contains("Access is denied."));
        assert!(acl_msg.contains("%APPDATA%\\networkhelper-core"));

        let generic = format_sidecar_exit_detail(
            42,
            "exit code: 1",
            "line1\nline2\nlisten control HTTP 127.0.0.1:35566: bind: address already in use\n",
        );
        assert!(generic.contains("address already in use"));
        assert!(!generic.contains("Hint:"));
    }

    #[test]
    fn build_user_sidecar_args_supports_verified_fallback_dir_and_rejects_traversal() {
        assert_eq!(
            build_user_sidecar_args(None).unwrap(),
            vec!["serve", "--mode", "user"]
        );
        assert_eq!(
            build_user_sidecar_args(Some(Path::new(
                r"C:\Users\Alice\AppData\Local\NetworkHelper Desktop\core-data"
            )))
            .unwrap(),
            vec![
                "serve",
                "--mode",
                "user",
                "--data-dir",
                r"C:\Users\Alice\AppData\Local\NetworkHelper Desktop\core-data"
            ]
        );
        assert!(build_user_sidecar_args(Some(Path::new("relative/core-data"))).is_err());
        assert!(build_user_sidecar_args(Some(Path::new(r"C:\Users\..\evil"))).is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn elevated_webview_and_sidecar_dir_helpers_reject_unc_traversal_and_hardlinks() {
        assert!(ensure_elevated_webview_dir(Path::new(r"\\attacker\share\webview")).is_err());
        assert!(ensure_elevated_webview_dir(Path::new(r"C:\ProgramData\..\Evil")).is_err());
        assert!(verify_safe_elevated_data_dir(Path::new(r"\\attacker\share\core")).is_err());

        let root =
            std::env::temp_dir().join(format!("nh-desktop-elev-hardlink-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let core_dir = root.join("NetworkHelper").join("core");
        std::fs::create_dir_all(&core_dir).unwrap();
        let outside = root.join("outside.yaml");
        std::fs::write(&outside, "bad").unwrap();
        let linked = core_dir.join("config.yaml");
        if std::fs::hard_link(&outside, &linked).is_ok() {
            let err = verify_safe_elevated_data_dir(&core_dir).unwrap_err();
            assert!(err.contains("hardlinked"), "unexpected err: {}", err);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn kill_on_close_job_object_sets_extended_limit_flag() {
        use windows_sys::Win32::System::JobObjects::{
            JobObjectExtendedLimitInformation, QueryInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let job = create_kill_on_close_job_object().expect("create job object");
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        let mut ret_len = 0u32;
        let ok = unsafe {
            QueryInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &mut info as *mut _ as *mut _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                &mut ret_len,
            )
        };
        assert_ne!(ok, 0);
        assert_ne!(
            info.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            0
        );
    }

    #[test]
    fn distinguishes_ipc_permission_denied_from_not_found() {
        let denied_kind = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let not_found = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
        assert!(is_ipc_permission_denied_io_error(&denied_kind));
        assert!(!is_ipc_permission_denied_io_error(&not_found));

        #[cfg(target_os = "windows")]
        {
            assert!(is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(5)
            ));
            assert!(!is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(2)
            ));
        }
        #[cfg(unix)]
        {
            assert!(is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(libc::EACCES)
            ));
            assert!(!is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(libc::ENOENT)
            ));
        }

        let msg = format_service_access_denied_detail("os error 5");
        assert!(msg.contains("NetworkHelperService"));
        assert!(msg.contains("os error 5"));
    }

    #[tokio::test]
    async fn is_core_healthy_requires_authenticated_info_2xx_and_rejects_401() {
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
                    "expected authenticated /api/v1/info probe, got: {}",
                    req
                );
                let resp = if req
                    .to_ascii_lowercase()
                    .contains("authorization: bearer good-control-secret-0123456789ab")
                {
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 19\r\n\r\n{\"version\":\"1.4.3\"}"
                } else {
                    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 52\r\n\r\n{\"error\":{\"code\":\"UNAUTHORIZED\",\"message\":\"denied\"}}"
                };
                sock.write_all(resp.as_bytes()).await.unwrap();
                let _ = sock.shutdown().await;
            }
        });

        let client = CoreClient::new();
        client
            .set_endpoint(
                EndpointConfig {
                    http_url: format!("http://{}", addr),
                    ipc_path: None,
                    secret: None,
                    mode: "service".into(),
                },
                true,
            )
            .await
            .unwrap();
        assert!(
            !is_core_healthy(&client, Duration::from_secs(2)).await,
            "401 on /api/v1/info must NOT report healthy"
        );

        client
            .set_endpoint(
                EndpointConfig {
                    http_url: format!("http://{}", addr),
                    ipc_path: None,
                    secret: Some("good-control-secret-0123456789ab".into()),
                    mode: "service".into(),
                },
                true,
            )
            .await
            .unwrap();
        assert!(
            is_core_healthy(&client, Duration::from_secs(2)).await,
            "200 with valid Bearer secret on /api/v1/info must report healthy"
        );

        server.await.unwrap();
    }
}
