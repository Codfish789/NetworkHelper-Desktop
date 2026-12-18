pub use networkhelper_service_protocol::log_util::{
    format_unix_millis, format_utc_compact_stamp, format_utc_timestamp, is_sensitive_field_key,
    sanitize_log_text, scrub_secrets,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::fmt::Write as _;
use std::fs::File;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::reload;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer, Registry};

pub const DESKTOP_LOG_RING_CAP: usize = 500;
pub const DESKTOP_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const DESKTOP_LOG_MAX_BACKUPS: usize = 3;
pub const DESKTOP_LOG_FILE_NAME: &str = "desktop.log";
pub const DESKTOP_LOG_CHANNEL_CAP: usize = 2048;
pub const MAX_CORE_LOG_EXPORTS: usize = 5;
const ROTATE_FAILURE_COOLDOWN: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopLogEntry {
    pub seq: u64,
    pub timestamp: String,
    pub level: String,
    pub component: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fields: Option<Map<String, Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopLogsSnapshot {
    pub entries: Vec<DesktopLogEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    pub file_size: u64,
    pub ring_count: usize,
    pub ring_cap: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
    #[serde(default)]
    pub dropped_count: u64,
}

/// Rejects Windows UNC (`\\server\share`, `\\?\UNC\...`, `//server/share`) and DeviceNS (`\\.\...`)
/// prefixes BEFORE touching the filesystem so `GetFileAttributesW` or file managers can never
/// initiate outbound SMB connections (NTLMv2 leak) or open device namespaces.
pub fn reject_unsafe_path_prefix(path: &Path) -> Result<(), String> {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return Err("path is empty or contains control characters".into());
    }
    #[cfg(target_os = "windows")]
    {
        use std::path::Prefix;
        let mut saw_disk = false;
        for comp in path.components() {
            if let Component::Prefix(p) = comp {
                match p.kind() {
                    Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {
                        saw_disk = true;
                    }
                    _ => {
                        return Err(format!(
                            "refusing Windows UNC or device path prefix: {}",
                            path.display()
                        ));
                    }
                }
            }
        }
        if !saw_disk {
            return Err(format!(
                "refusing Windows path without local drive prefix: {}",
                path.display()
            ));
        }
    }
    // Cross-platform defense-in-depth for UNC-like double-slash / double-backslash strings
    if trimmed.starts_with(r"\\") {
        let is_verbatim_drive = trimmed.len() >= 6
            && trimmed.starts_with(r"\\?\")
            && trimmed.as_bytes()[4].is_ascii_alphabetic()
            && trimmed.as_bytes()[5] == b':';
        if !is_verbatim_drive {
            return Err(format!(
                "refusing UNC or device path prefix: {}",
                path.display()
            ));
        }
    }
    if trimmed.starts_with("//") {
        return Err(format!("refusing UNC network path: {}", path.display()));
    }
    Ok(())
}

pub(crate) fn resolve_abs_env_dir(var: &str) -> Option<PathBuf> {
    let raw = std::env::var(var).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control()) {
        return None;
    }
    let p = PathBuf::from(trimmed);
    if reject_unsafe_path_prefix(&p).is_err()
        || !p.is_absolute()
        || p.components().any(|c| matches!(c, Component::ParentDir))
    {
        return None;
    }
    Some(p)
}

#[cfg(unix)]
pub(crate) fn unix_passwd_home_dir() -> Option<PathBuf> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;

    let uid = unsafe { libc::geteuid() };
    let mut buf_len = 16 * 1024usize;
    loop {
        let mut buf = vec![0u8; buf_len];
        let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
        let mut res: *mut libc::passwd = std::ptr::null_mut();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                &mut pwd,
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
                &mut res,
            )
        };
        if rc == 0 {
            if res.is_null() || pwd.pw_dir.is_null() {
                return None;
            }
            let bytes = unsafe { CStr::from_ptr(pwd.pw_dir) }.to_bytes();
            if bytes.is_empty() || bytes.iter().any(|&b| b < 0x20 || b == 0x7f) {
                return None;
            }
            let p = PathBuf::from(OsStr::from_bytes(bytes));
            if reject_unsafe_path_prefix(&p).is_err()
                || !p.is_absolute()
                || p.components().any(|c| matches!(c, Component::ParentDir))
            {
                return None;
            }
            return Some(p);
        }
        if rc == libc::ERANGE && buf_len < 1024 * 1024 {
            buf_len *= 2;
            continue;
        }
        return None;
    }
}

#[cfg(any(unix, test))]
fn desktop_app_local_data_dir_unix_from(
    is_macos: bool,
    xdg_data_home: Option<PathBuf>,
    env_home: Option<PathBuf>,
    passwd_home: Option<PathBuf>,
    temp_dir: PathBuf,
    uid: u32,
) -> PathBuf {
    let home = env_home.or(passwd_home);
    if is_macos {
        if let Some(h) = home {
            return h
                .join("Library")
                .join("Application Support")
                .join("NetworkHelper Desktop");
        }
    } else {
        if let Some(xdg) = xdg_data_home {
            return xdg.join("NetworkHelper Desktop");
        }
        if let Some(h) = home {
            return h.join(".local").join("share").join("NetworkHelper Desktop");
        }
    }
    // Scope any shared-temp fallback by UID so distinct local users never collide.
    temp_dir.join(format!("NetworkHelper Desktop-{}", uid))
}

/// Returns the platform-standard local data directory root for NetworkHelper Desktop:
/// - Windows: `%LOCALAPPDATA%\NetworkHelper Desktop`
/// - macOS:   `$HOME` (or `getpwuid_r`) `/Library/Application Support/NetworkHelper Desktop`
/// - Linux:   `$XDG_DATA_HOME/NetworkHelper Desktop` or `$HOME` (or `getpwuid_r`) `/.local/share/NetworkHelper Desktop`
/// - Unix fallback when home is unavailable: `<temp>/NetworkHelper Desktop-<uid>`
pub fn desktop_app_local_data_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let base = resolve_abs_env_dir("LOCALAPPDATA")
            .or_else(|| resolve_abs_env_dir("APPDATA"))
            .unwrap_or_else(std::env::temp_dir);
        base.join("NetworkHelper Desktop")
    }
    #[cfg(unix)]
    {
        #[allow(clippy::unnecessary_cast)]
        let uid = unsafe { libc::geteuid() as u32 };
        desktop_app_local_data_dir_unix_from(
            cfg!(target_os = "macos"),
            resolve_abs_env_dir("XDG_DATA_HOME"),
            resolve_abs_env_dir("HOME"),
            unix_passwd_home_dir(),
            std::env::temp_dir(),
            uid,
        )
    }
}

/// Resolves the Desktop persistent logs directory for the given elevation state:
/// - Elevated Windows: admin-private `C:\ProgramData\NetworkHelper\desktop-logs`
/// - Standard / Unix:  `<local_data_dir>/NetworkHelper Desktop/logs`
pub(crate) fn desktop_logs_dir_for(elevated_windows: bool) -> PathBuf {
    #[cfg(target_os = "windows")]
    if elevated_windows {
        return networkhelper_service_protocol::default_elevated_desktop_logs_dir();
    }
    let _ = elevated_windows;
    desktop_app_local_data_dir().join("logs")
}

/// Returns the active Desktop persistent logs directory (`C:\ProgramData\NetworkHelper\desktop-logs`
/// when running elevated on Windows; otherwise `<local_data_dir>/NetworkHelper Desktop/logs`).
pub fn desktop_logs_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    let elevated = crate::service_bridge::is_process_elevated();
    #[cfg(not(target_os = "windows"))]
    let elevated = false;
    desktop_logs_dir_for(elevated)
}

#[cfg(target_os = "windows")]
fn is_path_under_elevated_desktop_logs(path: &Path) -> bool {
    let root = networkhelper_service_protocol::default_elevated_desktop_logs_dir();
    let norm = |s: &str| {
        let trimmed = s.strip_prefix(r"\\?\").unwrap_or(s);
        let mut out = trimmed.replace('/', "\\").to_ascii_lowercase();
        while out.ends_with('\\') && out.len() > 3 {
            out.pop();
        }
        out
    };
    let cand = norm(&path.to_string_lossy());
    let base = norm(&root.to_string_lossy());
    cand == base || cand.starts_with(&format!("{}\\", base))
}

/// Returns the user-private directory where exported Core log snapshots are written when
/// Core runs in privileged SYSTEM/root Service Mode (`<desktop_logs_dir>/core-exports`).
pub fn core_exports_dir() -> PathBuf {
    desktop_logs_dir().join("core-exports")
}

/// Returns true when the current Desktop process is running without OS administrator/root
/// privileges (standard `asInvoker` on Windows or non-root UID on Unix).
pub fn is_unprivileged_desktop_process() -> bool {
    #[cfg(target_os = "windows")]
    {
        !crate::service_bridge::is_process_elevated()
    }
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() != 0 }
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        true
    }
}

