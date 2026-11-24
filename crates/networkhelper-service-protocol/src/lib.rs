use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const SERVICE_NAME: &str = "NetworkHelperService";
#[cfg(target_os = "windows")]
pub const SERVICE_DISPLAY_NAME: &str = "NetworkHelper Core Supervisor Service";
pub const SERVICE_DESCRIPTION: &str =
    "SYSTEM-level service managing privileged NetworkHelper-Core network acceleration daemon";
pub const SERVICE_PROTOCOL_VERSION: &str = "1.1";

/// OS-authenticated local IPC endpoint for `networkhelper-service` (zero open TCP port).
pub fn default_service_ipc_endpoint() -> String {
    #[cfg(target_os = "windows")]
    {
        r"\\.\pipe\networkhelper-service".to_string()
    }
    #[cfg(target_os = "macos")]
    {
        "/var/run/networkhelper-service/service.sock".to_string()
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        "/run/networkhelper-service/service.sock".to_string()
    }
}

/// Default local IPC socket/pipe path for supervised `NetworkHelper-Core`.
pub fn default_core_ipc_path() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        Some(r"\\.\pipe\networkhelper-core".to_string())
    }
    #[cfg(target_os = "macos")]
    {
        Some("/var/run/networkhelper-core/core.sock".to_string())
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        Some("/run/networkhelper-core/core.sock".to_string())
    }
}

/// Root/Administrator-owned read-only installation directory for pinned service & core binaries.
pub fn default_install_bin_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        PathBuf::from(r"C:\Program Files\NetworkHelper\bin")
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Library/PrivilegedHelperTools/NetworkHelper")
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        PathBuf::from("/usr/libexec/networkhelper")
    }
}

/// Default privileged system data directory per OS (unified across Core, Desktop, and TUI).
pub fn default_system_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        PathBuf::from(r"C:\ProgramData\NetworkHelper\core")
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Library/Application Support/NetworkHelper/core")
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        PathBuf::from("/var/lib/networkhelper-core")
    }
}

/// Root/Administrator-owned service state directory containing service-manifest.json.
pub fn default_service_state_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        PathBuf::from(r"C:\ProgramData\NetworkHelper\service")
    }
    #[cfg(target_os = "macos")]
    {
        PathBuf::from("/Library/Application Support/NetworkHelper/service")
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        PathBuf::from("/var/lib/networkhelper-service")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceInfo {
    pub service_name: String,
    pub version: String,
    pub protocol_version: String,
    pub ipc_endpoint: String,
    pub os: String,
    pub arch: String,
    pub pid: u32,
    pub core_running: bool,
    pub core_pid: Option<u32>,
    pub core_binary: Option<String>,
    pub core_sha256: Option<String>,
    pub data_dir: String,
    pub core_http_url: Option<String>,
    pub core_ipc_path: Option<String>,
    pub restart_count: u64,
    pub last_error: Option<String>,
}

/// Start request for the pinned Core daemon.
/// Intentionally carries NO client-supplied binary path, dataDir, or listen address so
/// unprivileged clients can never redirect the SYSTEM/root service to arbitrary executables.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreStartRequest {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreEndpoint {
    pub instance_id: Option<String>,
    pub protocol_version: Option<String>,
    pub pid: Option<u32>,
    pub mode: Option<String>,
    pub http_url: Option<String>,
    pub ipc_path: Option<String>,
    pub secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceErrorBody {
    pub code: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_ipc_endpoint_is_dedicated_and_non_empty() {
        let ep = default_service_ipc_endpoint();
        assert!(!ep.is_empty());
        #[cfg(target_os = "macos")]
        assert_eq!(ep, "/var/run/networkhelper-service/service.sock");
        #[cfg(target_os = "windows")]
        assert!(ep.starts_with(r"\\.\pipe\"));
    }
}
