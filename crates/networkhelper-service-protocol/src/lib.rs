use serde::{Deserialize, Serialize};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

pub mod fs_util;
pub mod http_util;
pub mod log_util;
#[cfg(unix)]
pub mod unix_hardening;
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

/// Returns true if any path segment after a local drive prefix (`X:` or `\\?\X:`) is `..`,
/// contains an NTFS Alternate Data Stream colon (`:`), or ends with a trailing `.` or space
/// (which Win32 path normalization silently strips).
#[cfg(any(target_os = "windows", test))]
pub(crate) fn has_unsafe_windows_path_segments(raw: &str) -> bool {
    let rest = raw.strip_prefix(r"\\?\").unwrap_or(raw);
    let after_drive = if rest.len() >= 2
        && rest.as_bytes()[0].is_ascii_alphabetic()
        && rest.as_bytes()[1] == b':'
    {
        &rest[2..]
    } else {
        rest
    };
    after_drive.split(['\\', '/']).any(|seg| {
        if seg.is_empty() {
            return false;
        }
        seg == ".." || seg.ends_with('.') || seg.ends_with(' ') || seg.contains(':')
    })
}

#[cfg(any(target_os = "windows", test))]
fn is_strict_local_windows_disk_path(trimmed: &str, p: &Path) -> bool {
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return false;
    }
    let has_parent_dir = p.components().any(|c| matches!(c, Component::ParentDir))
        || has_unsafe_windows_path_segments(trimmed);
    if has_parent_dir {
        return false;
    }
    #[cfg(target_os = "windows")]
    {
        use std::path::Prefix;
        if !p.is_absolute() {
            return false;
        }
        let mut comps = p.components();
        match comps.next() {
            Some(Component::Prefix(pref)) => {
                matches!(pref.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
                    && matches!(comps.next(), Some(Component::RootDir))
            }
            _ => false,
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        if trimmed.starts_with("//") {
            return false;
        }
        if let Some(rest) = trimmed.strip_prefix(r"\\?\") {
            return rest.len() >= 3
                && rest.as_bytes()[0].is_ascii_alphabetic()
                && rest.as_bytes()[1] == b':'
                && matches!(rest.as_bytes()[2], b'\\' | b'/');
        }
        if trimmed.starts_with(r"\\") {
            return false;
        }
        trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && matches!(trimmed.as_bytes()[2], b'\\' | b'/')
    }
}

#[cfg(any(target_os = "windows", test))]
fn resolve_windows_base_dir(val: Option<&std::ffi::OsStr>, fallback: &str) -> PathBuf {
    if let Some(raw) = val {
        let raw_str = raw.to_string_lossy();
        let trimmed = raw_str.trim_start();
        let p = PathBuf::from(trimmed);
        if is_strict_local_windows_disk_path(trimmed, &p) {
            return p;
        }
    }
    PathBuf::from(fallback)
}

#[cfg(target_os = "windows")]
fn query_windows_known_folder(folder_id: &windows_sys::core::GUID) -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{SHGetKnownFolderPath, KF_FLAG_DEFAULT};

    let mut raw: *mut u16 = std::ptr::null_mut();
    let hr = unsafe {
        SHGetKnownFolderPath(
            folder_id,
            KF_FLAG_DEFAULT as u32,
            std::ptr::null_mut(),
            &mut raw,
        )
    };
    if hr != 0 || raw.is_null() {
        if !raw.is_null() {
            unsafe { CoTaskMemFree(raw as *const _) };
        }
        return None;
    }
    let wide_str = unsafe {
        let mut len = 0usize;
        while *raw.add(len) != 0 {
            len += 1;
        }
        let s = OsString::from_wide(std::slice::from_raw_parts(raw, len));
        CoTaskMemFree(raw as *const _);
        s
    };
    let resolved = resolve_windows_base_dir(Some(wide_str.as_os_str()), "");
    if resolved.as_os_str().is_empty() {
        None
    } else {
        Some(resolved)
    }
}

/// Resolves the native 64-bit Program Files directory via Win32 `SHGetKnownFolderPath`
/// (`FOLDERID_ProgramFiles`) instead of trusting mutable environment variables,
/// falling back to `C:\Program Files` only if the Shell API fails.
#[cfg(target_os = "windows")]
pub fn windows_program_files_dir() -> PathBuf {
    query_windows_known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_ProgramFiles)
        .unwrap_or_else(|| PathBuf::from(r"C:\Program Files"))
}