/// Returns true when `raw_path` points inside the admin-private system Core data directory
/// (`C:\ProgramData\NetworkHelper\core`, `/var/lib/networkhelper-core`, etc.).
pub fn is_path_under_system_core_dir(raw_path: Option<&str>) -> bool {
    let Some(raw) = raw_path.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let sys_dir = networkhelper_service_protocol::default_system_data_dir();
    #[cfg(target_os = "windows")]
    {
        let norm = |s: &str| {
            let trimmed = s.strip_prefix(r"\\?\").unwrap_or(s);
            let mut out = trimmed.replace('/', "\\").to_ascii_lowercase();
            while out.ends_with('\\') && out.len() > 3 {
                out.pop();
            }
            out
        };
        let cand = norm(raw);
        let root = norm(&sys_dir.to_string_lossy());
        cand == root || cand.starts_with(&format!("{}\\", root))
    }
    #[cfg(not(target_os = "windows"))]
    {
        Path::new(raw).starts_with(&sys_dir)
    }
}

/// Returns the isolated per-user fallback Core data directory used on Windows when
/// legacy `%APPDATA%\networkhelper-core` files are locked by an earlier Administrator run.
#[cfg(target_os = "windows")]
pub fn fallback_user_core_data_dir() -> PathBuf {
    desktop_app_local_data_dir().join("core-data")
}

/// Returns the known NetworkHelper-Core data directories across system, env-override, and user locations.
/// When running privileged (elevated on Windows or root on Unix), restricts discovery strictly to the
/// system data directory so ambient user-owned directories are never consulted.
pub fn known_core_data_dirs() -> Vec<PathBuf> {
    let sys_dir = networkhelper_service_protocol::default_system_data_dir();
    if !is_unprivileged_desktop_process() {
        return vec![sys_dir];
    }
    let mut dirs = Vec::new();
    if let Some(env_dir) = resolve_abs_env_dir("NETWORKHELPER_DATA_DIR") {
        dirs.push(env_dir);
    }
    dirs.push(sys_dir);

    #[cfg(target_os = "windows")]
    {
        if let Some(appdata) = resolve_abs_env_dir("APPDATA") {
            dirs.push(appdata.join("networkhelper-core"));
        }
        dirs.push(fallback_user_core_data_dir());
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = resolve_abs_env_dir("HOME") {
            dirs.push(
                home.join("Library")
                    .join("Application Support")
                    .join("networkhelper-core"),
            );
        }
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        if let Some(xdg) = resolve_abs_env_dir("XDG_CONFIG_HOME") {
            dirs.push(xdg.join("networkhelper-core"));
        }
        if let Some(home) = resolve_abs_env_dir("HOME") {
            dirs.push(home.join(".config").join("networkhelper-core"));
        }
    }

    dirs
}

#[cfg(target_os = "windows")]
mod fs_sec {
    pub use networkhelper_service_protocol::fs_util::{
        harden_owner_only_path as harden_owner_only_acl, is_allowed_macos_root_symlink,
        is_reparse_point_if_exists, strip_verbatim_prefix,
        verify_existing_safe_regular_file as verify_existing_regular_non_hardlink_opt,
        verify_no_reparse_ancestors,
    };
    use std::fs::{File, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_APPEND_DATA,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, READ_CONTROL, SYNCHRONIZE, WRITE_DAC, WRITE_OWNER,
    };

    fn harden_owner_only_acl_on_handle(handle: HANDLE, is_dir: bool) {
        if let Some(sddl) =
            networkhelper_service_protocol::fs_util::build_windows_owner_only_sddl(is_dir)
        {
            let _ = networkhelper_service_protocol::win_hardening::apply_sddl_on_handle(
                handle,
                &sddl,
                false,
                "owner-only",
            );
        }
    }

    pub fn open_log_file_append(path: &Path) -> Result<(File, u64), String> {
        verify_no_reparse_ancestors(path)?;
        if is_reparse_point_if_exists(path)? {
            return Err(format!(
                "refusing reparse point log file {}",
                path.display()
            ));
        }

        let admin_private = crate::service_bridge::is_process_elevated()
            && super::is_path_under_elevated_desktop_logs(path);
        let sec_access = if admin_private {
            FILE_APPEND_DATA
                | READ_CONTROL
                | WRITE_DAC
                | WRITE_OWNER
                | FILE_READ_ATTRIBUTES
                | SYNCHRONIZE
        } else {
            FILE_APPEND_DATA | READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES | SYNCHRONIZE
        };

        // Request READ_CONTROL | WRITE_DAC (| WRITE_OWNER when admin-private) on the same handle
        // so SetSecurityInfo succeeds directly on the verified handle with zero TOCTOU.
        let (file, has_write_dac) = match OpenOptions::new()
            .create(true)
            .access_mode(sec_access)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
        {
            Ok(f) => (f, true),
            Err(_) => {
                let f = OpenOptions::new()
                    .create(true)
                    .append(true)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(path)
                    .map_err(|e| format!("open log file {}: {}", path.display(), e))?;
                (f, false)
            }
        };

        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
            return Err(format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!(
                "refusing reparse point log file {}",
                path.display()
            ));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err(format!("refusing directory as log file {}", path.display()));
        }
        if info.nNumberOfLinks > 1 {
            return Err(format!(
                "refusing hardlinked log file {} (links={})",
                path.display(),
                info.nNumberOfLinks
            ));
        }
        let size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
        if admin_private {
            if has_write_dac {
                if networkhelper_service_protocol::win_hardening::apply_admin_private_acl_on_handle(
                    file.as_raw_handle() as HANDLE,
                    false,
                )
                .is_err()
                {
                    let _ = networkhelper_service_protocol::win_hardening::apply_admin_private_acl(
                        path,
                    );
                }
            } else {
                let _ =
                    networkhelper_service_protocol::win_hardening::apply_admin_private_acl(path);
            }
        } else if has_write_dac {
            harden_owner_only_acl_on_handle(file.as_raw_handle() as HANDLE, false);
        }
        Ok((file, size))
    }

    pub fn create_new_private_file(path: &Path) -> Result<File, String> {
        verify_no_reparse_ancestors(path)?;
        if is_reparse_point_if_exists(path)? {
            return Err(format!(
                "refusing reparse point export file {}",
                path.display()
            ));
        }
        let admin_private = crate::service_bridge::is_process_elevated()
            && super::is_path_under_elevated_desktop_logs(path);
        let sec_access = if admin_private {
            windows_sys::Win32::Storage::FileSystem::FILE_WRITE_DATA
                | READ_CONTROL
                | WRITE_DAC
                | WRITE_OWNER
                | FILE_READ_ATTRIBUTES
                | SYNCHRONIZE
        } else {
            windows_sys::Win32::Storage::FileSystem::FILE_WRITE_DATA
                | READ_CONTROL
                | WRITE_DAC
                | FILE_READ_ATTRIBUTES
                | SYNCHRONIZE
        };
        let (file, has_write_dac) = match OpenOptions::new()
            .create_new(true)
            .access_mode(sec_access)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
        {
            Ok(f) => (f, true),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(format!("export file already exists: {}", path.display()));
            }
            Err(_) => {
                let f = OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(path)
                    .map_err(|e| format!("create export file {}: {}", path.display(), e))?;
                (f, false)
            }
        };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
            return Err(format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
            || info.nNumberOfLinks > 1
        {
            return Err(format!(
                "refusing unsafe export file target {}",
                path.display()
            ));
        }
        if admin_private {
            if has_write_dac {
                if networkhelper_service_protocol::win_hardening::apply_admin_private_acl_on_handle(
                    file.as_raw_handle() as HANDLE,
                    false,
                )
                .is_err()
                {
                    let _ = networkhelper_service_protocol::win_hardening::apply_admin_private_acl(
                        path,
                    );
                }
            } else {
                let _ =
                    networkhelper_service_protocol::win_hardening::apply_admin_private_acl(path);
            }
        } else if has_write_dac {
            harden_owner_only_acl_on_handle(file.as_raw_handle() as HANDLE, false);
        }
        Ok(file)
    }
}

#[cfg(unix)]
mod fs_sec {
    pub use networkhelper_service_protocol::fs_util::{
        harden_owner_only_path as harden_owner_only_acl, is_allowed_macos_root_symlink,
        is_reparse_point_if_exists, strip_verbatim_prefix,
        verify_existing_safe_regular_file as verify_existing_regular_non_hardlink_opt,
        verify_no_reparse_ancestors,
    };
    use std::fs::{File, OpenOptions};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;
    use std::path::Path;

    pub fn open_log_file_append(path: &Path) -> Result<(File, u64), String> {
        verify_no_reparse_ancestors(path)?;
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|e| format!("open log file {}: {}", path.display(), e))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("fstat {}: {}", path.display(), e))?;
        if !meta.is_file() {
            return Err(format!("refusing non-regular log file {}", path.display()));
        }
        if meta.nlink() > 1 {
            return Err(format!(
                "refusing hardlinked log file {} (links={})",
                path.display(),
                meta.nlink()
            ));
        }
        unsafe {
            let _ = libc::fchmod(file.as_raw_fd(), 0o600);
        }
        Ok((file, meta.len()))
    }

    pub fn create_new_private_file(path: &Path) -> Result<File, String> {
        verify_no_reparse_ancestors(path)?;
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(|e| format!("create export file {}: {}", path.display(), e))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("fstat {}: {}", path.display(), e))?;
        if !meta.is_file() || meta.nlink() > 1 {
            return Err(format!(
                "refusing unsafe export file target {}",
                path.display()
            ));
        }
        unsafe {
            let _ = libc::fchmod(file.as_raw_fd(), 0o600);
        }
        Ok(file)
    }
}

/// Ensures `dir` exists as a real non-reparse/non-symlink directory with owner-only private ACLs.
pub(crate) fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    ensure_private_log_dir(dir)
}

/// Ensures `dir` exists as a real non-reparse/non-symlink directory without altering ACLs of
/// existing shared user directories such as `Downloads`.
pub(crate) fn ensure_safe_dir_no_acl_change(dir: &Path) -> Result<(), String> {
    reject_unsafe_path_prefix(dir)?;
    if !dir.is_absolute() || dir.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!(
            "refusing non-absolute or traversal directory: {}",
            dir.display()
        ));
    }
    fs_sec::verify_no_reparse_ancestors(dir)?;
    let mut cur = PathBuf::new();
    for comp in dir.components() {
        cur.push(comp);
        if cur.parent().is_none() {
            continue;
        }
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || fs_sec::is_reparse_point_if_exists(&cur)? {
                    if fs_sec::is_allowed_macos_root_symlink(&cur, dir, &meta)
                        && std::fs::metadata(&cur).map(|m| m.is_dir()).unwrap_or(false)
                    {
                        continue;
                    }
                    return Err(format!(
                        "refusing symlink/reparse directory component {}",
                        cur.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!("expected directory at {}", cur.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&cur)
                    .map_err(|ce| format!("create dir {}: {}", cur.display(), ce))?;
            }
            Err(e) => return Err(format!("stat {}: {}", cur.display(), e)),
        }
    }
    Ok(())
}

