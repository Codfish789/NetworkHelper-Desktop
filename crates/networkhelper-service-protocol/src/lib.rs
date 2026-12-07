use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

#[cfg(target_os = "windows")]
pub mod win_hardening;

/// Returns true if a single path component belongs to the NetworkHelper namespace.
pub fn is_networkhelper_owned_component(comp: &OsStr) -> bool {
    let lower = comp.to_string_lossy().to_ascii_lowercase();
    lower.starts_with("networkhelper")
}

/// Returns true if `path` lies at or beneath a `NetworkHelper*` directory component.
pub fn is_networkhelper_owned_path(path: &Path) -> bool {
    path.components().any(|c| match c {
        Component::Normal(name) => is_networkhelper_owned_component(name),
        _ => false,
    })
}

/// Computes the ordered parent-to-child list of directory segments that belong to NetworkHelper
/// (starting at the first `NetworkHelper*` component, plus any newly created directories and the leaf).
pub fn owned_hardening_segments(path: &Path, created_segments: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut current = PathBuf::new();
    let mut inside_owned_tree = false;

    for comp in path.components() {
        current.push(comp);
        if current.parent().is_none() {
            continue;
        }
        if let Component::Normal(name) = comp {
            if is_networkhelper_owned_component(name) {
                inside_owned_tree = true;
            }
        }
        if (inside_owned_tree || created_segments.iter().any(|c| c == &current))
            && !out.iter().any(|existing| existing == &current)
        {
            out.push(current.clone());
        }
    }

    if path.parent().is_some() && !out.iter().any(|existing| existing == path) {
        out.push(path.to_path_buf());
    }
    out
}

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

#[cfg(any(target_os = "windows", test))]
fn resolve_windows_base_dir(val: Option<&std::ffi::OsStr>, fallback: &str) -> PathBuf {
    if let Some(raw) = val {
        let trimmed = raw.to_string_lossy();
        let trimmed = trimmed.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            let has_parent_dir = p
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
                || trimmed.split(['\\', '/']).any(|seg| seg == "..");
            let is_win_abs = p.is_absolute()
                || (trimmed.len() >= 3
                    && trimmed.as_bytes()[0].is_ascii_alphabetic()
                    && trimmed.as_bytes()[1] == b':'
                    && matches!(trimmed.as_bytes()[2], b'\\' | b'/'));
            if is_win_abs && !has_parent_dir {
                return p;
            }
        }
    }
    PathBuf::from(fallback)
}

/// Resolves the native 64-bit `%ProgramFiles%` directory dynamically on Windows.
/// Prefers `%ProgramW6432%` first so 64-bit binaries spawned by 32-bit WOW64 installers
/// (such as Tauri's x86 NSIS stub, where `%ProgramFiles%` is `C:\Program Files (x86)`)
/// still target `C:\Program Files` consistently.
#[cfg(any(target_os = "windows", test))]
fn resolve_windows_program_files_dir(
    program_w6432: Option<&std::ffi::OsStr>,
    program_files: Option<&std::ffi::OsStr>,
) -> PathBuf {
    #[cfg(target_pointer_width = "64")]
    if let Some(raw) = program_w6432 {
        let resolved = resolve_windows_base_dir(Some(raw), "");
        if !resolved.as_os_str().is_empty() {
            return resolved;
        }
    }
    #[cfg(not(target_pointer_width = "64"))]
    let _ = program_w6432;
    resolve_windows_base_dir(program_files, r"C:\Program Files")
}

/// Resolves `%ProgramFiles%` dynamically on Windows with a safe fallback to `C:\Program Files`.
#[cfg(target_os = "windows")]
pub fn windows_program_files_dir() -> PathBuf {
    resolve_windows_program_files_dir(
        std::env::var_os("ProgramW6432").as_deref(),
        std::env::var_os("ProgramFiles").as_deref(),
    )
}

