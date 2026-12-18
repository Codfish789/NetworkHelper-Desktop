use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::VecDeque;
use std::fmt::Write as _;
use std::fs::File;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer};

pub const DESKTOP_LOG_RING_CAP: usize = 500;
pub const DESKTOP_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const DESKTOP_LOG_MAX_BACKUPS: usize = 3;
pub const DESKTOP_LOG_FILE_NAME: &str = "desktop.log";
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
}

/// Returns true when a structured log field key represents sensitive credentials or tokens.
pub fn is_sensitive_field_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "secret_configured"
            | "secretconfigured"
            | "secret_source"
            | "secretsource"
            | "public_key"
            | "publickey"
            | "ed25519_public_key"
            | "ed25519publickey"
    ) {
        return false;
    }
    const SENSITIVE_TERMS: &[&str] = &[
        "secret", "token", "auth", "password", "passwd", "key", "ticket", "cookie",
    ];
    SENSITIVE_TERMS.iter().any(|term| lower.contains(term))
}

/// Escapes CR/LF, ESC (`\x1b`), and other ASCII control characters to prevent log forging
/// and terminal ANSI escape sequence injection.
pub fn sanitize_log_text(input: &str) -> String {
    if !input
        .bytes()
        .any(|b| b == b'\r' || b == b'\n' || b == 0x1b || b == 0x7f || (b < 0x20 && b != b'\t'))
    {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            '\x1b' => out.push_str("\\x1b"),
            '\t' => out.push('\t'),
            c if (c as u32) < 0x20 || c == '\x7f' => {
                let _ = write!(&mut out, "\\x{:02x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

/// Redacts `Bearer <token>`, `Basic <b64>`, JSON & Debug-escaped JSON sensitive values,
/// query/kv tokens (`secret=`, `token=`, `ticket=`, `password=`, `authorization=`),
/// and Rust Debug struct fields (`secret: Some("...")`) before storing or persisting logs.
pub fn scrub_secrets(input: &str) -> String {
    let s1 = scrub_auth_scheme_tokens(input, b"bearer");
    let s2 = scrub_auth_scheme_tokens(&s1, b"basic");
    let s3 = scrub_json_secret_values(&s2, false);
    let s4 = scrub_json_secret_values(&s3, true);
    let s5 = scrub_debug_struct_secret_fields(&s4);
    scrub_kv_secret_values(&s5)
}

fn scrub_auth_scheme_tokens(input: &str, scheme: &[u8]) -> String {
    let bytes = input.as_bytes();
    let slen = scheme.len();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i + slen < bytes.len() {
        let prev_boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if prev_boundary
            && bytes[i..i + slen].eq_ignore_ascii_case(scheme)
            && matches!(bytes[i + slen], b' ' | b'\t')
        {
            let mut ws_end = i + slen;
            while ws_end < bytes.len() && matches!(bytes[ws_end], b' ' | b'\t') {
                ws_end += 1;
            }
            let mut tok_end = ws_end;
            while tok_end < bytes.len() {
                let b = bytes[tok_end];
                if b.is_ascii_whitespace()
                    || matches!(
                        b,
                        b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}' | b'\\' | b'&'
                    )
                {
                    break;
                }
                tok_end += 1;
            }
            if tok_end > ws_end {
                out.push_str(&input[copy_from..ws_end]);
                out.push_str("[REDACTED]");
                copy_from = tok_end;
                i = tok_end;
                continue;
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

const SENSITIVE_VALUE_KEYS: &[&[u8]] = &[
    b"secret",
    b"token",
    b"password",
    b"passwd",
    b"authorization",
    b"ticket",
    b"cookie",
    b"apikey",
    b"api_key",
    b"accesstoken",
    b"access_token",
    b"refreshtoken",
    b"refresh_token",
    b"bearertoken",
    b"bearer_token",
    b"controlsecret",
    b"control_secret",
    b"privatekey",
    b"private_key",
    b"clientsecret",
    b"client_secret",
    b"authtoken",
    b"auth_token",
    b"sessiontoken",
    b"session_token",
];

fn scrub_json_secret_values(input: &str, debug_escaped: bool) -> String {
    let bytes = input.as_bytes();
    let q: &[u8] = if debug_escaped { b"\\\"" } else { b"\"" };
    let qlen = q.len();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i + qlen * 2 < bytes.len() {
        if bytes[i..].starts_with(q) {
            let key_start = i + qlen;
            let mut matched_key_end = None;
            for &key in SENSITIVE_VALUE_KEYS {
                let after_key = key_start + key.len();
                if after_key + qlen <= bytes.len()
                    && bytes[key_start..after_key].eq_ignore_ascii_case(key)
                    && bytes[after_key..after_key + qlen] == *q
                {
                    matched_key_end = Some(after_key + qlen);
                    break;
                }
            }
            if let Some(mut j) = matched_key_end {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b':' {
                    j += 1;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j + qlen <= bytes.len() && bytes[j..j + qlen] == *q {
                        let val_start = j + qlen;
                        let mut val_end = val_start;
                        if debug_escaped {
                            while val_end < bytes.len() {
                                if bytes[val_end..].starts_with(b"\\\\") {
                                    val_end += 2;
                                    continue;
                                }
                                if bytes[val_end..].starts_with(b"\\\"") {
                                    break;
                                }
                                val_end += 1;
                            }
                        } else {
                            let mut escaped = false;
                            while val_end < bytes.len() {
                                let b = bytes[val_end];
                                if escaped {
                                    escaped = false;
                                } else if b == b'\\' {
                                    escaped = true;
                                } else if b == b'"' {
                                    break;
                                }
                                val_end += 1;
                            }
                        }
                        if val_end > val_start {
                            out.push_str(&input[copy_from..val_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end.saturating_add(qlen).min(bytes.len());
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

fn scrub_debug_struct_secret_fields(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i < bytes.len() {
        let prev_boundary =
            i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if prev_boundary {
            let mut matched_end = None;
            for &key in SENSITIVE_VALUE_KEYS {
                let end = i + key.len();
                if end < bytes.len() && bytes[i..end].eq_ignore_ascii_case(key) {
                    matched_end = Some(end);
                    break;
                }
            }
            if let Some(mut j) = matched_end {
                while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b':' {
                    j += 1;
                    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                        j += 1;
                    }
                    if j + 5 <= bytes.len() && &bytes[j..j + 5] == b"Some(" {
                        j += 5;
                        while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                            j += 1;
                        }
                    }
                    if j < bytes.len() && bytes[j] == b'"' {
                        let val_start = j + 1;
                        let mut val_end = val_start;
                        let mut escaped = false;
                        while val_end < bytes.len() {
                            let b = bytes[val_end];
                            if escaped {
                                escaped = false;
                            } else if b == b'\\' {
                                escaped = true;
                            } else if b == b'"' {
                                break;
                            }
                            val_end += 1;
                        }
                        if val_end > val_start {
                            out.push_str(&input[copy_from..val_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end.saturating_add(1).min(bytes.len());
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

fn scrub_kv_secret_values(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i < bytes.len() {
        let prev_boundary =
            i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if prev_boundary {
            let mut matched_eq = None;
            for &key in SENSITIVE_VALUE_KEYS {
                let end = i + key.len();
                if end < bytes.len()
                    && bytes[i..end].eq_ignore_ascii_case(key)
                    && bytes[end] == b'='
                {
                    matched_eq = Some(end + 1);
                    break;
                }
            }
            if let Some(val_start) = matched_eq {
                if val_start < bytes.len() {
                    if matches!(bytes[val_start], b'"' | b'\'') {
                        let quote = bytes[val_start];
                        let inner_start = val_start + 1;
                        let mut val_end = inner_start;
                        let mut escaped = false;
                        while val_end < bytes.len() {
                            let b = bytes[val_end];
                            if escaped {
                                escaped = false;
                            } else if b == b'\\' {
                                escaped = true;
                            } else if b == quote {
                                break;
                            }
                            val_end += 1;
                        }
                        if val_end > inner_start {
                            out.push_str(&input[copy_from..inner_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end.saturating_add(1).min(bytes.len());
                            continue;
                        }
                    } else {
                        let mut val_end = val_start;
                        while val_end < bytes.len() {
                            let b = bytes[val_end];
                            if b.is_ascii_whitespace()
                                || matches!(
                                    b,
                                    b'&' | b';' | b',' | b'"' | b'\'' | b')' | b']' | b'}' | b'#'
                                )
                            {
                                break;
                            }
                            val_end += 1;
                        }
                        if val_end > val_start {
                            out.push_str(&input[copy_from..val_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

/// Formats a `SystemTime` as a UTC RFC 3339 timestamp with millisecond precision (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_utc_timestamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    format_unix_millis(dur.as_secs(), dur.subsec_millis())
}

fn format_unix_millis(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let secs_of_day = secs % 86_400;
    let hour = secs_of_day / 3_600;
    let min = (secs_of_day % 3_600) / 60;
    let sec = secs_of_day % 60;

    // Civil date from days since 1970-01-01 (Howard Hinnant algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, min, sec, millis
    )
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

fn resolve_abs_env_dir(var: &str) -> Option<PathBuf> {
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
fn unix_passwd_home_dir() -> Option<PathBuf> {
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

/// Formats a `SystemTime` as a filename-safe compact UTC timestamp (`YYYYMMDDTHHMMSSmmmZ`).
pub fn format_utc_compact_stamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let rfc = format_unix_millis(dur.as_secs(), dur.subsec_millis());
    rfc.chars().filter(|c| c.is_ascii_alphanumeric()).collect()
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
pub fn known_core_data_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(env_dir) = resolve_abs_env_dir("NETWORKHELPER_DATA_DIR") {
        dirs.push(env_dir);
    }
    dirs.push(networkhelper_service_protocol::default_system_data_dir());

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
    use std::ffi::OsStr;
    use std::fs::{File, OpenOptions};
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
        ERROR_SUCCESS, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetSecurityInfo, SDDL_REVISION_1,
        SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, ACL, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileAttributesW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_APPEND_DATA, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, INVALID_FILE_ATTRIBUTES,
        OPEN_EXISTING, READ_CONTROL, SYNCHRONIZE, WRITE_DAC, WRITE_OWNER,
    };

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn is_reparse_point_if_exists(path: &Path) -> Result<bool, String> {
        let wide = to_wide_null(path.as_os_str());
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            let err = unsafe { GetLastError() };
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                return Ok(false);
            }
            return Err(format!(
                "GetFileAttributesW({}) failed with Win32 error {}",
                path.display(),
                err
            ));
        }
        Ok((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
    }

    pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
        for anc in path.ancestors() {
            if anc.parent().is_none() {
                break;
            }
            if is_reparse_point_if_exists(anc)? {
                return Err(format!(
                    "refusing reparse point / junction in log path chain: {}",
                    anc.display()
                ));
            }
        }
        Ok(())
    }

    pub fn verify_existing_regular_non_hardlink(path: &Path) -> Result<(), String> {
        let wide = to_wide_null(path.as_os_str());
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                0,
            )
        };
        if raw == 0 || raw == INVALID_HANDLE_VALUE {
            return Err(format!(
                "CreateFileW({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(raw, &mut info) };
        unsafe { CloseHandle(raw) };
        if ok == 0 {
            return Err(format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!("refusing reparse point backup {}", path.display()));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err(format!(
                "refusing directory at backup slot {}",
                path.display()
            ));
        }
        if info.nNumberOfLinks > 1 {
            return Err(format!(
                "refusing hardlinked backup slot {} (links={})",
                path.display(),
                info.nNumberOfLinks
            ));
        }
        Ok(())
    }

    fn current_user_sid_string() -> Option<String> {
        let s = networkhelper_service_protocol::win_hardening::current_user_sid_string()?;
        if s.starts_with("S-1-")
            && s.bytes()
                .all(|b| b.is_ascii_digit() || b == b'-' || b == b'S')
        {
            Some(s)
        } else {
            None
        }
    }

    fn build_owner_only_sddl(is_dir: bool) -> Option<String> {
        let sid = current_user_sid_string()?;
        Some(if is_dir {
            if sid == "S-1-5-18" || sid == "S-1-5-32-544" {
                "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)".to_string()
            } else {
                format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{})", sid)
            }
        } else if sid == "S-1-5-18" || sid == "S-1-5-32-544" {
            "D:P(A;;FA;;;SY)(A;;FA;;;BA)".to_string()
        } else {
            format!("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{})", sid)
        })
    }

    /// Best-effort owner-only protected DACL applied DIRECTLY onto an already-open verified handle.
    fn harden_owner_only_acl_on_handle(handle: HANDLE, is_dir: bool) {
        let Some(sddl) = build_owner_only_sddl(is_dir) else {
            return;
        };
        let wide_sddl = to_wide_null(OsStr::new(&sddl));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let ok_sd = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide_sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok_sd != 0 && !sd.is_null() {
            let mut present = 0i32;
            let mut dacl: *mut ACL = null_mut();
            let mut defaulted = 0i32;
            let ok_dacl =
                unsafe { GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) };
            if ok_dacl != 0 && present != 0 && !dacl.is_null() {
                let rc = unsafe {
                    SetSecurityInfo(
                        handle,
                        SE_FILE_OBJECT,
                        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                        null_mut(),
                        null_mut(),
                        dacl,
                        null_mut(),
                    )
                };
                let _ = rc == ERROR_SUCCESS;
            }
            unsafe { LocalFree(sd as HLOCAL) };
        }
    }

    pub fn is_allowed_macos_root_symlink(
        _cur: &Path,
        _target: &Path,
        _meta: &std::fs::Metadata,
    ) -> bool {
        false
    }

    /// Best-effort owner-only protected DACL (`SYSTEM`, `Administrators`, current user) on Desktop log dirs.
    pub fn harden_owner_only_acl(path: &Path, is_dir: bool) {
        let wide_path = to_wide_null(path.as_os_str());
        let flags = if is_dir {
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS
        } else {
            FILE_FLAG_OPEN_REPARSE_POINT
        };
        let handle = unsafe {
            CreateFileW(
                wide_path.as_ptr(),
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                flags,
                0,
            )
        };
        if handle == 0 || handle == INVALID_HANDLE_VALUE {
            return;
        }
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok_info = unsafe { GetFileInformationByHandle(handle, &mut info) };
        if ok_info != 0 && (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0 {
            harden_owner_only_acl_on_handle(handle, is_dir);
        }
        unsafe { CloseHandle(handle) };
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

    pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", rest));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
        path.to_path_buf()
    }
}

#[cfg(unix)]
mod fs_sec {
    use std::ffi::CString;
    use std::fs::{File, OpenOptions};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;
    use std::path::{Path, PathBuf};

    pub fn is_reparse_point_if_exists(path: &Path) -> Result<bool, String> {
        match std::fs::symlink_metadata(path) {
            Ok(meta) => Ok(meta.file_type().is_symlink()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("stat {}: {}", path.display(), e)),
        }
    }

    pub fn is_allowed_macos_root_symlink(
        cur: &Path,
        target: &Path,
        meta: &std::fs::Metadata,
    ) -> bool {
        cfg!(target_os = "macos") && meta.uid() == 0 && cur != target
    }

    pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
        for anc in path.ancestors() {
            if anc.as_os_str().is_empty() {
                break;
            }
            match std::fs::symlink_metadata(anc) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        // On macOS, root-owned OS compatibility symlinks (/var -> /private/var) are expected in system/temp paths.
                        if !is_allowed_macos_root_symlink(anc, path, &meta) {
                            return Err(format!(
                                "refusing symlink in log path chain: {}",
                                anc.display()
                            ));
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("stat ancestor {}: {}", anc.display(), e)),
            }
        }
        Ok(())
    }

    pub fn verify_existing_regular_non_hardlink(path: &Path) -> Result<(), String> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| format!("stat backup slot {}: {}", path.display(), e))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!(
                "refusing symlink or non-regular file at backup slot {}",
                path.display()
            ));
        }
        if meta.nlink() > 1 {
            return Err(format!(
                "refusing hardlinked backup slot {} (links={})",
                path.display(),
                meta.nlink()
            ));
        }
        Ok(())
    }

    /// Applies `0700` / `0600` strictly via an `O_NOFOLLOW`-verified file descriptor (never follows
    /// symlinks and rejects hardlinked regular files).
    pub fn harden_owner_only_acl(path: &Path, is_dir: bool) {
        let Ok(cstr) = CString::new(path.as_os_str().as_bytes()) else {
            return;
        };
        let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        if is_dir {
            flags |= libc::O_DIRECTORY;
        } else {
            flags |= libc::O_NONBLOCK;
        }
        let fd = unsafe { libc::open(cstr.as_ptr(), flags) };
        if fd < 0 {
            return;
        }
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut st) } == 0 {
            let kind = st.st_mode & libc::S_IFMT;
            let safe = if is_dir {
                kind == libc::S_IFDIR
            } else {
                kind == libc::S_IFREG && st.st_nlink <= 1
            };
            if safe {
                let mode: libc::mode_t = if is_dir { 0o700 } else { 0o600 };
                unsafe {
                    let _ = libc::fchmod(fd, mode);
                }
            }
        }
        unsafe {
            libc::close(fd);
        }
    }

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

    pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
        path.to_path_buf()
    }
}

/// Best-effort owner-only private directory/file ACL hardening (used by updater staging on Windows).
#[cfg(target_os = "windows")]
pub(crate) fn harden_user_private_path(path: &Path, is_dir: bool) {
    fs_sec::harden_owner_only_acl(path, is_dir);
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
        if fs_sec::is_reparse_point_if_exists(path)? {
            return Err(format!("refusing reparse point backup {}", path.display()));
        }
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(format!("stat backup slot {}: {}", path.display(), e)),
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!(
                "refusing symlink or non-regular file at backup slot {}",
                path.display()
            ));
        }
        fs_sec::verify_existing_regular_non_hardlink(path)?;
        Ok(true)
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
        }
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

fn global_store() -> &'static Mutex<DesktopLogStore> {
    GLOBAL_STORE.get_or_init(|| {
        let dir = desktop_logs_dir();
        match RotatingLogFile::open(
            dir,
            DESKTOP_LOG_FILE_NAME,
            DESKTOP_LOG_MAX_BYTES,
            DESKTOP_LOG_MAX_BACKUPS,
        ) {
            Ok(sink) => Mutex::new(DesktopLogStore::new(DESKTOP_LOG_RING_CAP, Some(sink), None)),
            Err(err) => Mutex::new(DesktopLogStore::new(DESKTOP_LOG_RING_CAP, None, Some(err))),
        }
    })
}

/// Returns the current Desktop in-memory log ring and rotating log file metadata.
pub fn desktop_logs_snapshot() -> DesktopLogsSnapshot {
    match global_store().lock() {
        Ok(guard) => guard.snapshot(),
        Err(poisoned) => poisoned.into_inner().snapshot(),
    }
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
        // Emit ONLY the scrubbed, CRLF/ANSI-escaped line to stderr (never raw unscrubbed events).
        let _ = std::io::stderr().write_all(formatted_line.as_bytes());
    }
}

/// Initializes Desktop tracing with scrubbed stderr output plus the bounded in-memory ring & rotating file sink.
pub fn init_desktop_logging() {
    // Eagerly initialize the rotating sink so startup events are persisted immediately.
    let _ = global_store();

    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(DesktopLogLayer)
        .try_init();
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
fn resolve_linux_xdg_open_bin() -> &'static str {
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
}