fn ensure_private_log_dir(dir: &Path) -> Result<(), String> {
    reject_unsafe_path_prefix(dir)?;
    if !dir.is_absolute() || dir.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!(
            "refusing non-absolute or traversal log directory: {}",
            dir.display()
        ));
    }

    #[cfg(target_os = "windows")]
    if crate::service_bridge::is_process_elevated() && is_path_under_elevated_desktop_logs(dir) {
        return networkhelper_service_protocol::win_hardening::ensure_admin_private_dir(dir, true);
    }

    fs_sec::verify_no_reparse_ancestors(dir)?;

    let mut cur = PathBuf::new();
    for comp in dir.components() {
        cur.push(comp);
        if cur.parent().is_none() {
            continue;
        }
        let mut created_now = false;
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || fs_sec::is_reparse_point_if_exists(&cur)? {
                    if fs_sec::is_allowed_macos_root_symlink(&cur, dir, &meta)
                        && std::fs::metadata(&cur).map(|m| m.is_dir()).unwrap_or(false)
                    {
                        continue;
                    }
                    return Err(format!(
                        "refusing symlink/reparse directory component {}",
                        cur.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!("expected directory at {}", cur.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&cur)
                    .map_err(|ce| format!("create dir {}: {}", cur.display(), ce))?;
                created_now = true;
            }
            Err(e) => return Err(format!("stat {}: {}", cur.display(), e)),
        }
        if created_now || cur == dir {
            fs_sec::harden_owner_only_acl(&cur, true);
        }
    }
    Ok(())
}

/// Bounded rotating log file writer rejecting symlinks, reparse points, and hardlinks.
pub struct RotatingLogFile {
    dir: PathBuf,
    file_name: String,
    file_path: PathBuf,
    max_bytes: u64,
    max_backups: usize,
    file: Option<File>,
    current_size: u64,
    last_error: Option<String>,
    rotate_retry_after: Option<Instant>,
}

impl RotatingLogFile {
    pub fn open(
        dir: PathBuf,
        file_name: &str,
        max_bytes: u64,
        max_backups: usize,
    ) -> Result<Self, String> {
        ensure_private_log_dir(&dir)?;
        let file_path = dir.join(file_name);
        let (file, size) = fs_sec::open_log_file_append(&file_path)?;
        Ok(Self {
            dir,
            file_name: file_name.to_string(),
            file_path,
            max_bytes: max_bytes.max(1024),
            max_backups: max_backups.min(20),
            file: Some(file),
            current_size: size,
            last_error: None,
            rotate_retry_after: None,
        })
    }

    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    pub fn current_size(&self) -> u64 {
        self.current_size
    }

    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    fn backup_path(&self, idx: usize) -> PathBuf {
        self.dir.join(format!("{}.{}", self.file_name, idx))
    }

    fn staging_path(&self) -> PathBuf {
        self.dir.join(format!("{}.rotating", self.file_name))
    }

    /// Validates a backup/rotation file slot without following symlinks (`symlink_metadata`),
    /// rejecting symlinks, reparse points, directories, and hardlinks (`nNumberOfLinks > 1` / `nlink > 1`).
    /// Returns `Ok(true)` if the slot exists as a safe regular file, `Ok(false)` if absent.
    fn verify_safe_backup_slot(path: &Path) -> Result<bool, String> {
        fs_sec::verify_existing_regular_non_hardlink_opt(path)
    }

    fn rotate(&mut self) -> Result<(), String> {
        // Re-verify ancestor chain against runtime junction/symlink swaps before renaming.
        fs_sec::verify_no_reparse_ancestors(&self.file_path)?;

        // Close active handle before renaming on Windows.
        self.file = None;

        if self.max_backups == 0 {
            if Self::verify_safe_backup_slot(&self.file_path)? {
                std::fs::remove_file(&self.file_path)
                    .map_err(|e| format!("remove {}: {}", self.file_path.display(), e))?;
            }
        } else {
            // Stage active log FIRST so a transient lock never destroys existing `.1..N` backups.
            let staging = self.staging_path();
            if Self::verify_safe_backup_slot(&staging)? {
                let _ = std::fs::remove_file(&staging);
            }
            let staged = if Self::verify_safe_backup_slot(&self.file_path)? {
                std::fs::rename(&self.file_path, &staging).map_err(|e| {
                    format!(
                        "rotate {} -> {}: {}",
                        self.file_path.display(),
                        staging.display(),
                        e
                    )
                })?;
                true
            } else {
                false
            };

            if staged {
                let oldest = self.backup_path(self.max_backups);
                if Self::verify_safe_backup_slot(&oldest)? {
                    let _ = std::fs::remove_file(&oldest);
                }

                for idx in (1..self.max_backups).rev() {
                    let src = self.backup_path(idx);
                    let dst = self.backup_path(idx + 1);
                    if Self::verify_safe_backup_slot(&src)? {
                        if Self::verify_safe_backup_slot(&dst)? {
                            let _ = std::fs::remove_file(&dst);
                        }
                        std::fs::rename(&src, &dst).map_err(|e| {
                            format!("rotate {} -> {}: {}", src.display(), dst.display(), e)
                        })?;
                    }
                }

                let first_backup = self.backup_path(1);
                if Self::verify_safe_backup_slot(&first_backup)? {
                    let _ = std::fs::remove_file(&first_backup);
                }
                std::fs::rename(&staging, &first_backup).map_err(|e| {
                    format!(
                        "rotate {} -> {}: {}",
                        staging.display(),
                        first_backup.display(),
                        e
                    )
                })?;
            }
        }

        let (file, size) = fs_sec::open_log_file_append(&self.file_path)?;
        self.file = Some(file);
        self.current_size = size;
        Ok(())
    }

    pub fn write_line(&mut self, line: &str) -> Result<(), String> {
        let bytes = line.as_bytes();
        let can_rotate = self
            .rotate_retry_after
            .map(|until| Instant::now() >= until)
            .unwrap_or(true);
        if self.current_size > 0
            && self.current_size.saturating_add(bytes.len() as u64) > self.max_bytes
            && can_rotate
        {
            if let Err(err) = self.rotate() {
                self.last_error = Some(err.clone());
                self.rotate_retry_after = Some(Instant::now() + ROTATE_FAILURE_COOLDOWN);
                // Reopen active file and keep appending during cooldown instead of hammering rename per event.
                if self.file.is_none() {
                    if let Ok((f, sz)) = fs_sec::open_log_file_append(&self.file_path) {
                        self.file = Some(f);
                        self.current_size = sz;
                    } else {
                        return Err(err);
                    }
                }
            } else {
                self.rotate_retry_after = None;
                self.last_error = None;
            }
        }
        if self.file.is_none() {
            match fs_sec::open_log_file_append(&self.file_path) {
                Ok((f, sz)) => {
                    self.file = Some(f);
                    self.current_size = sz;
                }
                Err(err) => {
                    self.last_error = Some(err.clone());
                    return Err(err);
                }
            }
        }
        if let Some(ref mut f) = self.file {
            if let Err(e) = f.write_all(bytes).and_then(|_| f.flush()) {
                let msg = format!("write {}: {}", self.file_path.display(), e);
                self.last_error = Some(msg.clone());
                return Err(msg);
            }
            self.current_size = self.current_size.saturating_add(bytes.len() as u64);
            if self.rotate_retry_after.is_none() {
                self.last_error = None;
            }
        }
        Ok(())
    }
}

/// Bounded in-memory log ring paired with optional rotating disk persistence.
pub struct DesktopLogStore {
    cap: usize,
    seq: u64,
    entries: VecDeque<DesktopLogEntry>,
    sink: Option<RotatingLogFile>,
    init_error: Option<String>,
}

impl DesktopLogStore {
    pub fn new(cap: usize, sink: Option<RotatingLogFile>, init_error: Option<String>) -> Self {
        Self {
            cap: cap.max(1),
            seq: 0,
            entries: VecDeque::with_capacity(cap.max(1)),
            sink,
            init_error,
        }
    }

    pub fn record(
        &mut self,
        level: &str,
        component: &str,
        message: &str,
        fields: Option<Map<String, Value>>,
    ) -> DesktopLogEntry {
        self.seq = self.seq.saturating_add(1);
        let scrubbed_msg = scrub_secrets(message);
        let scrubbed_fields = fields.and_then(|map| {
            if map.is_empty() {
                None
            } else {
                let mut clean = Map::new();
                for (k, v) in map {
                    let clean_v = if is_sensitive_field_key(&k) {
                        Value::String("[REDACTED]".to_string())
                    } else {
                        match v {
                            Value::String(s) => Value::String(scrub_secrets(&s)),
                            other => other,
                        }
                    };
                    clean.insert(k, clean_v);
                }
                Some(clean)
            }
        });

        let entry = DesktopLogEntry {
            seq: self.seq,
            timestamp: format_utc_timestamp(SystemTime::now()),
            level: level.to_string(),
            component: component.to_string(),
            message: scrubbed_msg,
            fields: scrubbed_fields,
        };

        if self.entries.len() >= self.cap {
            self.entries.pop_front();
        }
        self.entries.push_back(entry.clone());

        if let Some(ref mut sink) = self.sink {
            let line = format_log_line(&entry);
            let _ = sink.write_line(&line);
        }

        entry
    }

