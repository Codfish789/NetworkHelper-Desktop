use crate::manifest::{
    load_manifest, manifest_path, open_verified_readonly, verify_pinned_binary, ManifestError,
    ServiceManifest,
};
use networkhelper_service_protocol::{
    default_install_bin_dir, default_service_ipc_endpoint, default_system_data_dir, CoreEndpoint,
    ServiceInfo, SERVICE_NAME, SERVICE_PROTOCOL_VERSION,
};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tracing::{error, info, warn};

const MAX_CRASH_BURST: u32 = 5;

#[derive(Debug, Error)]
pub enum SupervisorError {
    #[error("manifest verification error: {0}")]
    Manifest(#[from] ManifestError),
    #[error("failed to launch networkhelper-core: {0}")]
    LaunchFailed(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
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
fn assign_handle_to_kill_on_close_job(
    raw_handle: Option<*mut std::ffi::c_void>,
) -> Option<WinJobGuard> {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    let proc_handle = raw_handle? as HANDLE;
    if proc_handle == 0 {
        return None;
    }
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
        let assigned = AssignProcessToJobObject(job, proc_handle);
        if assigned == 0 {
            CloseHandle(job);
            return None;
        }
        Some(WinJobGuard(job))
    }
}

struct ManagedChild {
    child: Child,
    pid: Option<u32>,
    started_at: Instant,
    #[cfg(target_os = "windows")]
    _job: Option<WinJobGuard>,
}

#[derive(Clone)]
pub struct CoreSupervisor {
    action_mu: Arc<Mutex<()>>,
    inner: Arc<Mutex<SupervisorState>>,
    manifest_file: PathBuf,
    trusted_bin_dir: PathBuf,
}

struct SupervisorState {
    desired_running: bool,
    boot_starting: bool,
    manifest: Option<ServiceManifest>,
    data_dir: PathBuf,
    control_listen: String,
    control_ipc: Option<String>,
    running_child: Option<ManagedChild>,
    restart_count: u64,
    consecutive_crashes: u32,
    last_error: Option<String>,
}

impl CoreSupervisor {
    pub fn new(initial_data_dir: Option<PathBuf>) -> Self {
        Self::with_paths(initial_data_dir, manifest_path(), default_install_bin_dir())
    }

    pub fn with_paths(
        initial_data_dir: Option<PathBuf>,
        manifest_file: PathBuf,
        trusted_bin_dir: PathBuf,
    ) -> Self {
        let loaded = load_manifest(&manifest_file).ok();
        let data_dir = initial_data_dir
            .or_else(|| loaded.as_ref().map(|m| m.data_dir.clone()))
            .unwrap_or_else(default_system_data_dir);
        let control_listen = loaded
            .as_ref()
            .map(|m| m.control_listen.clone())
            .unwrap_or_else(|| "127.0.0.1:35566".to_string());
        let control_ipc = loaded.as_ref().and_then(|m| m.control_ipc.clone());
        let has_manifest = loaded.is_some();

        Self {
            action_mu: Arc::new(Mutex::new(())),
            inner: Arc::new(Mutex::new(SupervisorState {
                desired_running: has_manifest,
                boot_starting: false,
                manifest: loaded,
                data_dir,
                control_listen,
                control_ipc,
                running_child: None,
                restart_count: 0,
                consecutive_crashes: 0,
                last_error: None,
            })),
            manifest_file,
            trusted_bin_dir,
        }
    }

    /// Marks initial boot auto-start as in-flight before spawning the watchdog so the watchdog
    /// never mistakes initial startup verification/launch for a crash.
    pub async fn mark_boot_starting(&self) {
        let mut st = self.inner.lock().await;
        if st.desired_running && st.manifest.is_some() {
            st.boot_starting = true;
        }
    }

    #[cfg(target_os = "windows")]
    pub async fn allowed_client_sid(&self) -> Option<String> {
        let st = self.inner.lock().await;
        st.manifest
            .as_ref()
            .and_then(|m| m.allowed_client_sid.clone())
    }

    #[cfg(unix)]
    pub async fn allowed_client_uid(&self) -> Option<u32> {
        let st = self.inner.lock().await;
        st.manifest.as_ref().and_then(|m| m.allowed_client_uid)
    }

    /// Automatically launches verified NetworkHelper-Core when the service starts with an installed manifest.
    pub async fn auto_start_if_pinned(&self) {
        let should_start = {
            let mut st = self.inner.lock().await;
            let run = st.desired_running && st.manifest.is_some();
            if run {
                st.boot_starting = true;
            }
            run
        };
        if should_start {
            let res = self.start_core_internal(true).await;
            let mut st = self.inner.lock().await;
            st.boot_starting = false;
            if let Err(e) = res {
                warn!("Auto-start of pinned NetworkHelper-Core failed: {}", e);
                st.last_error = Some(format!("boot auto-start failed: {}", e));
            }
        }
    }

    async fn is_desired_running(&self) -> bool {
        self.inner.lock().await.desired_running
    }

    /// Spawns a resilient background crash watchdog (sole exit reaper) that restarts Core with
    /// exponential backoff whenever desired_running=true and the supervised process exits or failed to start.
    pub fn spawn_watchdog(&self, mut shutdown_rx: tokio::sync::watch::Receiver<bool>) {
        let sup = self.clone();
        tokio::spawn(async move {
            // Start ticking after 1s (not t=0) so initial boot startup never races with the watchdog.
            let mut tick = tokio::time::interval_at(
                tokio::time::Instant::now() + Duration::from_secs(1),
                Duration::from_secs(1),
            );
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = tick.tick() => {
                        let backoff = sup.check_and_handle_exit().await;
                        if let Some(delay) = backoff {
                            warn!(delay_secs = delay.as_secs(), "Watchdog scheduling Core auto-restart");
                            tokio::select! {
                                _ = tokio::time::sleep(delay) => {
                                    // Re-check desired_running after backoff in case stop_core() was called meanwhile.
                                    if sup.is_desired_running().await {
                                        if let Err(e) = sup.start_core_internal(true).await {
                                            error!("Watchdog auto-restart failed: {}", e);
                                            let mut st = sup.inner.lock().await;
                                            st.last_error = Some(format!("watchdog restart failed: {}", e));
                                        }
                                    }
                                }
                                _ = shutdown_rx.changed() => {
                                    if *shutdown_rx.borrow() {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                }
            }
        });
    }

    async fn check_and_handle_exit(&self) -> Option<Duration> {
        // Skip watchdog checks while start/stop/restart is actively holding action_mu.
        let Ok(_action_guard) = self.action_mu.try_lock() else {
            return None;
        };
        let mut st = self.inner.lock().await;
        if st.boot_starting {
            return None;
        }
        let failure_reason: Option<(String, Option<Duration>)> =
            if let Some(ref mut mc) = st.running_child {
                match mc.child.try_wait() {
                    Ok(Some(status)) => {
                        let uptime = mc.started_at.elapsed();
                        Some((
                            format!("core exited unexpectedly with {}", status),
                            Some(uptime),
                        ))
                    }
                    Ok(None) => None,
                    Err(e) => {
                        st.last_error = Some(e.to_string());
                        None
                    }
                }
            } else if st.desired_running && st.manifest.is_some() {
                // Initial boot launch or prior restart failed before a child handle could be created.
                Some((
                    st.last_error
                        .clone()
                        .unwrap_or_else(|| "core process not running".to_string()),
                    None,
                ))
            } else {
                None
            };

        if let Some((reason, uptime_opt)) = failure_reason {
            st.running_child = None;
            if !st.desired_running {
                return None;
            }
            if uptime_opt
                .map(|u| u > Duration::from_secs(60))
                .unwrap_or(false)
            {
                st.consecutive_crashes = 1;
            } else {
                st.consecutive_crashes = st.consecutive_crashes.saturating_add(1);
            }
            st.last_error = Some(reason.clone());
            if st.consecutive_crashes > MAX_CRASH_BURST {
                error!(
                    crashes = st.consecutive_crashes,
                    "Core crash burst limit exceeded; circuit breaker opened"
                );
                st.desired_running = false;
                st.last_error = Some(format!(
                    "circuit breaker opened after {} consecutive failures ({})",
                    st.consecutive_crashes, reason
                ));
                return None;
            }
            st.restart_count += 1;
            let secs = match st.consecutive_crashes {
                1 => 1,
                2 => 2,
                3 => 5,
                _ => 15,
            };
            return Some(Duration::from_secs(secs));
        }
        None
    }

    /// Starts the pinned NetworkHelper-Core binary strictly from the root-owned ServiceManifest
    /// after verifying containment, permissions, and exact SHA-256 integrity.
    pub async fn start_core(&self) -> Result<ServiceInfo, SupervisorError> {
        self.start_core_internal(false).await
    }

    async fn start_core_internal(
        &self,
        is_watchdog_retry: bool,
    ) -> Result<ServiceInfo, SupervisorError> {
        let _guard = self.action_mu.lock().await;
        self.start_core_serialized(is_watchdog_retry).await
    }

    pub(crate) fn manifest_file(&self) -> &Path {
        &self.manifest_file
    }

    pub(crate) fn trusted_bin_dir(&self) -> &Path {
        &self.trusted_bin_dir
    }

    pub(crate) fn action_lock(&self) -> &Arc<Mutex<()>> {
        &self.action_mu
    }

    pub(crate) async fn start_core_serialized(
        &self,
        is_watchdog_retry: bool,
    ) -> Result<ServiceInfo, SupervisorError> {
        {
            let mut st = self.inner.lock().await;
            if is_watchdog_retry && !st.desired_running {
                st.boot_starting = false;
                return Ok(Self::build_info(&st));
            }
            // Fast path: if Core is already alive, return immediately BEFORE entering
            // `spawn_blocking` (avoiding redundant SHA-256 hashing and recursive dir hardening
            // that could contend with live Core files).
            if let Some(ref mut mc) = st.running_child {
                if matches!(mc.child.try_wait(), Ok(None)) {
                    st.boot_starting = false;
                    if !is_watchdog_retry {
                        st.consecutive_crashes = 0;
                    }
                    st.desired_running = true;
                    return Ok(Self::build_info(&st));
                }
                st.running_child = None;
            }
        }

        // Offload manifest loading, full-binary SHA-256 verification, and recursive dataDir
        // ACL hardening to a blocking worker thread outside `self.inner` so IPC handlers and
        // Tokio worker threads never stall.
        let manifest_file = self.manifest_file.clone();
        let trusted_bin_dir = self.trusted_bin_dir.clone();
        let (manifest, verified) = tokio::task::spawn_blocking(move || {
            let manifest = load_manifest(&manifest_file)?;
            // Keeps the binary locked against concurrent writers/renames across spawn().
            let verified = verify_pinned_binary(&manifest, &trusted_bin_dir)?;
            crate::security::ensure_secure_dir(&manifest.data_dir, true)
                .map_err(|e| SupervisorError::LaunchFailed(format!("secure dataDir: {}", e)))?;
            Ok::<_, SupervisorError>((manifest, verified))
        })
        .await
        .map_err(|e| SupervisorError::LaunchFailed(format!("verify task join failed: {}", e)))??;

        let mut st = self.inner.lock().await;
        st.boot_starting = false;
        if is_watchdog_retry && !st.desired_running {
            return Ok(Self::build_info(&st));
        }
        if !is_watchdog_retry {
            // Explicit operator start clears any prior crash-burst circuit breaker state.
            st.consecutive_crashes = 0;
        }
        if let Some(ref mut mc) = st.running_child {
            if matches!(mc.child.try_wait(), Ok(None)) {
                st.desired_running = true;
                return Ok(Self::build_info(&st));
            }
            st.running_child = None;
        }

        st.data_dir = manifest.data_dir.clone();
        st.control_listen = manifest.control_listen.clone();
        st.control_ipc = manifest.control_ipc.clone();
        st.manifest = Some(manifest.clone());

        let mut cmd = Command::new(&verified.path);
        cmd.arg("serve")
            .arg("--mode")
            .arg("service")
            .arg("--data-dir")
            .arg(&st.data_dir)
            .arg("--control-listen")
            .arg(&st.control_listen)
            .kill_on_drop(true);

        if let Some(ref ipc) = st.control_ipc {
            if !ipc.trim().is_empty() {
                cmd.arg("--control-ipc").arg(ipc);
            }
        }

        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        #[cfg(target_os = "linux")]
        {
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

        let mut child = cmd.spawn().map_err(|e| {
            SupervisorError::LaunchFailed(format!("{}: {}", verified.path.display(), e))
        })?;
        // Release verification lock handle only AFTER spawn() has opened the image.
        drop(verified);

        let pid = child.id();
        if let Some(mut stderr) = child.stderr.take() {
            // Drain stderr as bounded raw byte chunks with lossy UTF-8 decoding so non-UTF8 output
            // or huge newline-less lines can never stop draining and deadlock Core on a full pipe.
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let mut pending = Vec::<u8>::with_capacity(1024);
                loop {
                    match stderr.read(&mut buf).await {
                        Ok(0) => break,
                        Ok(n) => {
                            for &b in &buf[..n] {
                                if b == b'\n' || pending.len() >= 1024 {
                                    let text = String::from_utf8_lossy(&pending);
                                    let trimmed = text.trim();
                                    if !trimmed.is_empty() {
                                        let clipped: String = trimmed.chars().take(512).collect();
                                        info!(target: "networkhelper_core", "{}", clipped);
                                    }
                                    pending.clear();
                                    if b != b'\n' {
                                        pending.push(b);
                                    }
                                } else {
                                    pending.push(b);
                                }
                            }
                        }
                        Err(_) => break,
                    }
                }
                if !pending.is_empty() {
                    let text = String::from_utf8_lossy(&pending);
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        let clipped: String = trimmed.chars().take(512).collect();
                        info!(target: "networkhelper_core", "{}", clipped);
                    }
                }
            });
        }

        #[cfg(target_os = "windows")]
        let job_guard = assign_handle_to_kill_on_close_job(child.raw_handle());

        info!(
            ?pid,
            binary = %manifest.core_binary.display(),
            sha256 = %manifest.core_sha256,
            "Spawned verified privileged NetworkHelper-Core"
        );

        st.running_child = Some(ManagedChild {
            child,
            pid,
            started_at: Instant::now(),
            #[cfg(target_os = "windows")]
            _job: job_guard,
        });
        st.desired_running = true;
        st.last_error = None;
        Ok(Self::build_info(&st))
    }

    /// Gracefully shuts down Core via Control API /api/v1/shutdown (verified loopback + matching PID)
    /// and/or Unix SIGTERM, releasing state locks while waiting up to 4s before OS forced termination.
    pub async fn stop_core(&self) -> Result<ServiceInfo, SupervisorError> {
        let _guard = self.action_mu.lock().await;
        self.stop_core_serialized().await
    }

    pub(crate) async fn stop_core_serialized(&self) -> Result<ServiceInfo, SupervisorError> {
        let (ep, child_opt, expected_pid) = {
            let mut st = self.inner.lock().await;
            st.desired_running = false;
            st.boot_starting = false;
            st.consecutive_crashes = 0;
            let expected_pid = st.running_child.as_ref().and_then(|c| c.pid);
            let child_opt = st.running_child.take();
            let ep = Self::read_core_endpoint_from_dir(&st.data_dir);
            (ep, child_opt, expected_pid)
        };

        // Best-effort graceful API shutdown ONLY when endpoint is strict loopback (or local IPC)
        // and matches our supervised child PID.
        let mut api_shutdown_sent = false;
        if let Some(endpoint) = ep {
            let pid_matches = match (expected_pid, endpoint.pid) {
                (Some(exp), Some(got)) => exp == got,
                _ => false,
            };
            if pid_matches {
                if let Some(ref raw_url) = endpoint.http_url {
                    if is_strict_loopback_http_url(raw_url) {
                        if let Ok(cli) = reqwest::Client::builder()
                            .timeout(Duration::from_secs(2))
                            .redirect(reqwest::redirect::Policy::none())
                            .no_proxy()
                            .build()
                        {
                            let mut req = cli
                                .post(format!("{}/api/v1/shutdown", raw_url.trim_end_matches('/')))
                                .header("X-NH-Control", "1")
                                .json(&serde_json::json!({}));
                            if let Some(ref sec) = endpoint.secret {
                                if !sec.is_empty() {
                                    req = req.bearer_auth(sec);
                                }
                            }
                            if req.send().await.is_ok() {
                                api_shutdown_sent = true;
                            }
                        }
                    }
                }
                // Fallback to local IPC shutdown (critical on Windows when Core runs in IPC-only mode).
                if !api_shutdown_sent {
                    if let Some(ref ipc_path) = endpoint.ipc_path {
                        if send_ipc_shutdown(ipc_path, endpoint.secret.as_deref(), expected_pid)
                            .await
                        {
                            api_shutdown_sent = true;
                        }
                    }
                }
            }
        }

        // On Unix, if HTTP shutdown was unavailable (e.g., IPC-only mode), send SIGTERM before SIGKILL
        // so Core can cleanly restore loopback hosts and close listeners.
        #[cfg(unix)]
        if !api_shutdown_sent {
            if let Some(pid) = expected_pid {
                if pid > 0 && pid <= i32::MAX as u32 {
                    unsafe {
                        libc::kill(pid as libc::pid_t, libc::SIGTERM);
                    }
                }
            }
        }
        #[cfg(not(unix))]
        let _ = api_shutdown_sent;

        if let Some(mut mc) = child_opt {
            info!(pid = ?mc.pid, "Stopping supervised NetworkHelper-Core");
            let wait_res = tokio::time::timeout(Duration::from_secs(4), mc.child.wait()).await;
            match wait_res {
                Ok(Ok(status)) => {
                    info!(?status, "NetworkHelper-Core exited gracefully");
                }
                _ => {
                    warn!("Graceful shutdown timed out; forcing termination");
                    if let Err(e) = mc.child.kill().await {
                        warn!("kill child error (may already have exited): {}", e);
                    }
                    let _ = tokio::time::timeout(Duration::from_secs(2), mc.child.wait()).await;
                }
            }
        }

        let st = self.inner.lock().await;
        Ok(Self::build_info(&st))
    }

    pub async fn restart_core(&self) -> Result<ServiceInfo, SupervisorError> {
        let _guard = self.action_mu.lock().await;
        let _ = self.stop_core_serialized().await;
        {
            let mut st = self.inner.lock().await;
            st.restart_count += 1;
        }
        self.start_core_serialized(false).await
    }

    /// Checks whether the currently supervised child process has already exited unexpectedly.
    pub(crate) async fn check_child_exited(&self) -> Option<String> {
        let mut st = self.inner.lock().await;
        match st.running_child.as_mut() {
            Some(mc) => match mc.child.try_wait() {
                Ok(Some(status)) => {
                    st.running_child = None;
                    Some(format!("new Core exited early with {}", status))
                }
                Ok(None) => None,
                Err(e) => Some(format!("failed inspecting Core child process: {}", e)),
            },
            None => Some("Core process is not running".into()),
        }
    }

    /// Best-effort query of the currently running supervised Core's `/api/v1/info` version.
    pub(crate) async fn query_running_core_version(&self) -> Option<String> {
        let ep = self.read_core_endpoint().await?;
        let pid = {
            let st = self.inner.lock().await;
            st.running_child.as_ref().and_then(|c| c.pid)
        };
        query_core_info_version(&ep, pid).await
    }

    /// Polls Core `/api/v1/healthz` until HTTP 2xx is observed from the newly supervised child,
    /// returning an error immediately if the child exits early or once `timeout` elapses.
    pub(crate) async fn wait_core_healthz(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(exit_err) = self.check_child_exited().await {
                return Err(exit_err);
            }
            if let Some(ep) = self.read_core_endpoint().await {
                let expected_pid = {
                    let st = self.inner.lock().await;
                    st.running_child.as_ref().and_then(|c| c.pid)
                };
                if probe_core_healthz(&ep, expected_pid).await {
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "Core did not pass /api/v1/healthz within {}s",
                    timeout.as_secs()
                ));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    /// Returns a read-only telemetry snapshot WITHOUT reaping the child exit status
    /// (so the watchdog remains the sole crash detector and auto-restart trigger).
    pub async fn status(&self) -> ServiceInfo {
        let st = self.inner.lock().await;
        Self::build_info(&st)
    }

    /// Returns the live Core endpoint ONLY when Core is actively supervised and `core-endpoint.json`
    /// matches the running supervised child PID (never serves stale descriptors from exited processes).
    pub async fn read_core_endpoint(&self) -> Option<CoreEndpoint> {
        let (data_dir, active_pid) = {
            let st = self.inner.lock().await;
            (
                st.data_dir.clone(),
                st.running_child.as_ref().and_then(|c| c.pid),
            )
        };
        let active_pid = active_pid?;
        let ep = Self::read_core_endpoint_from_dir(&data_dir)?;
        if ep.pid != Some(active_pid) {
            return None;
        }
        Some(ep)
    }

    fn read_core_endpoint_from_dir(data_dir: &Path) -> Option<CoreEndpoint> {
        let ep_path = data_dir.join("core-endpoint.json");
        let meta = std::fs::symlink_metadata(&ep_path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() || meta.len() > 32 * 1024 {
            return None;
        }
        #[cfg(target_os = "windows")]
        if crate::security::win::verify_admin_write_protected(&ep_path, false).is_err() {
            warn!(
                path = %ep_path.display(),
                "Refusing core-endpoint.json failing Windows ACL/reparse verification"
            );
            return None;
        }
        #[cfg(unix)]
        if crate::security::unix_sec::verify_root_write_protected(&ep_path).is_err() {
            warn!(
                path = %ep_path.display(),
                "Refusing core-endpoint.json failing Unix ownership/permission verification"
            );
            return None;
        }
        let file = open_verified_readonly(&ep_path).ok()?;
        let mut raw = String::new();
        file.take(32 * 1024 + 1).read_to_string(&mut raw).ok()?;
        if raw.len() > 32 * 1024 {
            return None;
        }
        serde_json::from_str(&raw).ok()
    }

    fn build_info(st: &SupervisorState) -> ServiceInfo {
        let core_pid = st.running_child.as_ref().and_then(|c| c.pid);
        let core_http_url = if st.control_listen.trim().is_empty()
            || st.control_listen.trim().eq_ignore_ascii_case("off")
        {
            None
        } else {
            Some(format!("http://{}", st.control_listen.trim()))
        };
        ServiceInfo {
            service_name: SERVICE_NAME.to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            protocol_version: SERVICE_PROTOCOL_VERSION.to_string(),
            ipc_endpoint: default_service_ipc_endpoint(),
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            pid: std::process::id(),
            core_running: st.running_child.is_some(),
            core_pid,
            core_binary: st
                .manifest
                .as_ref()
                .map(|m| m.core_binary.to_string_lossy().to_string()),
            core_sha256: st.manifest.as_ref().map(|m| m.core_sha256.clone()),
            data_dir: st.data_dir.to_string_lossy().to_string(),
            core_http_url,
            core_ipc_path: st.control_ipc.clone(),
            restart_count: st.restart_count,
            last_error: st.last_error.clone(),
        }
    }
}

fn is_strict_loopback_http_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw.trim()) else {
        return false;
    };
    if parsed.scheme() != "http" {
        return false;
    }
    match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        None => false,
    }
}

fn is_valid_local_ipc_path(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 260 || trimmed.chars().any(|c| c.is_control()) {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        let lower = trimmed.to_ascii_lowercase();
        if !lower.starts_with(r"\\.\pipe\") {
            return false;
        }
        let name = &trimmed[r"\\.\pipe\".len()..];
        !name.is_empty() && !name.contains('\\') && !name.contains('/') && !name.contains("..")
    }
    #[cfg(unix)]
    {
        let p = Path::new(trimmed);
        if !p.is_absolute()
            || p.components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
        {
            return false;
        }
        if let Ok(meta) = std::fs::symlink_metadata(p) {
            if meta.file_type().is_symlink() {
                return false;
            }
        }
        true
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        false
    }
}

#[cfg(any(target_os = "windows", test))]
fn verify_windows_shutdown_pipe_peer(
    server_pid: u32,
    expected_pid: Option<u32>,
    owner_sid: &str,
) -> Result<(), String> {
    if server_pid == 0 {
        return Err("Named Pipe server reported invalid PID 0".into());
    }
    if owner_sid != "S-1-5-18" && owner_sid != "S-1-5-32-544" {
        return Err(format!(
            "Named Pipe owned by non-privileged SID {}",
            owner_sid
        ));
    }
    if let Some(exp) = expected_pid {
        if server_pid != exp {
            return Err(format!(
                "Named Pipe server PID {} does not match supervised Core PID {}",
                server_pid, exp
            ));
        }
    }
    Ok(())
}

#[cfg(any(unix, test))]
fn verify_unix_shutdown_peer(
    peer_uid: u32,
    peer_pid: Option<u32>,
    expected_pid: Option<u32>,
) -> Result<(), String> {
    if peer_uid != 0 {
        return Err(format!("Unix IPC peer has non-root UID {}", peer_uid));
    }
    if let Some(exp) = expected_pid {
        if peer_pid != Some(exp) {
            return Err(format!(
                "Unix IPC peer PID {:?} does not match supervised Core PID {}",
                peer_pid, exp
            ));
        }
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn open_verified_windows_shutdown_pipe(
    ipc_path: &str,
    expected_pid: Option<u32>,
) -> Result<tokio::net::windows::named_pipe::NamedPipeClient, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::{null, null_mut};
    use tokio::net::windows::named_pipe::NamedPipeClient;
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, ERROR_SUCCESS, HLOCAL, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, GetSecurityInfo, SE_KERNEL_OBJECT,
    };
    use windows_sys::Win32::Security::{OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;

    const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
    const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;

    let wide: Vec<u16> = OsStr::new(ipc_path)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            crate::security::win::SERVICE_PIPE_CLIENT_ACCESS_MASK,
            0,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            0,
        )
    };
    if raw == 0 || raw == INVALID_HANDLE_VALUE {
        return Err(format!(
            "CreateFileW({}) failed: {}",
            ipc_path,
            std::io::Error::last_os_error()
        ));
    }

    let mut server_pid: u32 = 0;
    if unsafe { GetNamedPipeServerProcessId(raw, &mut server_pid) } == 0 {
        let err = std::io::Error::last_os_error();
        unsafe { CloseHandle(raw) };
        return Err(format!(
            "GetNamedPipeServerProcessId({}) failed: {}",
            ipc_path, err
        ));
    }

    let mut owner_sid = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let rc = unsafe {
        GetSecurityInfo(
            raw,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner_sid,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut sd,
        )
    };
    if rc != ERROR_SUCCESS || sd.is_null() || owner_sid.is_null() {
        if !sd.is_null() {
            unsafe { LocalFree(sd as HLOCAL) };
        }
        unsafe { CloseHandle(raw) };
        return Err(format!(
            "GetSecurityInfo(OWNER, {}) failed with Win32 error {}",
            ipc_path, rc
        ));
    }

    let owner_str = unsafe {
        let mut wide_ptr: *mut u16 = null_mut();
        let out = if ConvertSidToStringSidW(owner_sid, &mut wide_ptr) != 0 && !wide_ptr.is_null() {
            let mut len = 0usize;
            while *wide_ptr.add(len) != 0 {
                len += 1;
            }
            let s = String::from_utf16_lossy(std::slice::from_raw_parts(wide_ptr, len));
            LocalFree(wide_ptr as HLOCAL);
            Some(s)
        } else {
            None
        };
        LocalFree(sd as HLOCAL);
        out
    };
    let Some(owner_str) = owner_str else {
        unsafe { CloseHandle(raw) };
        return Err(format!(
            "unable to decode Named Pipe owner SID on {}",
            ipc_path
        ));
    };

    if let Err(reason) = verify_windows_shutdown_pipe_peer(server_pid, expected_pid, &owner_str) {
        unsafe { CloseHandle(raw) };
        return Err(reason);
    }

    unsafe { NamedPipeClient::from_raw_handle(raw as *mut std::ffi::c_void) }
        .map_err(|e| format!("attach verified shutdown pipe handle ({}): {}", ipc_path, e))
}

/// Sends a verified local IPC GET request to Core (returning status code and body if 2xx).
async fn send_ipc_get(
    ipc_path: &str,
    path: &str,
    secret: Option<&str>,
    expected_pid: Option<u32>,
) -> Option<(u16, String)> {
    if !is_valid_local_ipc_path(ipc_path) {
        return None;
    }
    let mut req = format!(
        "GET {} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n",
        path
    );
    if let Some(sec) = secret {
        if !sec.is_empty() && !sec.chars().any(|c| c.is_control()) {
            req.push_str(&format!("Authorization: Bearer {}\r\n", sec));
        }
    }
    req.push_str("\r\n");

    let fut = async move {
        #[cfg(target_os = "windows")]
        {
            let mut stream = open_verified_windows_shutdown_pipe(ipc_path, expected_pid).ok()?;
            stream.write_all(req.as_bytes()).await.ok()?;
            stream.flush().await.ok()?;
            let mut buf = Vec::new();
            let mut chunk = [0u8; 2048];
            while buf.len() < 32 * 1024 {
                match stream.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    Err(_) => break,
                }
            }
            parse_simple_ipc_http_response(&buf)
        }
        #[cfg(unix)]
        {
            let parent = Path::new(ipc_path).parent()?;
            if crate::security::unix_sec::verify_root_write_protected(parent).is_err() {
                return None;
            }
            let mut stream = tokio::net::UnixStream::connect(ipc_path).await.ok()?;
            let cred = stream.peer_cred().ok()?;
            let peer_pid = cred.pid().and_then(|p| u32::try_from(p).ok());
            if verify_unix_shutdown_peer(cred.uid(), peer_pid, expected_pid).is_err() {
                return None;
            }
            stream.write_all(req.as_bytes()).await.ok()?;
            stream.flush().await.ok()?;
            let mut buf = Vec::new();
            let mut chunk = [0u8; 2048];
            while buf.len() < 32 * 1024 {
                match stream.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    Err(_) => break,
                }
            }
            parse_simple_ipc_http_response(&buf)
        }
        #[cfg(not(any(target_os = "windows", unix)))]
        {
            let _ = (req, expected_pid);
            None
        }
    };

