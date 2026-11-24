use crate::protocol::{
    default_system_data_dir, CoreEndpoint, CoreStartRequest, ServiceInfo, SERVICE_NAME,
    SERVICE_PROTOCOL_VERSION,
};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use thiserror::Error;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tracing::{error, info, warn};

#[derive(Debug, Error)]
pub enum SupervisorError {
    #[error("invalid core binary path: {0}")]
    InvalidBinary(String),
    #[error("failed to launch networkhelper-core: {0}")]
    LaunchFailed(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

struct ManagedChild {
    child: Child,
    pid: Option<u32>,
}

#[derive(Clone)]
pub struct CoreSupervisor {
    inner: Arc<Mutex<SupervisorState>>,
}

struct SupervisorState {
    core_binary: Option<PathBuf>,
    data_dir: PathBuf,
    control_listen: String,
    control_ipc: Option<String>,
    running_child: Option<ManagedChild>,
    restart_count: u64,
    last_error: Option<String>,
}

impl CoreSupervisor {
    pub fn new(initial_data_dir: Option<PathBuf>) -> Self {
        let data_dir = initial_data_dir.unwrap_or_else(default_system_data_dir);
        Self {
            inner: Arc::new(Mutex::new(SupervisorState {
                core_binary: None,
                data_dir,
                control_listen: "127.0.0.1:35566".to_string(),
                control_ipc: default_core_ipc_path(),
                running_child: None,
                restart_count: 0,
                last_error: None,
            })),
        }
    }

    /// Validates that core_binary exists, is an absolute regular file, and is not a symlink.
    pub fn validate_binary(path: &Path) -> Result<PathBuf, SupervisorError> {
        if !path.is_absolute() {
            return Err(SupervisorError::InvalidBinary(
                "core binary path must be absolute".into(),
            ));
        }
        let meta = std::fs::symlink_metadata(path).map_err(|e| {
            SupervisorError::InvalidBinary(format!("cannot stat {}: {}", path.display(), e))
        })?;
        if meta.file_type().is_symlink() {
            return Err(SupervisorError::InvalidBinary(
                "refusing symlink core binary path".into(),
            ));
        }
        if !meta.is_file() {
            return Err(SupervisorError::InvalidBinary(
                "core binary path is not a regular file".into(),
            ));
        }
        Ok(path.to_path_buf())
    }

    pub async fn start_core(&self, req: CoreStartRequest) -> Result<ServiceInfo, SupervisorError> {
        let bin = Self::validate_binary(Path::new(&req.core_binary))?;

        let mut st = self.inner.lock().await;
        if let Some(ref mut mc) = st.running_child {
            if matches!(mc.child.try_wait(), Ok(None)) {
                return Ok(Self::build_info(&st));
            }
            st.running_child = None;
        }

        if let Some(dir) = req.data_dir {
            if !dir.trim().is_empty() {
                st.data_dir = PathBuf::from(dir);
            }
        }
        if let Some(listen) = req.control_listen {
            if !listen.trim().is_empty() {
                st.control_listen = listen;
            }
        }
        if req.control_ipc.is_some() {
            st.control_ipc = req.control_ipc;
        }
        st.core_binary = Some(bin.clone());

        std::fs::create_dir_all(&st.data_dir)?;

        let mut cmd = Command::new(&bin);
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

        let child = cmd
            .spawn()
            .map_err(|e| SupervisorError::LaunchFailed(format!("{}: {}", bin.display(), e)))?;
        let pid = child.id();
        info!(?pid, binary = %bin.display(), "Spawned privileged NetworkHelper-Core");

        st.running_child = Some(ManagedChild { child, pid });
        st.last_error = None;
        Ok(Self::build_info(&st))
    }

    pub async fn stop_core(&self) -> Result<ServiceInfo, SupervisorError> {
        let mut st = self.inner.lock().await;
        if let Some(mut mc) = st.running_child.take() {
            info!(pid = ?mc.pid, "Stopping supervised NetworkHelper-Core");
            if let Err(e) = mc.child.kill().await {
                warn!("kill child error (may already have exited): {}", e);
            }
            let _ = mc.child.wait().await;
        }
        Ok(Self::build_info(&st))
    }

    pub async fn restart_core(&self) -> Result<ServiceInfo, SupervisorError> {
        let req = {
            let st = self.inner.lock().await;
            let bin = st
                .core_binary
                .as_ref()
                .ok_or_else(|| {
                    SupervisorError::InvalidBinary("no core binary previously configured".into())
                })?
                .to_string_lossy()
                .to_string();
            CoreStartRequest {
                core_binary: bin,
                data_dir: Some(st.data_dir.to_string_lossy().to_string()),
                control_listen: Some(st.control_listen.clone()),
                control_ipc: st.control_ipc.clone(),
            }
        };
        let _ = self.stop_core().await;
        {
            let mut st = self.inner.lock().await;
            st.restart_count += 1;
        }
        self.start_core(req).await
    }

    pub async fn status(&self) -> ServiceInfo {
        let mut st = self.inner.lock().await;
        if let Some(ref mut mc) = st.running_child {
            match mc.child.try_wait() {
                Ok(Some(exit_status)) => {
                    error!(?exit_status, "Supervised NetworkHelper-Core exited unexpectedly");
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

    /// Reads core-endpoint.json written by the supervised NetworkHelper-Core daemon.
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
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            pid: std::process::id(),
            core_running: st.running_child.is_some(),
            core_pid,
            core_binary: st
                .core_binary
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            data_dir: st.data_dir.to_string_lossy().to_string(),
            core_http_url: Some(format!("http://{}", st.control_listen)),
            core_ipc_path: st.control_ipc.clone(),
            restart_count: st.restart_count,
            last_error: st.last_error.clone(),
        }
    }
}

fn default_core_ipc_path() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        Some(r"\\.\pipe\networkhelper-core".to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Some("/run/networkhelper-core/core.sock".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_relative_binary_path() {
        let res = CoreSupervisor::validate_binary(Path::new("networkhelper-core"));
        assert!(res.is_err());
    }

    #[tokio::test]
    async fn supervisor_initial_status() {
        let sup = CoreSupervisor::new(Some(std::env::temp_dir().join("nh-svc-test")));
        let st = sup.status().await;
        assert_eq!(st.service_name, SERVICE_NAME);
        assert!(!st.core_running);
        assert_eq!(st.protocol_version, SERVICE_PROTOCOL_VERSION);
    }
}