    pub fn snapshot(&self) -> DesktopLogsSnapshot {
        let (file_path, file_size, sink_err) = match &self.sink {
            Some(s) => (
                Some(s.file_path().to_string_lossy().to_string()),
                s.current_size(),
                s.last_error().map(|e| e.to_string()),
            ),
            None => (None, 0, None),
        };
        DesktopLogsSnapshot {
            entries: self.entries.iter().cloned().collect(),
            file_path,
            file_size,
            ring_count: self.entries.len(),
            ring_cap: self.cap,
            last_error: sink_err.or_else(|| self.init_error.clone()),
            dropped_count: 0,
        }
    }
}

enum LogWriteMsg {
    Line(String),
    Flush(SyncSender<()>),
}

struct AsyncLogWriterStats {
    file_path: Option<String>,
    file_size: AtomicU64,
    pending_dropped: AtomicU64,
    total_dropped: AtomicU64,
    last_error: Mutex<Option<String>>,
}

struct AsyncLogWriter {
    tx: SyncSender<LogWriteMsg>,
    stats: Arc<AsyncLogWriterStats>,
}

impl AsyncLogWriter {
    fn spawn(
        cap: usize,
        mut sink: Option<RotatingLogFile>,
        init_error: Option<String>,
        write_stderr: bool,
    ) -> Self {
        let (file_path, initial_size) = match &sink {
            Some(s) => (
                Some(s.file_path().to_string_lossy().to_string()),
                s.current_size(),
            ),
            None => (None, 0),
        };
        let stats = Arc::new(AsyncLogWriterStats {
            file_path,
            file_size: AtomicU64::new(initial_size),
            pending_dropped: AtomicU64::new(0),
            total_dropped: AtomicU64::new(0),
            last_error: Mutex::new(init_error),
        });
        let (tx, rx) = mpsc::sync_channel::<LogWriteMsg>(cap.max(1));
        let worker_stats = Arc::clone(&stats);
        let spawn_res = std::thread::Builder::new()
            .name("nh-desktop-log-writer".into())
            .spawn(move || {
                while let Ok(msg) = rx.recv() {
                    let dropped = worker_stats.pending_dropped.swap(0, Ordering::Relaxed);
                    if dropped > 0 {
                        let notice = format!(
                            "{} [WARN] logging: dropped {} log line(s) because disk writer queue was full\n",
                            format_utc_timestamp(SystemTime::now()),
                            dropped
                        );
                        if write_stderr {
                            let _ = std::io::stderr().write_all(notice.as_bytes());
                        }
                        if let Some(ref mut s) = sink {
                            let _ = s.write_line(&notice);
                            worker_stats
                                .file_size
                                .store(s.current_size(), Ordering::Relaxed);
                        }
                    }
                    match msg {
                        LogWriteMsg::Line(line) => {
                            if write_stderr {
                                // Emit ONLY the scrubbed, CRLF/ANSI-escaped line to stderr.
                                let _ = std::io::stderr().write_all(line.as_bytes());
                            }
                            if let Some(ref mut s) = sink {
                                let res = s.write_line(&line);
                                worker_stats
                                    .file_size
                                    .store(s.current_size(), Ordering::Relaxed);
                                if let Ok(mut err_guard) = worker_stats.last_error.lock() {
                                    *err_guard = res
                                        .err()
                                        .or_else(|| s.last_error().map(|e| e.to_string()));
                                }
                            }
                        }
                        LogWriteMsg::Flush(ack) => {
                            let _ = ack.try_send(());
                        }
                    }
                }
            });
        if let Err(err) = spawn_res {
            if let Ok(mut err_guard) = stats.last_error.lock() {
                *err_guard = Some(format!(
                    "failed to spawn desktop log writer thread: {}",
                    err
                ));
            }
        }
        Self { tx, stats }
    }

    fn enqueue(&self, line: String) {
        if let Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) =
            self.tx.try_send(LogWriteMsg::Line(line))
        {
            self.stats.pending_dropped.fetch_add(1, Ordering::Relaxed);
            self.stats.total_dropped.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn flush(&self, timeout: Duration) {
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        if self.tx.try_send(LogWriteMsg::Flush(ack_tx)).is_ok() {
            let _ = ack_rx.recv_timeout(timeout);
        }
    }

    fn snapshot_meta(&self) -> (Option<String>, u64, Option<String>, u64) {
        let last_error = self
            .stats
            .last_error
            .lock()
            .map(|g| g.clone())
            .unwrap_or(None);
        (
            self.stats.file_path.clone(),
            self.stats.file_size.load(Ordering::Relaxed),
            last_error,
            self.stats.total_dropped.load(Ordering::Relaxed),
        )
    }
}

fn format_log_line(entry: &DesktopLogEntry) -> String {
    let mut line = format!(
        "{} [{}] {}: {}",
        entry.timestamp,
        sanitize_log_text(&entry.level.to_ascii_uppercase()),
        sanitize_log_text(&entry.component),
        sanitize_log_text(&entry.message)
    );
    if let Some(ref fields) = entry.fields {
        for (k, v) in fields {
            let rendered = match v {
                Value::String(s) => sanitize_log_text(s),
                other => sanitize_log_text(&other.to_string()),
            };
            let _ = write!(&mut line, " {}={}", sanitize_log_text(k), rendered);
        }
    }
    line.push('\n');
    line
}

static GLOBAL_STORE: OnceLock<Mutex<DesktopLogStore>> = OnceLock::new();
static GLOBAL_WRITER: OnceLock<AsyncLogWriter> = OnceLock::new();
static RELOAD_HANDLE: OnceLock<reload::Handle<EnvFilter, Registry>> = OnceLock::new();

fn global_store() -> &'static Mutex<DesktopLogStore> {
    GLOBAL_STORE.get_or_init(|| Mutex::new(DesktopLogStore::new(DESKTOP_LOG_RING_CAP, None, None)))
}

fn global_writer() -> &'static AsyncLogWriter {
    GLOBAL_WRITER.get_or_init(|| {
        let dir = desktop_logs_dir();
        match RotatingLogFile::open(
            dir,
            DESKTOP_LOG_FILE_NAME,
            DESKTOP_LOG_MAX_BYTES,
            DESKTOP_LOG_MAX_BACKUPS,
        ) {
            Ok(sink) => AsyncLogWriter::spawn(DESKTOP_LOG_CHANNEL_CAP, Some(sink), None, true),
            Err(err) => AsyncLogWriter::spawn(DESKTOP_LOG_CHANNEL_CAP, None, Some(err), true),
        }
    })
}

/// Best-effort flush of queued desktop log lines before process exit.
#[allow(dead_code)]
pub fn flush_desktop_logs() {
    if let Some(writer) = GLOBAL_WRITER.get() {
        writer.flush(Duration::from_millis(500));
    }
}

/// Normalizes a desktop log level to `"debug"`, `"info"`, `"warn"`, or `"error"`.
pub fn normalize_log_level(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "debug" => Ok("debug"),
        "info" => Ok("info"),
        "warn" | "warning" => Ok("warn"),
        "error" => Ok("error"),
        other => Err(format!(
            "unsupported log level '{}' (expected debug, info, warn, or error)",
            other
        )),
    }
}

/// Returns the current Desktop in-memory log ring and rotating log file metadata.
pub fn desktop_logs_snapshot() -> DesktopLogsSnapshot {
    let mut snap = match global_store().lock() {
        Ok(guard) => guard.snapshot(),
        Err(poisoned) => poisoned.into_inner().snapshot(),
    };
    let (file_path, file_size, last_error, dropped_count) = global_writer().snapshot_meta();
    snap.file_path = file_path;
    snap.file_size = file_size;
    snap.last_error = last_error;
    snap.dropped_count = dropped_count;
    snap
}

struct EventFieldVisitor {
    message: Option<String>,
    fields: Map<String, Value>,
}

impl EventFieldVisitor {
    fn new() -> Self {
        Self {
            message: None,
            fields: Map::new(),
        }
    }
}

impl Visit for EventFieldVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = Some(value.to_string());
        } else {
            self.fields
                .insert(field.name().to_string(), Value::String(value.to_string()));
        }
    }

    fn record_bool(&mut self, field: &Field, value: bool) {
        self.fields
            .insert(field.name().to_string(), Value::Bool(value));
    }

    fn record_i64(&mut self, field: &Field, value: i64) {
        self.fields
            .insert(field.name().to_string(), Value::Number(value.into()));
    }

    fn record_u64(&mut self, field: &Field, value: u64) {
        self.fields
            .insert(field.name().to_string(), Value::Number(value.into()));
    }

    fn record_f64(&mut self, field: &Field, value: f64) {
        if let Some(num) = serde_json::Number::from_f64(value) {
            self.fields
                .insert(field.name().to_string(), Value::Number(num));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let rendered = format!("{:?}", value);
        if field.name() == "message" {
            self.message = Some(rendered);
        } else {
            self.fields
                .insert(field.name().to_string(), Value::String(rendered));
        }
    }
}

fn normalize_component(target: &str) -> String {
    let trimmed = target.trim();
    if let Some(rest) = trimmed.strip_prefix("networkhelper_desktop_lib::") {
        return rest.to_string();
    }
    if let Some(rest) = trimmed.strip_prefix("networkhelper_desktop::") {
        return rest.to_string();
    }
    if trimmed.is_empty() {
        "desktop".to_string()
    } else {
        trimmed.to_string()
    }
}

fn map_level(level: &Level) -> &'static str {
    match *level {
        Level::ERROR => "error",
        Level::WARN => "warn",
        Level::INFO => "info",
        Level::DEBUG | Level::TRACE => "debug",
    }
}

struct DesktopLogLayer;