    tokio::time::timeout(Duration::from_secs(2), fut)
        .await
        .ok()
        .flatten()
}

fn parse_simple_ipc_http_response(raw: &[u8]) -> Option<(u16, String)> {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = text.split_once("\r\n\r\n")?;
    let status_line = head.lines().next()?;
    let code = status_line.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    Some((code, body.to_string()))
}

async fn probe_core_healthz(ep: &CoreEndpoint, expected_pid: Option<u32>) -> bool {
    if let Some(ref raw_url) = ep.http_url {
        if is_strict_loopback_http_url(raw_url) {
            if let Ok(cli) = reqwest::Client::builder()
                .timeout(Duration::from_secs(2))
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .build()
            {
                let url = format!("{}/api/v1/healthz", raw_url.trim_end_matches('/'));
                if let Ok(resp) = cli.get(url).send().await {
                    if resp.status().is_success() {
                        return true;
                    }
                }
            }
        }
    }
    if let Some(ref ipc_path) = ep.ipc_path {
        if let Some((status, _)) = send_ipc_get(
            ipc_path,
            "/api/v1/healthz",
            ep.secret.as_deref(),
            expected_pid,
        )
        .await
        {
            if (200..300).contains(&status) {
                return true;
            }
        }
    }
    false
}

async fn query_core_info_version(ep: &CoreEndpoint, expected_pid: Option<u32>) -> Option<String> {
    if let Some(ref raw_url) = ep.http_url {
        if is_strict_loopback_http_url(raw_url) {
            if let Ok(cli) = reqwest::Client::builder()
                .timeout(Duration::from_secs(2))
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .build()
            {
                let mut req = cli.get(format!("{}/api/v1/info", raw_url.trim_end_matches('/')));
                if let Some(ref sec) = ep.secret {
                    if !sec.is_empty() {
                        req = req.bearer_auth(sec);
                    }
                }
                if let Ok(resp) = req.send().await {
                    if resp.status().is_success() {
                        if let Ok(val) = resp.json::<serde_json::Value>().await {
                            if let Some(ver) = val
                                .get("version")
                                .and_then(|v| v.as_str())
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                            {
                                return Some(ver.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    if let Some(ref ipc_path) = ep.ipc_path {
        if let Some((status, body)) =
            send_ipc_get(ipc_path, "/api/v1/info", ep.secret.as_deref(), expected_pid).await
        {
            if (200..300).contains(&status) {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&body) {
                    if let Some(ver) = val
                        .get("version")
                        .and_then(|v| v.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        return Some(ver.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Sends a best-effort graceful `POST /api/v1/shutdown` over local Named Pipe (Windows)
/// or Unix Domain Socket (Unix) so Core can shut down cleanly in IPC-only mode.
/// Strictly authenticates the peer's OS owner SID/UID and supervised PID BEFORE writing
/// any bytes (preventing Bearer control secret leakage to local spoofers).
async fn send_ipc_shutdown(
    ipc_path: &str,
    secret: Option<&str>,
    expected_pid: Option<u32>,
) -> bool {
    if !is_valid_local_ipc_path(ipc_path) {
        return false;
    }
    let mut req = String::from(
        "POST /api/v1/shutdown HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nX-NH-Control: 1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n",
    );
    if let Some(sec) = secret {
        if !sec.is_empty() && !sec.chars().any(|c| c.is_control()) {
            req.push_str(&format!("Authorization: Bearer {}\r\n", sec));
        }
    }
    req.push_str("\r\n{}");

    let fut = async move {
        #[cfg(target_os = "windows")]
        {
            let mut stream = match open_verified_windows_shutdown_pipe(ipc_path, expected_pid) {
                Ok(s) => s,
                Err(reason) => {
                    warn!(
                        ipc_path,
                        ?expected_pid,
                        error = %reason,
                        "Refused to send IPC shutdown secret over unverified Windows Named Pipe"
                    );
                    return Some(false);
                }
            };
            stream.write_all(req.as_bytes()).await.ok()?;
            stream.flush().await.ok()?;
            let mut resp = [0u8; 256];
            let n = stream.read(&mut resp).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&resp[..n]);
            Some(head.starts_with("HTTP/1.1 2") || head.starts_with("HTTP/1.0 2"))
        }
        #[cfg(unix)]
        {
            let Some(parent) = Path::new(ipc_path).parent() else {
                warn!(
                    ipc_path,
                    "Refusing Unix IPC shutdown path without parent directory"
                );
                return Some(false);
            };
            if let Err(err) = crate::security::unix_sec::verify_root_write_protected(parent) {
                warn!(
                    ipc_path,
                    parent = %parent.display(),
                    error = %err,
                    "Refused Unix IPC shutdown: socket parent directory failed root write-protection check"
                );
                return Some(false);
            }
            let mut stream = tokio::net::UnixStream::connect(ipc_path).await.ok()?;
            let cred = match stream.peer_cred() {
                Ok(c) => c,
                Err(e) => {
                    warn!(ipc_path, error = %e, "Refused Unix IPC shutdown: peer_cred failed");
                    return Some(false);
                }
            };
            let peer_pid = cred.pid().and_then(|p| u32::try_from(p).ok());
            if let Err(reason) = verify_unix_shutdown_peer(cred.uid(), peer_pid, expected_pid) {
                warn!(
                    ipc_path,
                    ?expected_pid,
                    error = %reason,
                    "Refused to send IPC shutdown secret over unverified Unix socket"
                );
                return Some(false);
            }
            stream.write_all(req.as_bytes()).await.ok()?;
            stream.flush().await.ok()?;
            let mut resp = [0u8; 256];
            let n = stream.read(&mut resp).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&resp[..n]);
            Some(head.starts_with("HTTP/1.1 2") || head.starts_with("HTTP/1.0 2"))
        }
        #[cfg(not(any(target_os = "windows", unix)))]
        {
            let _ = (req, expected_pid);
            Some(false)
        }
    };

    matches!(
        tokio::time::timeout(Duration::from_secs(2), fut).await,
        Ok(Some(true))
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn supervisor_initial_status_without_manifest() {
        let dir = std::env::temp_dir().join(format!("nh-svc-test-{}", std::process::id()));
        let sup = CoreSupervisor::with_paths(
            Some(dir.join("data")),
            dir.join("nonexistent-manifest.json"),
            dir.join("bin"),
        );
        let st = sup.status().await;
        assert_eq!(st.service_name, SERVICE_NAME);
        assert!(!st.core_running);
        assert_eq!(st.protocol_version, SERVICE_PROTOCOL_VERSION);
        // Starting without a root-owned pinned manifest MUST fail closed.
        assert!(sup.start_core().await.is_err());
        // Must not serve any endpoint when no child is running.
        assert!(sup.read_core_endpoint().await.is_none());
    }

    #[test]
    fn loopback_shutdown_url_validator_blocks_external_hosts() {
        assert!(is_strict_loopback_http_url("http://127.0.0.1:35566"));
        assert!(is_strict_loopback_http_url("http://[::1]:35566"));
        assert!(is_strict_loopback_http_url("http://localhost:35566"));
        assert!(!is_strict_loopback_http_url("http://169.254.169.254:80"));
        assert!(!is_strict_loopback_http_url("https://example.com"));
    }

    #[tokio::test]
    async fn watchdog_skips_when_boot_starting_or_action_locked() {
        let dir = std::env::temp_dir().join(format!("nh-svc-race-test-{}", std::process::id()));
        let sup = CoreSupervisor::with_paths(
            Some(dir.join("data")),
            dir.join("nonexistent-manifest.json"),
            dir.join("bin"),
        );
        {
            let mut st = sup.inner.lock().await;
            st.desired_running = true;
            st.boot_starting = true;
            st.manifest = Some(ServiceManifest {
                core_binary: dir.join("bin").join("core"),
                core_sha256: "a".repeat(64),
                data_dir: dir.join("data"),
                control_listen: "127.0.0.1:35566".into(),
                control_ipc: None,
                allowed_client_sid: None,
                allowed_client_uid: None,
            });
        }
        // Must NOT treat boot startup in progress as a crash.
        assert!(sup.check_and_handle_exit().await.is_none());
        assert_eq!(sup.status().await.restart_count, 0);

        // Must also skip when action_mu is contended (start/stop/restart in flight).
        {
            let mut st = sup.inner.lock().await;
            st.boot_starting = false;
        }
        let guard = sup.action_mu.lock().await;
        assert!(sup.check_and_handle_exit().await.is_none());
        assert_eq!(sup.status().await.restart_count, 0);
        drop(guard);
    }

    #[test]
    fn local_ipc_shutdown_path_validator_blocks_remote_or_traversal() {
        #[cfg(target_os = "windows")]
        {
            assert!(is_valid_local_ipc_path(r"\\.\pipe\networkhelper-core"));
            assert!(!is_valid_local_ipc_path(
                r"\\attacker\pipe\networkhelper-core"
            ));
            assert!(!is_valid_local_ipc_path(r"\\.\pipe\..\evil"));
        }
        #[cfg(unix)]
        {
            assert!(is_valid_local_ipc_path("/run/networkhelper-core/core.sock"));
            assert!(!is_valid_local_ipc_path("relative/core.sock"));
            assert!(!is_valid_local_ipc_path("/run/../tmp/core.sock"));
        }
    }

    #[tokio::test]
    async fn watchdog_retry_never_respawns_after_explicit_stop_core() {
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        #[cfg(target_os = "windows")]
        let base = if crate::security::win::is_process_elevated() {
            networkhelper_service_protocol::windows_program_data_dir()
        } else {
            std::env::temp_dir()
        };
        #[cfg(not(target_os = "windows"))]
        let base = std::env::temp_dir();

        let dir = base.join(format!("NetworkHelper-SupTest-{}", std::process::id()));
        let _cleanup = Cleanup(dir.clone());
        let _ = std::fs::remove_dir_all(&dir);
        let bin_dir = dir.join("bin");
        let data_dir = dir.join("data");
        std::fs::create_dir_all(&bin_dir).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();
        let fake_bin = bin_dir.join("fake-core.bin");
        std::fs::write(&fake_bin, b"not-an-executable-should-never-be-spawned").unwrap();
        let digest = crate::manifest::compute_file_sha256(&fake_bin).unwrap();
        let manifest_file = dir.join("service-manifest.json");
        let manifest = ServiceManifest {
            core_binary: fake_bin,
            core_sha256: digest,
            data_dir: data_dir.clone(),
            control_listen: "127.0.0.1:35566".into(),
            control_ipc: None,
            allowed_client_sid: None,
            allowed_client_uid: None,
        };
        crate::manifest::save_manifest(&manifest_file, &manifest).unwrap();

        let sup = CoreSupervisor::with_paths(Some(data_dir), manifest_file, bin_dir);
        // Simulate an explicit stop_core() arriving before an in-flight watchdog/boot start acquires action_mu.
        let stopped_info = sup.stop_core().await.unwrap();
        assert!(!stopped_info.core_running);

        let info = sup.start_core_internal(true).await.unwrap();
        assert!(
            !info.core_running,
            "watchdog/boot retry must not respawn Core when desired_running is false"
        );
        assert!(
            !sup.is_desired_running().await,
            "desired_running must remain false after aborted watchdog retry"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn start_core_short_circuits_when_child_already_running_before_manifest_io() {
        let dir = std::env::temp_dir().join(format!("nh-svc-running-fast-{}", std::process::id()));
        // Point at a missing manifest so entering `spawn_blocking` would fail immediately.
        let sup = CoreSupervisor::with_paths(
            Some(dir.join("data")),
            dir.join("nonexistent-manifest.json"),
            dir.join("bin"),
        );

        #[cfg(target_os = "windows")]
        let mut cmd = {
            let mut c = Command::new("cmd");
            c.args(["/C", "ping -n 10 127.0.0.1 >NUL"]);
            c
        };
        #[cfg(unix)]
        let mut cmd = {
            let mut c = Command::new("sleep");
            c.arg("10");
            c
        };
        let child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn dummy long-lived child");
        let pid = child.id();

        {
            let mut st = sup.inner.lock().await;
            st.running_child = Some(ManagedChild {
                child,
                pid,
                started_at: Instant::now(),
                #[cfg(target_os = "windows")]
                _job: None,
            });
            st.desired_running = true;
        }

        let info = sup
            .start_core()
            .await
            .expect("already-running child must return Ok before manifest/SHA-256 spawn_blocking");
        assert!(info.core_running);
        assert_eq!(info.core_pid, pid);

        let _ = sup.stop_core().await;
    }

    #[test]
    fn ipc_shutdown_peer_validators_enforce_owner_and_expected_pid() {
        // Windows pipe peer validation
        assert!(verify_windows_shutdown_pipe_peer(1234, Some(1234), "S-1-5-18").is_ok());
        assert!(verify_windows_shutdown_pipe_peer(1234, Some(1234), "S-1-5-32-544").is_ok());
        assert!(verify_windows_shutdown_pipe_peer(1234, None, "S-1-5-18").is_ok());
        assert!(verify_windows_shutdown_pipe_peer(0, Some(0), "S-1-5-18").is_err());
        assert!(verify_windows_shutdown_pipe_peer(9999, Some(1234), "S-1-5-18").is_err());
        assert!(verify_windows_shutdown_pipe_peer(
            1234,
            Some(1234),
            "S-1-5-21-1000-2000-3000-1001"
        )
        .is_err());

        // Unix socket peer validation
        assert!(verify_unix_shutdown_peer(0, Some(4321), Some(4321)).is_ok());
        assert!(verify_unix_shutdown_peer(0, Some(4321), None).is_ok());
        assert!(verify_unix_shutdown_peer(1000, Some(4321), Some(4321)).is_err());
        assert!(verify_unix_shutdown_peer(0, Some(9999), Some(4321)).is_err());
        assert!(verify_unix_shutdown_peer(0, None, Some(4321)).is_err());
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn send_ipc_shutdown_writes_zero_bytes_to_unverified_windows_pipe() {
        use tokio::net::windows::named_pipe::ServerOptions;

        let pipe_name = format!(r"\\.\pipe\nh-svc-shutdown-verify-{}", std::process::id());
        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(true).reject_remote_clients(true);
        let mut server = opts.create(&pipe_name).expect("create test pipe");

        let secret = "super-secret-bearer-token-must-not-leak";
        let wrong_pid = std::process::id().wrapping_add(1).max(1);

        let srv_task = tokio::spawn(async move {
            server.connect().await.expect("accept client");
            let mut buf = [0u8; 512];
            match tokio::time::timeout(Duration::from_secs(1), server.read(&mut buf)).await {
                Ok(Ok(n)) => buf[..n].to_vec(),
                Ok(Err(_)) | Err(_) => Vec::new(),
            }
        });

        let ok = send_ipc_shutdown(&pipe_name, Some(secret), Some(wrong_pid)).await;
        assert!(!ok, "mismatched PID must fail closed");
        let received = srv_task.await.unwrap();
        assert!(
            received.is_empty(),
            "send_ipc_shutdown must write ZERO bytes before peer verification succeeds; got: {:?}",
            String::from_utf8_lossy(&received)
        );
    }
}
