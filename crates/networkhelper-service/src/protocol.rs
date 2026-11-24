use serde::{Deserialize, Serialize};
use std::path::PathBuf;

pub const SERVICE_NAME: &str = "NetworkHelperService";
pub const SERVICE_DISPLAY_NAME: &str = "NetworkHelper Core Supervisor Service";
pub const SERVICE_DESCRIPTION: &str =
    "SYSTEM-level service managing privileged NetworkHelper-Core network acceleration daemon";
pub const SERVICE_IPC_ADDR: &str = "127.0.0.1:35568";
pub const SERVICE_PROTOCOL_VERSION: &str = "1.0";

/// Default privileged system data directory per OS.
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

/// Default location for the service IPC secret shared between the SYSTEM service and local desktop clients.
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
    pub os: String,
    pub arch: String,
    pub pid: u32,
    pub core_running: bool,
    pub core_pid: Option<u32>,
    pub core_binary: Option<String>,
    pub data_dir: String,
    pub core_http_url: Option<String>,
    pub core_ipc_path: Option<String>,
    pub restart_count: u64,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreStartRequest {
    pub core_binary: String,
    pub data_dir: Option<String>,
    pub control_listen: Option<String>,
    pub control_ipc: Option<String>,
}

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
