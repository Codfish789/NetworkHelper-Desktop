use crate::manifest::{
    load_manifest, manifest_path, verify_pinned_binary, ManifestError, ServiceManifest,
};
use networkhelper_service_protocol::{
    default_install_bin_dir, default_service_ipc_endpoint, default_system_data_dir, CoreEndpoint,
    ServiceInfo, SERVICE_NAME, SERVICE_PROTOCOL_VERSION,
};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
use tokio::io::AsyncReadExt;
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
            let st = self.inner.lock().await;
            st.desired_running && st.manifest.is_some()
        };
        if should_start {
            if let Err(e) = self.start_core_internal(true).await {
                warn!("Auto-start of pinned NetworkHelper-Core failed: {}", e);
                let mut st = self.inner.lock().await;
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
            let mut tick = tokio::time::interval(Duration::from_secs(1));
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
        let mut st = self.inner.lock().await;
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

    async fn start_core_serialized(
        &self,
        is_watchdog_retry: bool,
    ) -> Result<ServiceInfo, SupervisorError> {
        let manifest = load_manifest(&self.manifest_file)?;
        // Keeps the binary locked against concurrent writers/renames across spawn().
        let verified = verify_pinned_binary(&manifest, &self.trusted_bin_dir)?;

        let mut st = self.inner.lock().await;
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

        crate::security::ensure_secure_dir(&st.data_dir, true)
            .map_err(|e| SupervisorError::LaunchFailed(format!("secure dataDir: {}", e)))?;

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

    async fn stop_core_serialized(&self) -> Result<ServiceInfo, SupervisorError> {
        let (ep, child_opt, expected_pid) = {
            let mut st = self.inner.lock().await;
            st.desired_running = false;
            st.consecutive_crashes = 0;
            let expected_pid = st.running_child.as_ref().and_then(|c| c.pid);
            let child_opt = st.running_child.take();
            let ep = Self::read_core_endpoint_from_dir(&st.data_dir);
            (ep, child_opt, expected_pid)
        };

        // Best-effort graceful API shutdown ONLY when endpoint is strict loopback and matches our child PID.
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
        let raw = std::fs::read_to_string(ep_path).ok()?;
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
}
