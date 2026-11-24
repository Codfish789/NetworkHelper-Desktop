use crate::manifest::{
    load_manifest, manifest_path, verify_pinned_binary, ManifestError, ServiceManifest,
};
use crate::protocol::{
    default_install_bin_dir, default_service_ipc_endpoint, default_system_data_dir, CoreEndpoint,
    ServiceInfo, SERVICE_NAME, SERVICE_PROTOCOL_VERSION,
};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};
use thiserror::Error;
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

struct ManagedChild {
    child: Child,
    pid: Option<u32>,
    started_at: Instant,
}

#[derive(Clone)]
pub struct CoreSupervisor {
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
        let control_ipc = loaded
            .as_ref()
            .and_then(|m| m.control_ipc.clone());

        Self {
            inner: Arc::new(Mutex::new(SupervisorState {
                desired_running: false,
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

    /// Spawns a resilient background crash watchdog that restarts Core with exponential backoff
    /// whenever desired_running=true and the supervised process exits unexpectedly.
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
                                    if let Err(e) = sup.start_core().await {
                                        error!("Watchdog auto-restart failed: {}", e);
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
        let exited = if let Some(ref mut mc) = st.running_child {
            match mc.child.try_wait() {
                Ok(Some(status)) => {
                    let uptime = mc.started_at.elapsed();
                    Some((status, uptime))
                }
                Ok(None) => None,
                Err(e) => {
                    st.last_error = Some(e.to_string());
                    None
                }
            }
        } else {
            None
        };

        if let Some((status, uptime)) = exited {
            st.running_child = None;
            if !st.desired_running {
                return None;
            }
            if uptime > Duration::from_secs(60) {
                st.consecutive_crashes = 1;
            } else {
                st.consecutive_crashes = st.consecutive_crashes.saturating_add(1);
            }
            st.last_error = Some(format!("core exited unexpectedly with {}", status));
            if st.consecutive_crashes > MAX_CRASH_BURST {
                error!(
                    crashes = st.consecutive_crashes,
                    "Core crash burst limit exceeded; circuit breaker opened"
                );
                st.desired_running = false;
                st.last_error = Some(format!(
                    "circuit breaker opened after {} consecutive crashes ({})",
                    st.consecutive_crashes, status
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
        let manifest = load_manifest(&self.manifest_file)?;
        let verified_bin = verify_pinned_binary(&manifest, &self.trusted_bin_dir)?;

        let mut st = self.inner.lock().await;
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

        std::fs::create_dir_all(&st.data_dir)?;

        let mut cmd = Command::new(&verified_bin);
        cmd.arg("serve")
            .arg("--mode")
            .arg("service")
            .arg("--data-dir")
            .arg(&st.data_dir)
            .arg("--control-listen")
            .arg(&st.control_listen);

        if let Some(ref ipc) = st.control_ipc {
            if !ipc.trim().is_empty() {
                cmd.arg("--control-ipc").arg(ipc);
            }
        }

        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        #[cfg(target_os = "windows")]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let child = cmd.spawn().map_err(|e| {
            SupervisorError::LaunchFailed(format!("{}: {}", verified_bin.display(), e))
        })?;
        let pid = child.id();
        info!(
            ?pid,
            binary = %verified_bin.display(),
            sha256 = %manifest.core_sha256,
            "Spawned verified privileged NetworkHelper-Core"
        );

        st.running_child = Some(ManagedChild {
            child,
            pid,
            started_at: Instant::now(),
        });
        st.desired_running = true;
        st.last_error = None;
        Ok(Self::build_info(&st))
    }

    /// Gracefully shuts down Core via Control API /api/v1/shutdown first, waiting up to 4s
    /// before falling back to OS process termination so hosts/state flush cleanly.
    pub async fn stop_core(&self) -> Result<ServiceInfo, SupervisorError> {
        let ep = self.read_core_endpoint().await;
        {
            let mut st = self.inner.lock().await;
            st.desired_running = false;
            st.consecutive_crashes = 0;
        }

        // Best-effort graceful API shutdown before acquiring lock for kill fallback.
        if let Some(endpoint) = ep {
            if let Some(ref url) = endpoint.http_url {
                if let Ok(cli) = reqwest::Client::builder()
                    .timeout(Duration::from_secs(2))
                    .build()
                {
                    let mut req = cli
                        .post(format!("{}/api/v1/shutdown", url.trim_end_matches('/')))
                        .header("X-NH-Control", "1")
                        .json(&serde_json::json!({}));
                    if let Some(ref sec) = endpoint.secret {
                        if !sec.is_empty() {
                            req = req.bearer_auth(sec);
                        }
                    }
                    let _ = req.send().await;
                }
            }
        }

        let mut st = self.inner.lock().await;
        if let Some(mut mc) = st.running_child.take() {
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
                    let _ = mc.child.wait().await;
                }
            }
        }
        Ok(Self::build_info(&st))
    }

    pub async fn restart_core(&self) -> Result<ServiceInfo, SupervisorError> {
        let _ = self.stop_core().await;
        {
            let mut st = self.inner.lock().await;
            st.restart_count += 1;
        }
        self.start_core().await
    }

    pub async fn status(&self) -> ServiceInfo {
        let mut st = self.inner.lock().await;
        if let Some(ref mut mc) = st.running_child {
            match mc.child.try_wait() {
                Ok(Some(exit_status)) => {
                    error!(?exit_status, "Supervised NetworkHelper-Core exited");
                    st.last_error = Some(format!("core exited with {}", exit_status));
                    st.running_child = None;
                }
                Ok(None) => {}
                Err(e) => {
                    st.last_error = Some(e.to_string());
                }
            }
        }
        Self::build_info(&st)
    }

    pub async fn read_core_endpoint(&self) -> Option<CoreEndpoint> {
        let data_dir = {
            let st = self.inner.lock().await;
            st.data_dir.clone()
        };
        let ep_path = data_dir.join("core-endpoint.json");
        let raw = std::fs::read_to_string(ep_path).ok()?;
        serde_json::from_str(&raw).ok()
    }

    fn build_info(st: &SupervisorState) -> ServiceInfo {
        let core_pid = st.running_child.as_ref().and_then(|c| c.pid);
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
            core_http_url: Some(format!("http://{}", st.control_listen)),
            core_ipc_path: st.control_ipc.clone(),
            restart_count: st.restart_count,
            last_error: st.last_error.clone(),
        }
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
    }
}