/// Resolves `%ProgramData%` dynamically on Windows with a safe fallback to `C:\ProgramData`.
#[cfg(target_os = "windows")]
pub fn windows_program_data_dir() -> PathBuf {
    resolve_windows_base_dir(
        std::env::var_os("ProgramData").as_deref(),
        r"C:\ProgramData",
    )
}

/// Root/Administrator-owned read-only installation directory for pinned service & core binaries.
pub fn default_install_bin_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        windows_program_files_dir()
            .join("NetworkHelper")
            .join("bin")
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
        windows_program_data_dir()
            .join("NetworkHelper")
            .join("core")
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

/// Alias for [`default_system_data_dir`] used when confining elevated fallback sidecars to
/// Administrator/SYSTEM-owned service storage.
pub fn default_service_data_dir() -> PathBuf {
    default_system_data_dir()
}

/// Dedicated parent directory for elevated Windows WebView2 user-data profiles
/// (`C:\ProgramData\NetworkHelper-WebView`), kept outside `SY`/`BA`-only
/// `C:\ProgramData\NetworkHelper` so WebView2's sandboxed AppContainer child processes can
/// traverse into per-user `<user_sid>` profile subdirectories without relaxing ACLs on
/// `core`, `service`, `updates`, or `desktop-logs`.
#[cfg(target_os = "windows")]
pub fn default_elevated_webview_data_dir() -> PathBuf {
    windows_program_data_dir().join("NetworkHelper-WebView")
}

/// Validates a Windows SID string for safe use as a single per-user directory segment
/// (blocking traversal, path separators, control characters, and malformed SIDs).
#[cfg(any(target_os = "windows", test))]
pub fn sanitize_sid_dir_segment(sid: &str) -> Result<String, String> {
    let trimmed = sid.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err("user SID segment must be 1..96 characters".into());
    }
    if !trimmed.starts_with("S-1-") {
        return Err(format!("invalid Windows SID prefix '{}'", trimmed));
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    if parts.len() < 4
        || parts[0] != "S"
        || parts[1..]
            .iter()
            .any(|p| p.is_empty() || p.parse::<u32>().is_err())
    {
        return Err(format!("malformed Windows SID '{}'", trimmed));
    }
    Ok(trimmed.to_string())
}

/// Computes the per-user elevated WebView2 profile path (`<base>\<user_sid>`) so distinct
/// Administrator accounts never collide on a shared WebView2 profile directory.
#[cfg(any(target_os = "windows", test))]
pub fn elevated_webview_profile_dir_for_sid(
    base_dir: &Path,
    user_sid: Option<&str>,
) -> Result<PathBuf, String> {
    let raw_sid = user_sid
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "unable to resolve current Windows user SID for elevated WebView2 profile".to_string()
        })?;
    let safe_sid = sanitize_sid_dir_segment(raw_sid)?;
    Ok(base_dir.join(safe_sid))
}

/// Returns the isolated per-user elevated WebView2 profile directory
/// (`C:\ProgramData\NetworkHelper-WebView\<user_sid>`).
#[cfg(target_os = "windows")]
pub fn default_elevated_webview_profile_dir() -> Result<PathBuf, String> {
    let base = default_elevated_webview_data_dir();
    let sid = win_hardening::current_user_sid_string();
    elevated_webview_profile_dir_for_sid(&base, sid.as_deref())
}

/// Admin-private update staging directory used when Desktop runs elevated on Windows
/// (`C:\ProgramData\NetworkHelper\updates`).
#[cfg(target_os = "windows")]
pub fn default_elevated_updates_dir() -> PathBuf {
    windows_program_data_dir()
        .join("NetworkHelper")
        .join("updates")
}

/// Admin-private Desktop logs directory used when Desktop runs elevated on Windows
/// (`C:\ProgramData\NetworkHelper\desktop-logs`).
#[cfg(target_os = "windows")]
pub fn default_elevated_desktop_logs_dir() -> PathBuf {
    windows_program_data_dir()
        .join("NetworkHelper")
        .join("desktop-logs")
}