/// Resolves ProgramData via Win32 `SHGetKnownFolderPath` (`FOLDERID_ProgramData`)
/// instead of trusting mutable `%ProgramData%`, falling back to `C:\ProgramData` only if the
/// Shell API fails.
#[cfg(target_os = "windows")]
pub fn windows_program_data_dir() -> PathBuf {
    query_windows_known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_ProgramData)
        .unwrap_or_else(|| PathBuf::from(r"C:\ProgramData"))
}

/// Resolves Roaming AppData via Win32 `SHGetKnownFolderPath` (`FOLDERID_RoamingAppData`)
/// instead of trusting mutable `%APPDATA%`.
#[cfg(target_os = "windows")]
pub fn windows_roaming_app_data_dir() -> Option<PathBuf> {
    query_windows_known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_RoamingAppData)
}

/// Resolves the current user's Downloads directory via Win32 `SHGetKnownFolderPath`
/// (`FOLDERID_Downloads`).
#[cfg(target_os = "windows")]
pub fn windows_downloads_dir() -> Option<PathBuf> {
    query_windows_known_folder(&windows_sys::Win32::UI::Shell::FOLDERID_Downloads)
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

/// Admin-private Desktop preferences directory used when Desktop runs elevated on Windows
/// (`C:\ProgramData\NetworkHelper\desktop`).
#[cfg(target_os = "windows")]
pub fn default_elevated_desktop_config_dir() -> PathBuf {
    windows_program_data_dir()
        .join("NetworkHelper")
        .join("desktop")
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

/// Hot-upgrade request for the pinned Core daemon.
/// Strictly accepts ONLY an optional semver `expectedVersion`; all URLs, hosts, and asset names
/// are hardcoded and verified inside `networkhelper-service` (zero client-supplied URLs or paths).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CoreUpgradeRequest {
    pub expected_version: Option<String>,
}

/// Outcome of an atomic, cryptographically verified `POST /service/v1/core/upgrade`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CoreUpgradeResult {
    pub upgraded: bool,
    pub previous_version: Option<String>,
    pub installed_version: String,
    pub core_sha256: String,
    pub checksum_verified: bool,
    pub signature_verified: bool,
    pub rolled_back: bool,
    pub message: String,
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
    fn resolve_windows_base_dir_accepts_local_disks_and_rejects_unc_device_and_traversal() {
        assert_eq!(
            resolve_windows_base_dir(
                Some(std::ffi::OsStr::new(r"D:\Program Files")),
                r"C:\Program Files"
            ),
            PathBuf::from(r"D:\Program Files")
        );
        assert_eq!(
            resolve_windows_base_dir(
                Some(std::ffi::OsStr::new(r"\\?\D:\ProgramData")),
                r"C:\ProgramData"
            ),
            PathBuf::from(r"\\?\D:\ProgramData")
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
        // Strictly reject UNC, VerbatimUNC, DeviceNS, drive-relative, trailing-dot/space, and ADS paths.
        for bad in [
            r"\\attacker\share\ProgramData",
            r"//attacker/share/ProgramData",
            r"\\?\UNC\attacker\share\ProgramData",
            r"\\.\C:\ProgramData",
            r"C:ProgramData",
            r"C:\ProgramData\NetworkHelper.",
            r"C:\ProgramData\NetworkHelper.\core",
            r"C:\ProgramData\NetworkHelper ",
            r"C:\ProgramData\NetworkHelper \core",
            r"C:\ProgramData\NetworkHelper:ads",
            r"\\?\C:\ProgramData\NetworkHelper:stream",
        ] {
            assert_eq!(
                resolve_windows_base_dir(Some(std::ffi::OsStr::new(bad)), r"C:\ProgramData"),
                PathBuf::from(r"C:\ProgramData"),
                "must reject unsafe Windows base dir '{}'",
                bad
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_known_folder_paths_resolve_to_valid_local_disk_directories() {
        let pf = windows_program_files_dir();
        let pd = windows_program_data_dir();
        assert!(
            win_hardening::validate_local_disk_path(&pf).is_ok(),
            "ProgramFiles must be a local disk path: {}",
            pf.display()
        );
        assert!(
            win_hardening::validate_local_disk_path(&pd).is_ok(),
            "ProgramData must be a local disk path: {}",
            pd.display()
        );
        assert!(pf.is_dir(), "ProgramFiles must exist: {}", pf.display());
        assert!(pd.is_dir(), "ProgramData must exist: {}", pd.display());
        if let Some(roaming) = windows_roaming_app_data_dir() {
            assert!(
                win_hardening::validate_local_disk_path(&roaming).is_ok(),
                "RoamingAppData must be a local disk path: {}",
                roaming.display()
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