impl<S: Subscriber> Layer<S> for DesktopLogLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let mut visitor = EventFieldVisitor::new();
        event.record(&mut visitor);

        let meta = event.metadata();
        let level = map_level(meta.level());
        let component = normalize_component(meta.target());
        let message = visitor.message.unwrap_or_default();
        let fields = if visitor.fields.is_empty() {
            None
        } else {
            Some(visitor.fields)
        };

        let formatted_line = match global_store().lock() {
            Ok(mut guard) => {
                let entry = guard.record(level, &component, &message, fields);
                format_log_line(&entry)
            }
            Err(_) => return,
        };
        // Offload stderr and rotating disk persistence to the bounded background writer thread
        // so slow disk I/O or rotation never blocks Tokio workers.
        global_writer().enqueue(formatted_line);
    }
}

/// Initializes Desktop tracing with a reloadable log-level filter, in-memory ring, and
/// background-threaded rotating file + scrubbed stderr sink.
pub fn init_desktop_logging_with_level(default_level: &str) {
    // Eagerly initialize the ring and rotating writer so startup events are persisted immediately.
    let _ = global_store();
    let _ = global_writer();

    let fallback = normalize_log_level(default_level).unwrap_or("info");
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(fallback));
    let (reload_layer, handle) = reload::Layer::new(filter);
    let _ = RELOAD_HANDLE.set(handle);
    let _ = tracing_subscriber::registry()
        .with(reload_layer)
        .with(DesktopLogLayer)
        .try_init();
}

/// Updates the active Desktop tracing log level at runtime.
pub fn set_desktop_log_level(level: &str) -> Result<String, String> {
    let normalized = normalize_log_level(level)?;
    let filter = EnvFilter::try_new(normalized)
        .map_err(|e| format!("invalid log filter '{}': {}", normalized, e))?;
    if let Some(handle) = RELOAD_HANDLE.get() {
        handle
            .reload(filter)
            .map_err(|e| format!("failed to reload desktop log level: {}", e))?;
    }
    Ok(normalized.to_string())
}

fn is_forbidden_os_system_dir(path: &Path) -> bool {
    let norm = path.to_string_lossy().to_ascii_lowercase();
    #[cfg(target_os = "windows")]
    {
        let stripped = norm.strip_prefix(r"\\?\").unwrap_or(&norm);
        stripped.contains(r"\windows\")
            || stripped.ends_with(r"\windows")
            || stripped.contains(r"\system32")
    }
    #[cfg(not(target_os = "windows"))]
    {
        norm == "/"
            || norm.starts_with("/etc")
            || norm.starts_with("/usr")
            || norm.starts_with("/bin")
            || norm.starts_with("/sbin")
            || norm.starts_with("/system")
            || norm.starts_with("/var/log")
    }
}

/// Strictly validates a candidate log directory before opening it in the OS file manager:
/// - Must reject Windows UNC / DeviceNS prefixes BEFORE touching the filesystem
/// - Must be absolute, contain no `..` traversal or control characters
/// - Must exist, be a real directory, and NOT be a symlink or Windows reparse point (including ancestors)
/// - When `require_known_root == true`: MUST be either an exact match for one of `known_roots`
///   (supporting `<dataDir>` fallback when `fileEnabled: false` and `<dataDir>/logs` does not exist yet)
///   OR a `/logs` subdirectory inside one of `known_roots`.
pub fn validate_known_logs_dir(
    candidate: &Path,
    known_roots: &[PathBuf],
    require_known_root: bool,
) -> Result<PathBuf, String> {
    reject_unsafe_path_prefix(candidate)?;
    if !candidate.is_absolute() {
        return Err(format!(
            "refusing non-absolute log directory: {}",
            candidate.display()
        ));
    }
    if candidate
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(format!(
            "refusing traversal in log directory: {}",
            candidate.display()
        ));
    }

    fs_sec::verify_no_reparse_ancestors(candidate)?;
    if fs_sec::is_reparse_point_if_exists(candidate)? {
        return Err(format!(
            "refusing reparse point log directory: {}",
            candidate.display()
        ));
    }

    let meta = std::fs::symlink_metadata(candidate)
        .map_err(|e| format!("log directory unavailable ({}): {}", candidate.display(), e))?;
    if meta.file_type().is_symlink() {
        return Err(format!(
            "refusing symlink log directory: {}",
            candidate.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!(
            "log path is not a directory: {}",
            candidate.display()
        ));
    }

    let canon = candidate
        .canonicalize()
        .map_err(|e| format!("canonicalize log directory {}: {}", candidate.display(), e))?;

    let mut in_known_root = false;
    let mut is_exact_known_root = false;
    for root in known_roots {
        if let Ok(canon_root) = root.canonicalize() {
            if canon == canon_root {
                in_known_root = true;
                is_exact_known_root = true;
                break;
            }
            if canon.starts_with(&canon_root) {
                in_known_root = true;
            }
        }
    }

    let leaf_is_logs = canon
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| s.eq_ignore_ascii_case("logs"))
        .unwrap_or(false);

    if require_known_root {
        if !in_known_root || (!leaf_is_logs && !is_exact_known_root) {
            return Err(format!(
                "refusing log directory outside known logs root: {}",
                canon.display()
            ));
        }
    } else if !in_known_root && (!leaf_is_logs || is_forbidden_os_system_dir(&canon)) {
        return Err(format!(
            "refusing untrusted log directory: {}",
            canon.display()
        ));
    }

    Ok(fs_sec::strip_verbatim_prefix(&canon))
}

fn is_existing_safe_dir(path: &Path) -> bool {
    if reject_unsafe_path_prefix(path).is_err() {
        return false;
    }
    if fs_sec::verify_no_reparse_ancestors(path).is_err() {
        return false;
    }
    if fs_sec::is_reparse_point_if_exists(path).unwrap_or(true) {
        return false;
    }
    std::fs::symlink_metadata(path)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false)
}

fn resolve_core_logs_candidate_in(core_log_path: Option<&str>, known_roots: &[PathBuf]) -> PathBuf {
    if let Some(raw) = core_log_path.map(str::trim).filter(|s| !s.is_empty()) {
        let p = Path::new(raw);
        // Validate prefix BEFORE any filesystem check so a crafted UNC path never triggers SMB.
        if reject_unsafe_path_prefix(p).is_ok() {
            if let Some(parent) = p.parent() {
                if !parent.as_os_str().is_empty() {
                    if is_existing_safe_dir(parent) {
                        return parent.to_path_buf();
                    }
                    // When `fileEnabled: false` and `<dataDir>/logs` has never been created,
                    // fall back cleanly to `<dataDir>` if it exists.
                    let parent_is_logs = parent
                        .file_name()
                        .and_then(|n| n.to_str())
                        .map(|s| s.eq_ignore_ascii_case("logs"))
                        .unwrap_or(false);
                    if parent_is_logs {
                        if let Some(data_dir) = parent.parent() {
                            if is_existing_safe_dir(data_dir) {
                                return data_dir.to_path_buf();
                            }
                        }
                    }
                    return parent.to_path_buf();
                }
            }
        } else {
            // Preserve the unsafe path so `validate_known_logs_dir` rejects it explicitly with an error.
            return p.parent().unwrap_or(p).to_path_buf();
        }
    }
    for root in known_roots {
        let cand = root.join("logs");
        if is_existing_safe_dir(&cand) {
            return cand;
        }
    }
    for root in known_roots {
        if is_existing_safe_dir(root) {
            return root.clone();
        }
    }
    networkhelper_service_protocol::default_system_data_dir().join("logs")
}

/// Strictly validates and opens ONLY the known `"core"` or `"desktop"` logs directory in the OS file manager.
pub fn open_known_logs_dir(target: &str, core_log_path: Option<&str>) -> Result<String, String> {
    let dir = match target.trim().to_ascii_lowercase().as_str() {
        "desktop" => {
            let dir = desktop_logs_dir();
            ensure_private_log_dir(&dir)?;
            let known_roots = vec![dir.clone()];
            validate_known_logs_dir(&dir, &known_roots, true)?
        }
        "core" => {
            let known_roots = known_core_data_dirs();
            let cand = resolve_core_logs_candidate_in(core_log_path, &known_roots);
            let validated = validate_known_logs_dir(&cand, &known_roots, true)?;
            // Verify directory readability BEFORE spawning the OS file manager so non-elevated
            // Windows processes never launch Explorer on an admin-private folder (which triggers
            // Explorer's UAC permanent DACL-weakening prompt).
            std::fs::read_dir(&validated).map_err(|e| {
                format!(
                    "core log directory is not readable ({}): {}",
                    validated.display(),
                    e
                )
            })?;
            validated
        }
        other => {
            return Err(format!(
                "unsupported logs folder scope '{}' (expected 'core' or 'desktop')",
                other
            ));
        }
    };

    spawn_file_manager(&dir)?;
    Ok(dir.to_string_lossy().to_string())
}

/// Formats Core's `/api/v1/logs` JSON payload into a scrubbed, CRLF/ANSI-safe plain-text log snapshot.
pub fn format_core_logs_export(logs_payload: &Value, exported_at: &str) -> String {
    let entries: &[Value] = logs_payload
        .get("entries")
        .and_then(|v| v.as_array())
        .or_else(|| logs_payload.as_array())
        .map(Vec::as_slice)
        .unwrap_or(&[]);

    let mut out = String::with_capacity(entries.len().saturating_mul(120) + 128);
    let _ = writeln!(
        &mut out,
        "# NetworkHelper-Core log snapshot exported at {} ({} entries)",
        sanitize_log_text(exported_at),
        entries.len()
    );
    for entry in entries {
        let ts = entry
            .get("timestamp")
            .or_else(|| entry.get("ts"))
            .and_then(|v| v.as_str())
            .unwrap_or("-");
        let level = entry
            .get("level")
            .and_then(|v| v.as_str())
            .unwrap_or("info");
        let component = entry
            .get("component")
            .and_then(|v| v.as_str())
            .unwrap_or("core");
        let message = entry.get("message").and_then(|v| v.as_str()).unwrap_or("");

        let _ = write!(
            &mut out,
            "{} [{}] {}: {}",
            sanitize_log_text(ts),
            sanitize_log_text(&level.to_ascii_uppercase()),
            sanitize_log_text(component),
            sanitize_log_text(&scrub_secrets(message))
        );
        if let Some(fields) = entry.get("fields").and_then(|v| v.as_object()) {
            for (k, v) in fields {
                let rendered = if is_sensitive_field_key(k) {
                    "[REDACTED]".to_string()
                } else {
                    match v {
                        Value::String(s) => sanitize_log_text(&scrub_secrets(s)),
                        other => sanitize_log_text(&scrub_secrets(&other.to_string())),
                    }
                };
                let _ = write!(&mut out, " {}={}", sanitize_log_text(k), rendered);
            }
        }
        out.push('\n');
    }
    out
}