/// Root/Administrator-owned service state directory containing service-manifest.json.
pub fn default_service_state_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        windows_program_data_dir()
            .join("NetworkHelper")
            .join("service")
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

    #[test]
    fn resolve_windows_base_dir_honors_valid_env_and_rejects_traversal() {
        assert_eq!(
            resolve_windows_base_dir(
                Some(std::ffi::OsStr::new(r"D:\Program Files")),
                r"C:\Program Files"
            ),
            PathBuf::from(r"D:\Program Files")
        );
        assert_eq!(
            resolve_windows_base_dir(
                Some(std::ffi::OsStr::new(r"D:\ProgramData")),
                r"C:\ProgramData"
            ),
            PathBuf::from(r"D:\ProgramData")
        );
        assert_eq!(
            resolve_windows_base_dir(None, r"C:\ProgramData"),
            PathBuf::from(r"C:\ProgramData")
        );
        assert_eq!(
            resolve_windows_base_dir(Some(std::ffi::OsStr::new("")), r"C:\ProgramData"),
            PathBuf::from(r"C:\ProgramData")
        );
        assert_eq!(
            resolve_windows_base_dir(
                Some(std::ffi::OsStr::new("relative\\dir")),
                r"C:\ProgramData"
            ),
            PathBuf::from(r"C:\ProgramData")
        );
        assert_eq!(
            resolve_windows_base_dir(
                Some(std::ffi::OsStr::new(r"D:\ProgramData\..\Evil")),
                r"C:\ProgramData"
            ),
            PathBuf::from(r"C:\ProgramData")
        );
    }

    #[test]
    fn windows_program_files_prefers_program_w6432_over_wow64_x86_env() {
        #[cfg(target_pointer_width = "64")]
        {
            assert_eq!(
                resolve_windows_program_files_dir(
                    Some(std::ffi::OsStr::new(r"C:\Program Files")),
                    Some(std::ffi::OsStr::new(r"C:\Program Files (x86)")),
                ),
                PathBuf::from(r"C:\Program Files")
            );
            assert_eq!(
                resolve_windows_program_files_dir(
                    None,
                    Some(std::ffi::OsStr::new(r"D:\Program Files")),
                ),
                PathBuf::from(r"D:\Program Files")
            );
            assert_eq!(
                resolve_windows_program_files_dir(
                    Some(std::ffi::OsStr::new(r"C:\Program Files\..\Evil")),
                    Some(std::ffi::OsStr::new(r"D:\Program Files")),
                ),
                PathBuf::from(r"D:\Program Files")
            );
        }
    }

    #[test]
    fn elevated_webview_profile_dir_isolates_per_user_sid_and_rejects_malformed_sids() {
        let base = Path::new(r"C:\ProgramData\NetworkHelper-WebView");
        let admin_a = elevated_webview_profile_dir_for_sid(
            base,
            Some("S-1-5-21-3623811015-3361044348-30300820-1001"),
        )
        .unwrap();
        let admin_b = elevated_webview_profile_dir_for_sid(
            base,
            Some("S-1-5-21-3623811015-3361044348-30300820-1002"),
        )
        .unwrap();
        assert_ne!(admin_a, admin_b);
        assert_eq!(
            admin_a,
            base.join("S-1-5-21-3623811015-3361044348-30300820-1001")
        );
        assert!(elevated_webview_profile_dir_for_sid(base, Some("S-1-5-18")).is_ok());

        // Reject missing, traversal, separator, and malformed SIDs
        assert!(elevated_webview_profile_dir_for_sid(base, None).is_err());
        assert!(elevated_webview_profile_dir_for_sid(base, Some("")).is_err());
        assert!(elevated_webview_profile_dir_for_sid(base, Some("..\\evil")).is_err());
        assert!(elevated_webview_profile_dir_for_sid(base, Some("S-1-5-21/evil")).is_err());
        assert!(elevated_webview_profile_dir_for_sid(base, Some("S-1-5-21-abc")).is_err());
        assert!(elevated_webview_profile_dir_for_sid(base, Some("not-a-sid")).is_err());
    }
}