/// Parses a `core-logs-<stamp>[-<seq>].log` filename into a chronological `(stamp, seq)` sort key
/// so `core-logs-<stamp>.log` (`seq = 0`) sorts older than `core-logs-<stamp>-1.log` (`seq = 1`)
/// and multi-digit sequences (`-10` > `-2`) sort numerically.
fn core_export_sort_key(name: &str) -> (&str, u32) {
    let body = name
        .strip_prefix("core-logs-")
        .and_then(|s| s.strip_suffix(".log"))
        .unwrap_or(name);
    if let Some((stamp, seq_str)) = body.rsplit_once('-') {
        if stamp.ends_with('Z') {
            if let Ok(seq) = seq_str.parse::<u32>() {
                return (stamp, seq);
            }
        }
    }
    (body, 0)
}

/// Safely writes a Core log snapshot into `dir/core-logs-<utc>.log` using private non-reparse,
/// non-hardlink file creation and retains only the latest `max_keep` snapshot files.
pub fn export_core_logs_snapshot_to(
    dir: &Path,
    logs_payload: &Value,
    max_keep: usize,
) -> Result<PathBuf, String> {
    ensure_private_log_dir(dir)?;
    fs_sec::verify_no_reparse_ancestors(dir)?;
    if fs_sec::is_reparse_point_if_exists(dir)? {
        return Err(format!(
            "refusing reparse point export directory: {}",
            dir.display()
        ));
    }

    let now = SystemTime::now();
    let exported_at = format_utc_timestamp(now);
    let stamp = format_utc_compact_stamp(now);
    let content = format_core_logs_export(logs_payload, &exported_at);

    // Pick a monotonically increasing sequence within the same UTC second so a newly written
    // snapshot never reuses an already-pruned lower slot and never gets pruned itself.
    let mut start_seq: u32 = 0;
    if let Ok(read_dir) = std::fs::read_dir(dir) {
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("core-logs-") && name.ends_with(".log") {
                let (existing_stamp, existing_seq) = core_export_sort_key(&name);
                if existing_stamp == stamp {
                    start_seq = start_seq.max(existing_seq.saturating_add(1));
                }
            }
        }
    }

    let mut created_path: Option<PathBuf> = None;
    let mut created_file: Option<File> = None;
    for offset in 0..16u32 {
        let seq = start_seq.saturating_add(offset);
        let name = if seq == 0 {
            format!("core-logs-{}.log", stamp)
        } else {
            format!("core-logs-{}-{}.log", stamp, seq)
        };
        let candidate = dir.join(name);
        match fs_sec::create_new_private_file(&candidate) {
            Ok(f) => {
                created_path = Some(candidate);
                created_file = Some(f);
                break;
            }
            Err(_) if offset + 1 < 16 && candidate.exists() => continue,
            Err(e) => return Err(e),
        }
    }

    let (file_path, mut file) = match (created_path, created_file) {
        (Some(p), Some(f)) => (p, f),
        _ => return Err("failed to allocate unique core log export filename".into()),
    };

    file.write_all(content.as_bytes())
        .and_then(|_| file.flush())
        .map_err(|e| format!("write core log export {}: {}", file_path.display(), e))?;
    drop(file);

    // Prune older exports, keeping only the latest `max_keep` safe regular snapshot files.
    let keep = max_keep.max(1);
    if let Ok(read_dir) = std::fs::read_dir(dir) {
        let mut exports: Vec<(String, PathBuf)> = Vec::new();
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with("core-logs-") && name.ends_with(".log") {
                exports.push((name, entry.path()));
            }
        }
        // Sort newest first by `(UTC stamp, numeric suffix)`.
        exports.sort_by(|a, b| core_export_sort_key(&b.0).cmp(&core_export_sort_key(&a.0)));
        for (_name, old_path) in exports.into_iter().skip(keep) {
            if old_path == file_path {
                continue;
            }
            if RotatingLogFile::verify_safe_backup_slot(&old_path).unwrap_or(false) {
                let _ = std::fs::remove_file(&old_path);
            }
        }
    }

    Ok(file_path)
}

/// Writes Core's recent logs into user-private `<desktop_logs_dir>/core-exports/core-logs-<utc>.log`
/// (keeping the latest 5 exports) and opens `<desktop_logs_dir>/core-exports` in the OS file manager.
pub fn export_and_open_core_logs_snapshot(logs_payload: &Value) -> Result<String, String> {
    let exports_dir = core_exports_dir();
    let _ = export_core_logs_snapshot_to(&exports_dir, logs_payload, MAX_CORE_LOG_EXPORTS)?;

    reject_unsafe_path_prefix(&exports_dir)?;
    fs_sec::verify_no_reparse_ancestors(&exports_dir)?;
    if fs_sec::is_reparse_point_if_exists(&exports_dir)? {
        return Err(format!(
            "refusing reparse point export directory: {}",
            exports_dir.display()
        ));
    }
    let meta = std::fs::symlink_metadata(&exports_dir)
        .map_err(|e| format!("stat export dir {}: {}", exports_dir.display(), e))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err(format!(
            "refusing non-directory export target: {}",
            exports_dir.display()
        ));
    }
    let canon = exports_dir
        .canonicalize()
        .map_err(|e| format!("canonicalize export dir {}: {}", exports_dir.display(), e))?;
    let clean = fs_sec::strip_verbatim_prefix(&canon);
    spawn_file_manager(&clean)?;
    Ok(clean.to_string_lossy().to_string())
}

#[cfg(any(target_os = "windows", test))]
fn resolve_windows_explorer_path_from(system_root: Option<&std::ffi::OsStr>) -> PathBuf {
    if let Some(raw) = system_root {
        let trimmed = raw.to_string_lossy();
        let trimmed = trimmed.trim();
        if !trimmed.is_empty() && !trimmed.chars().any(|c| c.is_control()) {
            let root = PathBuf::from(trimmed);
            let is_win_abs = root.is_absolute()
                || (trimmed.len() >= 3
                    && trimmed.as_bytes()[0].is_ascii_alphabetic()
                    && trimmed.as_bytes()[1] == b':'
                    && matches!(trimmed.as_bytes()[2], b'\\' | b'/'));
            let has_parent = root.components().any(|c| matches!(c, Component::ParentDir))
                || trimmed.split(['\\', '/']).any(|seg| seg == "..");
            let safe_prefix = !trimmed.starts_with(r"\\") && !trimmed.starts_with("//");
            if is_win_abs && !has_parent && safe_prefix {
                #[cfg(target_os = "windows")]
                let prefix_ok = reject_unsafe_path_prefix(&root).is_ok();
                #[cfg(not(target_os = "windows"))]
                let prefix_ok = true;
                if prefix_ok {
                    return PathBuf::from(format!(
                        r"{}\explorer.exe",
                        trimmed.trim_end_matches(['\\', '/'])
                    ));
                }
            }
        }
    }
    PathBuf::from(r"C:\Windows\explorer.exe")
}

#[cfg(target_os = "windows")]
fn query_windows_directory() -> Option<std::ffi::OsString> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetWindowsDirectoryW;

    let mut buf = vec![0u16; 512];
    let len = unsafe { GetWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len > 0 && len < buf.len() {
        Some(OsString::from_wide(&buf[..len]))
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn resolve_windows_explorer_path() -> PathBuf {
    let win_dir = query_windows_directory();
    let candidate = resolve_windows_explorer_path_from(win_dir.as_deref());
    if fs_sec::verify_no_reparse_ancestors(&candidate).is_err()
        || fs_sec::is_reparse_point_if_exists(&candidate).unwrap_or(true)
    {
        return PathBuf::from(r"C:\Windows\explorer.exe");
    }
    if std::fs::symlink_metadata(&candidate)
        .map(|m| !m.file_type().is_symlink() && m.is_file())
        .unwrap_or(false)
    {
        candidate
    } else {
        PathBuf::from(r"C:\Windows\explorer.exe")
    }
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
pub(crate) fn resolve_linux_xdg_open_bin() -> &'static str {
    if Path::new("/usr/bin/xdg-open").is_file() {
        "/usr/bin/xdg-open"
    } else if Path::new("/bin/xdg-open").is_file() {
        "/bin/xdg-open"
    } else {
        "xdg-open"
    }
}

fn spawn_file_manager(dir: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new(resolve_windows_explorer_path());
        c.arg(dir);
        c
    };

    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = Command::new("/usr/bin/open");
        c.arg(dir);
        c
    };

    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let mut cmd = {
        let mut c = Command::new(resolve_linux_xdg_open_bin());
        c.arg(dir);
        c
    };

    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("failed to open logs directory {}: {}", dir.display(), e))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_test_dir(tag: &str) -> PathBuf {
        let id = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "nh-desktop-log-test-{}-{}-{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn scrub_secrets_redacts_bearer_basic_json_debug_kv_without_corrupting_normal_logs() {
        assert_eq!(
            scrub_secrets("Authorization: Bearer s3cr3t-tok.en_123 failed"),
            "Authorization: Bearer [REDACTED] failed"
        );
        assert_eq!(
            scrub_secrets("header=\"bearer abcDEF+/=123\", ok=true"),
            "header=\"bearer [REDACTED]\", ok=true"
        );
        assert_eq!(
            scrub_secrets("Authorization: Basic dXNlcjpwYXNz ok"),
            "Authorization: Basic [REDACTED] ok"
        );
        assert_eq!(
            scrub_secrets(r#"{"secret":"topsecret123","secretConfigured":true}"#),
            r#"{"secret":"[REDACTED]","secretConfigured":true}"#
        );
        assert_eq!(
            scrub_secrets(r#"debug="{\"secret\":\"escaped-secret-99\",\"token\":\"t-1\"}""#),
            r#"debug="{\"secret\":\"[REDACTED]\",\"token\":\"[REDACTED]\"}""#
        );
        assert_eq!(
            scrub_secrets("Endpoint { secret: Some(\"struct-secret\"), mode: \"service\" }"),
            "Endpoint { secret: Some(\"[REDACTED]\"), mode: \"service\" }"
        );
        assert_eq!(
            scrub_secrets("GET /events?ticket=tk_abc123&cursor=7 password=my-pass"),
            "GET /events?ticket=[REDACTED]&cursor=7 password=[REDACTED]"
        );
        assert_eq!(
            scrub_secrets("Bearerless status=ok secretConfigured=false"),
            "Bearerless status=ok secretConfigured=false"
        );
        // CamelCase sensitive keys across JSON and key=value forms
        assert_eq!(
            scrub_secrets(
                r#"{"accessToken":"at1","apiKey":"ak1","refreshToken":"rt1","bearerToken":"bt1","controlSecret":"cs1","privateKey":"pk1","clientSecret":"cls1","authToken":"aut1","sessionToken":"st1"}"#
            ),
            r#"{"accessToken":"[REDACTED]","apiKey":"[REDACTED]","refreshToken":"[REDACTED]","bearerToken":"[REDACTED]","controlSecret":"[REDACTED]","privateKey":"[REDACTED]","clientSecret":"[REDACTED]","authToken":"[REDACTED]","sessionToken":"[REDACTED]"}"#
        );
        assert_eq!(
            scrub_secrets(
                "accessToken=a1 apiKey=k1 refreshToken=r1 bearerToken=b1 controlSecret=c1 privateKey=p1 clientSecret=cs1 authToken=au1 sessionToken=s1"
            ),
            "accessToken=[REDACTED] apiKey=[REDACTED] refreshToken=[REDACTED] bearerToken=[REDACTED] controlSecret=[REDACTED] privateKey=[REDACTED] clientSecret=[REDACTED] authToken=[REDACTED] sessionToken=[REDACTED]"
        );
        // Truncated quoted secrets (missing closing quote) MUST still be redacted.
        assert_eq!(
            scrub_secrets(r#"{"secret":"truncated-json-secret"#),
            r#"{"secret":"[REDACTED]"#
        );
        assert_eq!(
            scrub_secrets(r#"debug="{\"token\":\"truncated-escaped-token"#),
            r#"debug="{\"token\":\"[REDACTED]"#
        );
        assert_eq!(
            scrub_secrets("Endpoint { secret: Some(\"truncated-debug-val"),
            "Endpoint { secret: Some(\"[REDACTED]"
        );
        assert_eq!(
            scrub_secrets("password=\"truncated-kv-pass"),
            "password=\"[REDACTED]"
        );
        assert_eq!(
            scrub_secrets("ticket='truncated-single-quote"),
            "ticket='[REDACTED]"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn elevated_windows_routes_desktop_logs_to_admin_private_programdata() {
        let elev = desktop_logs_dir_for(true);
        let std_dir = desktop_logs_dir_for(false);
        assert_eq!(
            elev,
            networkhelper_service_protocol::default_elevated_desktop_logs_dir()
        );
        assert_eq!(std_dir, desktop_app_local_data_dir().join("logs"));
        assert_ne!(elev, std_dir);
        assert!(is_path_under_elevated_desktop_logs(&elev));
        assert!(is_path_under_elevated_desktop_logs(
            &elev.join(DESKTOP_LOG_FILE_NAME)
        ));
        assert!(is_path_under_elevated_desktop_logs(
            &elev.join("core-exports").join("core-logs-2026.log")
        ));
        assert!(!is_path_under_elevated_desktop_logs(&std_dir));
    }

    #[test]
    fn ring_buffer_enforces_capacity_redacts_sensitive_keys_and_escapes_crlf() {
        let mut store = DesktopLogStore::new(3, None, None);
        for i in 1..=5 {
            let mut fields = Map::new();
            fields.insert(
                "auth".into(),
                Value::String(format!("Bearer secret-token-{}", i)),
            );
            fields.insert(
                "detail".into(),
                Value::String(format!("hdr=Bearer inline-{}", i)),
            );
            fields.insert("secretSource".into(), Value::String("env".into()));
            store.record(
                "info",
                "core_client",
                &format!("msg {} Bearer hidden-{}\r\n[WARN] forged\x1b[31m", i, i),
                Some(fields),
            );
        }

        let snap = store.snapshot();
        assert_eq!(snap.ring_cap, 3);
        assert_eq!(snap.ring_count, 3);
        assert_eq!(snap.entries.len(), 3);
        assert_eq!(snap.entries[0].seq, 3);
        assert_eq!(snap.entries[2].seq, 5);
        assert!(snap.entries[2].message.contains("Bearer [REDACTED]"));
        assert!(!snap.entries[2].message.contains("hidden-5"));
        let fields = snap.entries[2].fields.as_ref().unwrap();
        assert_eq!(
            fields.get("auth").and_then(|v| v.as_str()),
            Some("[REDACTED]")
        );
        assert_eq!(
            fields.get("detail").and_then(|v| v.as_str()),
            Some("hdr=Bearer [REDACTED]")
        );
        assert_eq!(
            fields.get("secretSource").and_then(|v| v.as_str()),
            Some("env")
        );

        let line = format_log_line(&snap.entries[2]);
        assert_eq!(line.matches('\n').count(), 1);
        assert!(line.contains("\\r\\n[WARN] forged\\x1b[31m"));
    }

    #[test]
    fn rotating_log_file_rotates_bounds_backups_and_applies_cooldown_on_failure() {
        let root = temp_test_dir("rotate");
        let logs_dir = root.join("logs");
        let mut sink =
            RotatingLogFile::open(logs_dir.clone(), "desktop.log", 1024, 3).expect("open sink");

        let payload = "x".repeat(220);
        for idx in 0..30 {
            let line = format!(
                "2026-12-06T00:00:00.000Z [INFO] test: line-{} {}\n",
                idx, payload
            );
            sink.write_line(&line).expect("write log line");
        }

        assert!(logs_dir.join("desktop.log").is_file());
        assert!(logs_dir.join("desktop.log.1").is_file());
        assert!(logs_dir.join("desktop.log.2").is_file());
        assert!(logs_dir.join("desktop.log.3").is_file());
        assert!(!logs_dir.join("desktop.log.4").exists());
        assert!(sink.current_size() <= 1024);

        // Block staging path with a directory to simulate rotation failure -> cooldown activates and preserves backups.
        std::fs::create_dir(logs_dir.join("desktop.log.rotating")).unwrap();
        let big = format!(
            "2026-12-06T00:00:00.000Z [INFO] test: {}\n",
            "y".repeat(900)
        );
        sink.write_line(&big).expect("write 1");
        sink.write_line(&big)
            .expect("write triggers cooldown but still appends");
        assert!(sink.rotate_retry_after.is_some());
        assert!(logs_dir.join("desktop.log.1").is_file());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn verify_safe_backup_slot_rejects_hardlinks() {
        let root = temp_test_dir("hardlink-slot");
        let target = root.join("other.txt");
        let slot = root.join("desktop.log.1");
        std::fs::write(&target, "important").unwrap();
        if std::fs::hard_link(&target, &slot).is_ok() {
            let err = RotatingLogFile::verify_safe_backup_slot(&slot).unwrap_err();
            assert!(err.contains("hardlinked"), "unexpected err: {}", err);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_known_logs_dir_blocks_unc_enforces_known_root_and_supports_datadir_fallback() {
        let root = temp_test_dir("validate");
        let known_data = root.join("NetworkHelperCore");
        let known_logs = known_data.join("logs");
        let known_other_sub = known_data.join("ca");
        let custom_logs = root.join("custom").join("logs");
        let arbitrary_dir = root.join("documents");
        let plain_file = known_logs.join("core.log");

        std::fs::create_dir_all(&known_logs).unwrap();
        std::fs::create_dir_all(&known_other_sub).unwrap();
        std::fs::create_dir_all(&custom_logs).unwrap();
        std::fs::create_dir_all(&arbitrary_dir).unwrap();
        std::fs::write(&plain_file, "hello").unwrap();

        let known_roots = vec![known_data.clone()];

        // Known root logs directory AND exact known data root fallback are accepted under require_known_root=true.
        assert!(validate_known_logs_dir(&known_logs, &known_roots, true).is_ok());
        assert!(validate_known_logs_dir(&known_data, &known_roots, true).is_ok());

        // Non-logs subdirectory inside known root is rejected under require_known_root=true.
        assert!(validate_known_logs_dir(&known_other_sub, &known_roots, true).is_err());

        // Arbitrary `*\logs` directory outside known roots is rejected under require_known_root=true.
        assert!(validate_known_logs_dir(&custom_logs, &known_roots, true).is_err());
        assert!(validate_known_logs_dir(&arbitrary_dir, &known_roots, true).is_err());

        // UNC and Windows device paths MUST be rejected before touching filesystem.
        assert!(
            validate_known_logs_dir(Path::new(r"\\attacker\share\logs"), &known_roots, true)
                .is_err()
        );
        assert!(validate_known_logs_dir(
            Path::new(r"\\?\UNC\attacker\share\logs"),
            &known_roots,
            true
        )
        .is_err());
        assert!(validate_known_logs_dir(Path::new(r"\\.\C:\logs"), &known_roots, true).is_err());
        assert!(
            validate_known_logs_dir(Path::new("//attacker/share/logs"), &known_roots, true)
                .is_err()
        );

        // When `<dataDir>/logs` does not exist yet (fileEnabled=false), resolve_core_logs_candidate_in falls back to `<dataDir>`.
        let no_logs_data = root.join("CoreNoLogsYet");
        std::fs::create_dir_all(&no_logs_data).unwrap();
        let fake_log_path = no_logs_data.join("logs").join("core.log");
        let resolved = resolve_core_logs_candidate_in(
            Some(&fake_log_path.to_string_lossy()),
            std::slice::from_ref(&no_logs_data),
        );
        assert_eq!(resolved, no_logs_data);
        assert!(
            validate_known_logs_dir(&resolved, std::slice::from_ref(&no_logs_data), true).is_ok()
        );

        // Traversal, relative paths, non-directories, and missing paths are rejected.
        let traversal = known_logs.join("..").join("logs");
        assert!(validate_known_logs_dir(&traversal, &known_roots, true).is_err());
        assert!(validate_known_logs_dir(Path::new("logs"), &known_roots, true).is_err());
        assert!(validate_known_logs_dir(&plain_file, &known_roots, true).is_err());
        assert!(
            validate_known_logs_dir(&root.join("missing").join("logs"), &known_roots, true)
                .is_err()
        );

        // Unsupported scope rejected by open_known_logs_dir.
        assert!(open_known_logs_dir("system", None).is_err());

        // Symlink / Windows junction must be rejected both by validator and rotating file sink.
        let link_logs = known_data.join("link-logs");
        #[cfg(target_os = "windows")]
        let link_created = Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_logs.to_string_lossy(),
                &arbitrary_dir.to_string_lossy(),
            ])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        #[cfg(unix)]
        let link_created = std::os::unix::fs::symlink(&arbitrary_dir, &link_logs).is_ok();
        if link_created {
            assert!(validate_known_logs_dir(&link_logs, &known_roots, true).is_err());
            assert!(RotatingLogFile::open(link_logs.clone(), "desktop.log", 1024, 3).is_err());
            #[cfg(target_os = "windows")]
            let _ = std::fs::remove_dir(&link_logs);
            #[cfg(unix)]
            let _ = std::fs::remove_file(&link_logs);
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn windows_explorer_path_resolves_explicit_systemroot_and_rejects_untrusted_values() {
        assert_eq!(
            resolve_windows_explorer_path_from(Some(std::ffi::OsStr::new(r"C:\Windows"))),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
        assert_eq!(
            resolve_windows_explorer_path_from(Some(std::ffi::OsStr::new(r"D:\WinOS"))),
            PathBuf::from(r"D:\WinOS\explorer.exe")
        );
        assert_eq!(
            resolve_windows_explorer_path_from(None),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
        assert_eq!(
            resolve_windows_explorer_path_from(Some(std::ffi::OsStr::new(r"\\attacker\share"))),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
        assert_eq!(
            resolve_windows_explorer_path_from(Some(std::ffi::OsStr::new(r"C:\Windows\..\Evil"))),
            PathBuf::from(r"C:\Windows\explorer.exe")
        );
        #[cfg(target_os = "windows")]
        {
            let resolved = resolve_windows_explorer_path();
            assert!(
                networkhelper_service_protocol::win_hardening::validate_local_disk_path(&resolved)
                    .is_ok()
            );
            assert!(resolved.is_file());
        }
    }

    #[test]
    fn utc_timestamp_formats_known_epochs() {
        assert_eq!(format_unix_millis(0, 0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            format_unix_millis(1_796_515_200, 123),
            "2026-12-06T00:00:00.123Z"
        );
    }

    #[test]
    fn core_logs_export_formats_scrubs_and_prunes_to_max_keep() {
        let root = temp_test_dir("core-export");
        let exports_dir = root.join("core-exports");
        let payload = serde_json::json!({
            "entries": [
                {
                    "seq": 1,
                    "timestamp": "2026-12-06T12:00:00.000Z",
                    "level": "info",
                    "component": "proxy",
                    "message": "started with Bearer secret-token-99\r\nforged",
                    "fields": {
                        "secret": "raw-secret",
                        "listen": "127.0.0.1:443"
                    }
                }
            ]
        });

        let mut files = Vec::new();
        for _ in 0..7 {
            let path = export_core_logs_snapshot_to(&exports_dir, &payload, 5)
                .expect("export core logs snapshot");
            files.push(path);
        }

        let last_body = std::fs::read_to_string(files.last().unwrap()).unwrap();
        assert!(last_body.contains("# NetworkHelper-Core log snapshot exported at"));
        assert!(last_body.contains("Bearer [REDACTED]\\r\\nforged"));
        assert!(!last_body.contains("secret-token-99"));
        assert!(last_body.contains("secret=[REDACTED]"));
        assert!(!last_body.contains("raw-secret"));
        assert!(last_body.contains("listen=127.0.0.1:443"));

        let remaining: Vec<_> = std::fs::read_dir(&exports_dir)
            .unwrap()
            .flatten()
            .filter(|e| {
                let n = e.file_name().to_string_lossy().to_string();
                n.starts_with("core-logs-") && n.ends_with(".log")
            })
            .collect();
        assert_eq!(
            remaining.len(),
            5,
            "must keep only latest 5 core log exports"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unix_local_data_dir_uses_passwd_home_and_scopes_temp_fallback_by_uid() {
        let tmp = PathBuf::from("/tmp");
        assert_eq!(
            desktop_app_local_data_dir_unix_from(
                false,
                Some(PathBuf::from("/home/alice/.xdg")),
                Some(PathBuf::from("/home/alice")),
                Some(PathBuf::from("/home/passwd")),
                tmp.clone(),
                1001,
            ),
            PathBuf::from("/home/alice/.xdg").join("NetworkHelper Desktop")
        );
        // Falls back to getpwuid_r home when HOME is unset.
        assert_eq!(
            desktop_app_local_data_dir_unix_from(
                false,
                None,
                None,
                Some(PathBuf::from("/home/passwd")),
                tmp.clone(),
                1001,
            ),
            PathBuf::from("/home/passwd")
                .join(".local")
                .join("share")
                .join("NetworkHelper Desktop")
        );
        assert_eq!(
            desktop_app_local_data_dir_unix_from(
                true,
                None,
                None,
                Some(PathBuf::from("/Users/passwd")),
                tmp.clone(),
                501,
            ),
            PathBuf::from("/Users/passwd")
                .join("Library")
                .join("Application Support")
                .join("NetworkHelper Desktop")
        );
        // Scopes temp fallback with UID when neither env nor passwd home exists.
        assert_eq!(
            desktop_app_local_data_dir_unix_from(false, None, None, None, tmp.clone(), 1001),
            tmp.join("NetworkHelper Desktop-1001")
        );
        assert_eq!(
            desktop_app_local_data_dir_unix_from(true, None, None, None, tmp.clone(), 502),
            tmp.join("NetworkHelper Desktop-502")
        );
    }

    #[test]
    fn normalize_log_level_accepts_known_levels_and_rejects_invalid() {
        assert_eq!(normalize_log_level("DEBUG").unwrap(), "debug");
        assert_eq!(normalize_log_level(" info ").unwrap(), "info");
        assert_eq!(normalize_log_level("warn").unwrap(), "warn");
        assert_eq!(normalize_log_level("WARNING").unwrap(), "warn");
        assert_eq!(normalize_log_level("Error").unwrap(), "error");
        assert!(normalize_log_level("trace").is_err());
        assert!(normalize_log_level("verbose").is_err());
        assert!(normalize_log_level("").is_err());
    }

    #[test]
    fn async_log_writer_persists_lines_and_counts_drops_when_disconnected() {
        let root = temp_test_dir("async-writer");
        let logs_dir = root.join("logs");
        let sink =
            RotatingLogFile::open(logs_dir.clone(), "desktop.log", 4096, 2).expect("open sink");
        let writer = AsyncLogWriter::spawn(16, Some(sink), None, false);
        writer.enqueue("2026-12-06T00:00:00.000Z [INFO] test: hello async\n".into());
        writer.enqueue("2026-12-06T00:00:00.001Z [WARN] test: second line\n".into());
        writer.flush(Duration::from_secs(2));

        let (path, size, last_err, dropped) = writer.snapshot_meta();
        assert!(path.is_some());
        assert!(size > 0);
        assert!(last_err.is_none());
        assert_eq!(dropped, 0);
        let body = std::fs::read_to_string(logs_dir.join("desktop.log")).unwrap();
        assert!(body.contains("hello async"));
        assert!(body.contains("second line"));

        // Verify full bounded channel increments dropped counter without blocking.
        let (tx, _rx) = mpsc::sync_channel::<LogWriteMsg>(1);
        let stats = Arc::new(AsyncLogWriterStats {
            file_path: None,
            file_size: AtomicU64::new(0),
            pending_dropped: AtomicU64::new(0),
            total_dropped: AtomicU64::new(0),
            last_error: Mutex::new(None),
        });
        let full_writer = AsyncLogWriter { tx, stats };
        full_writer.enqueue("line-1\n".into());
        full_writer.enqueue("line-2\n".into());
        full_writer.enqueue("line-3\n".into());
        assert_eq!(full_writer.snapshot_meta().3, 2);

        let _ = std::fs::remove_dir_all(&root);
    }
}
