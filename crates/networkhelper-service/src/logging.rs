use crate::security::ensure_secure_dir;
use networkhelper_service_protocol::default_service_state_dir;
use std::fmt::Write as _;
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::layer::{Context, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer};

pub const SERVICE_LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;
pub const SERVICE_LOG_MAX_BACKUPS: usize = 3;
pub const SERVICE_LOG_FILE_NAME: &str = "service.log";
const ROTATE_FAILURE_COOLDOWN: Duration = Duration::from_secs(10);

pub fn service_logs_dir() -> PathBuf {
    default_service_state_dir().join("logs")
}

/// Returns true when a structured tracing field key represents sensitive credentials or tokens.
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

/// Redacts `Bearer <token>`, `Basic <b64>`, JSON / Debug-escaped JSON sensitive values,
/// query/kv credentials (`secret=`, `token=`, `ticket=`, `password=`, `authorization=`),
/// and Rust Debug struct fields (`secret: Some("...")`) before writing logs to stderr or disk.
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

pub(crate) fn format_utc_timestamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (secs / 86_400) as i64;
    let secs_of_day = secs % 86_400;
    let hour = secs_of_day / 3_600;
    let min = (secs_of_day % 3_600) / 60;
    let sec = secs_of_day % 60;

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

#[cfg(target_os = "windows")]
pub(crate) fn open_secure_log_file(path: &Path) -> Result<(File, u64), String> {
    use crate::security::win;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_APPEND_DATA,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_READ_ATTRIBUTES, READ_CONTROL, SYNCHRONIZE, WRITE_DAC, WRITE_OWNER,
    };

    win::verify_no_reparse_ancestors(path)?;
    if win::is_reparse_point_if_exists(path)? {
        return Err(format!(
            "refusing reparse point log file {}",
            path.display()
        ));
    }

    let elevated = win::is_process_elevated();
    let (file, has_security_access) = if elevated {
        match OpenOptions::new()
            .create(true)
            .access_mode(
                FILE_APPEND_DATA
                    | READ_CONTROL
                    | WRITE_DAC
                    | WRITE_OWNER
                    | FILE_READ_ATTRIBUTES
                    | SYNCHRONIZE,
            )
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
                    .map_err(|e| format!("open {}: {}", path.display(), e))?;
                (f, false)
            }
        }
    } else {
        let f = OpenOptions::new()
            .create(true)
            .append(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|e| format!("open {}: {}", path.display(), e))?;
        (f, false)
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
        return Err(format!("refusing directory log file {}", path.display()));
    }
    if info.nNumberOfLinks > 1 {
        return Err(format!(
            "refusing hardlinked log file {} (links={})",
            path.display(),
            info.nNumberOfLinks
        ));
    }
    if elevated {
        if has_security_access {
            if win::apply_admin_private_acl_on_handle(file.as_raw_handle() as HANDLE, false)
                .is_err()
            {
                let _ = win::apply_admin_private_acl(path);
            }
        } else {
            let _ = win::apply_admin_private_acl(path);
        }
    }
    let size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
    Ok((file, size))
}

#[cfg(unix)]
pub(crate) fn open_secure_log_file(path: &Path) -> Result<(File, u64), String> {
    use crate::security::unix_sec;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;

    let file = OpenOptions::new()
        .create(true)
        .append(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
        .map_err(|e| format!("open {}: {}", path.display(), e))?;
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
    let fd = file.as_raw_fd();
    if unix_sec::current_euid() == 0 {
        let _ = unix_sec::fchown_fd(fd, 0, 0);
    }
    let _ = unix_sec::fchmod_fd(fd, 0o600);
    Ok((file, meta.len()))
}

/// Validates a backup/rotation file slot without following symlinks (`symlink_metadata`),
/// rejecting symlinks, reparse points, directories, and hardlinks (`nNumberOfLinks > 1` / `nlink > 1`).
/// Returns `Ok(true)` if the slot exists as a safe regular file, `Ok(false)` if absent.
pub(crate) fn verify_safe_backup_slot(path: &Path) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    if crate::security::win::is_reparse_point_if_exists(path)? {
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
    #[cfg(target_os = "windows")]
    {
        let is_dir = crate::security::win::verify_non_reparse_no_hardlink(path)?;
        if is_dir {
            return Err(format!(
                "refusing directory at backup slot {}",
                path.display()
            ));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() > 1 {
            return Err(format!(
                "refusing hardlinked backup slot {} (links={})",
                path.display(),
                meta.nlink()
            ));
        }
    }
    Ok(true)
}

/// Bounded rotating log file sink for `networkhelper-service`.
pub struct ServiceRotatingLog {
    dir: PathBuf,
    file_name: String,
    file_path: PathBuf,
    max_bytes: u64,
    max_backups: usize,
    file: Option<File>,
    current_size: u64,
    rotate_retry_after: Option<Instant>,
}

impl ServiceRotatingLog {
    pub fn open(
        dir: PathBuf,
        file_name: &str,
        max_bytes: u64,
        max_backups: usize,
    ) -> Result<Self, String> {
        ensure_secure_dir(&dir, true)?;
        let file_path = dir.join(file_name);
        let (file, size) = open_secure_log_file(&file_path)?;
        Ok(Self {
            dir,
            file_name: file_name.to_string(),
            file_path,
            max_bytes: max_bytes.max(1024),
            max_backups: max_backups.min(20),
            file: Some(file),
            current_size: size,
            rotate_retry_after: None,
        })
    }

    fn backup_path(&self, idx: usize) -> PathBuf {
        self.dir.join(format!("{}.{}", self.file_name, idx))
    }

    fn staging_path(&self) -> PathBuf {
        self.dir.join(format!("{}.rotating", self.file_name))
    }

    fn rotate(&mut self) -> Result<(), String> {
        #[cfg(target_os = "windows")]
        crate::security::win::verify_no_reparse_ancestors(&self.file_path)?;

        self.file = None;

        if self.max_backups == 0 {
            if verify_safe_backup_slot(&self.file_path)? {
                std::fs::remove_file(&self.file_path)
                    .map_err(|e| format!("remove {}: {}", self.file_path.display(), e))?;
            }
        } else {
            // Stage active log FIRST so transient locks on `service.log` never destroy existing backups.
            let staging = self.staging_path();
            if verify_safe_backup_slot(&staging)? {
                let _ = std::fs::remove_file(&staging);
            }
            let staged = if verify_safe_backup_slot(&self.file_path)? {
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
                if verify_safe_backup_slot(&oldest)? {
                    let _ = std::fs::remove_file(&oldest);
                }
                for idx in (1..self.max_backups).rev() {
                    let src = self.backup_path(idx);
                    let dst = self.backup_path(idx + 1);
                    if verify_safe_backup_slot(&src)? {
                        if verify_safe_backup_slot(&dst)? {
                            let _ = std::fs::remove_file(&dst);
                        }
                        std::fs::rename(&src, &dst).map_err(|e| {
                            format!("rotate {} -> {}: {}", src.display(), dst.display(), e)
                        })?;
                    }
                }
                let first = self.backup_path(1);
                if verify_safe_backup_slot(&first)? {
                    let _ = std::fs::remove_file(&first);
                }
                std::fs::rename(&staging, &first).map_err(|e| {
                    format!("rotate {} -> {}: {}", staging.display(), first.display(), e)
                })?;
            }
        }

        let (file, size) = open_secure_log_file(&self.file_path)?;
        self.file = Some(file);
        self.current_size = size;
        Ok(())
    }

    pub fn write_line(&mut self, raw_line: &str) -> Result<(), String> {
        let clean = scrub_secrets(raw_line);
        let bytes = clean.as_bytes();
        let can_rotate = self
            .rotate_retry_after
            .map(|until| Instant::now() >= until)
            .unwrap_or(true);
        if self.current_size > 0
            && self.current_size.saturating_add(bytes.len() as u64) > self.max_bytes
            && can_rotate
        {
            if let Err(err) = self.rotate() {
                self.rotate_retry_after = Some(Instant::now() + ROTATE_FAILURE_COOLDOWN);
                // Reopen and keep appending during cooldown instead of retrying rename on every event.
                if self.file.is_none() {
                    if let Ok((f, sz)) = open_secure_log_file(&self.file_path) {
                        self.file = Some(f);
                        self.current_size = sz;
                    } else {
                        return Err(err);
                    }
                }
            } else {
                self.rotate_retry_after = None;
            }
        }
        if self.file.is_none() {
            let (f, sz) = open_secure_log_file(&self.file_path)?;
            self.file = Some(f);
            self.current_size = sz;
        }
        if let Some(ref mut f) = self.file {
            f.write_all(bytes)
                .and_then(|_| f.flush())
                .map_err(|e| format!("write {}: {}", self.file_path.display(), e))?;
            self.current_size = self.current_size.saturating_add(bytes.len() as u64);
        }
        Ok(())
    }
}

struct ServiceFieldVisitor {
    message: Option<String>,
    fields: Vec<(String, String)>,
}

impl ServiceFieldVisitor {
    fn new() -> Self {
        Self {
            message: None,
            fields: Vec::new(),
        }
    }
}

impl Visit for ServiceFieldVisitor {
    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message = Some(value.to_string());
        } else {
            self.fields
                .push((field.name().to_string(), value.to_string()));
        }
    }

    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        let rendered = format!("{:?}", value);
        if field.name() == "message" {
            self.message = Some(rendered);
        } else {
            self.fields.push((field.name().to_string(), rendered));
        }
    }
}

pub(crate) fn format_service_log_line(
    timestamp: &str,
    level: &str,
    target: &str,
    message: &str,
    fields: &[(String, String)],
) -> String {
    let clean_target = sanitize_log_text(target);
    let clean_msg = sanitize_log_text(&scrub_secrets(message));
    let mut line = format!("{} [{}] {}: {}", timestamp, level, clean_target, clean_msg);
    for (k, v) in fields {
        let clean_k = sanitize_log_text(k);
        let clean_v = if is_sensitive_field_key(k) {
            "[REDACTED]".to_string()
        } else {
            sanitize_log_text(&scrub_secrets(v))
        };
        let _ = write!(&mut line, " {}={}", clean_k, clean_v);
    }
    line.push('\n');
    line
}

struct ServiceLogLayer {
    sink: Option<Mutex<ServiceRotatingLog>>,
}

impl<S: Subscriber> Layer<S> for ServiceLogLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let mut visitor = ServiceFieldVisitor::new();
        event.record(&mut visitor);
        let meta = event.metadata();
        let level = match *meta.level() {
            Level::ERROR => "ERROR",
            Level::WARN => "WARN",
            Level::INFO => "INFO",
            Level::DEBUG | Level::TRACE => "DEBUG",
        };
        let ts = format_utc_timestamp(SystemTime::now());
        let line = format_service_log_line(
            &ts,
            level,
            meta.target(),
            visitor.message.as_deref().unwrap_or(""),
            &visitor.fields,
        );

        let _ = std::io::stderr().write_all(line.as_bytes());

        if let Some(ref sink) = self.sink {
            if let Ok(mut guard) = sink.lock() {
                let _ = guard.write_line(&line);
            }
        }
    }
}

/// Initializes tracing for `networkhelper-service` with scrubbed, CRLF-escaped stderr output.
/// When `enable_file_sink` is true (`run` / `service-main`), also attaches a rotating file logger under
/// `<default_service_state_dir()>/logs/service.log` with admin-private ACLs, safely falling back
/// to stderr-only if the directory cannot be opened.
pub fn init_tracing(enable_file_sink: bool) {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));

    let sink = if enable_file_sink {
        match ServiceRotatingLog::open(
            service_logs_dir(),
            SERVICE_LOG_FILE_NAME,
            SERVICE_LOG_MAX_BYTES,
            SERVICE_LOG_MAX_BACKUPS,
        ) {
            Ok(s) => Some(Mutex::new(s)),
            Err(err) => {
                eprintln!(
                    "networkhelper-service: file logger disabled (falling back to stderr): {}",
                    sanitize_log_text(&scrub_secrets(&err))
                );
                None
            }
        }
    } else {
        None
    };

    let _ = tracing_subscriber::registry()
        .with(filter)
        .with(ServiceLogLayer { sink })
        .try_init();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_test_dir(tag: &str) -> PathBuf {
        let id = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        #[cfg(target_os = "windows")]
        let base = if crate::security::win::is_process_elevated() {
            networkhelper_service_protocol::windows_program_data_dir()
        } else {
            std::env::temp_dir()
        };
        #[cfg(not(target_os = "windows"))]
        let base = std::env::temp_dir();
        let dir = base.join(format!(
            "NetworkHelper-ServiceLogTest-{}-{}-{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn service_rotating_log_rotates_and_scrubs_secrets() {
        let root = temp_test_dir("rotate");
        let logs_dir = root.join("logs");
        let mut sink =
            ServiceRotatingLog::open(logs_dir.clone(), "service.log", 1024, 3).expect("open sink");

        let filler = "a".repeat(220);
        for i in 0..25 {
            sink.write_line(&format!(
                "2026-12-06T00:00:00.000Z [INFO] supervisor: cycle={} Authorization: Bearer secret-{} {}\n",
                i, i, filler
            ))
            .expect("write service log");
        }

        assert!(logs_dir.join("service.log").is_file());
        assert!(logs_dir.join("service.log.1").is_file());
        assert!(logs_dir.join("service.log.2").is_file());
        assert!(logs_dir.join("service.log.3").is_file());
        assert!(!logs_dir.join("service.log.4").exists());

        let content = std::fs::read_to_string(logs_dir.join("service.log")).unwrap();
        assert!(content.contains("Bearer [REDACTED]"));
        assert!(!content.contains("secret-"));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn scrub_secrets_and_sanitize_cover_debug_json_kv_basic_and_crlf() {
        assert_eq!(
            scrub_secrets(r#"body="{\"secret\":\"s3cr3t!\",\"ok\":true}""#),
            r#"body="{\"secret\":\"[REDACTED]\",\"ok\":true}""#
        );
        assert_eq!(
            scrub_secrets("url=http://127.0.0.1/events?ticket=tok123&cursor=5"),
            "url=http://127.0.0.1/events?ticket=[REDACTED]&cursor=5"
        );
        assert_eq!(
            scrub_secrets("Endpoint { secret: Some(\"my-secret-val\"), mode: \"service\" }"),
            "Endpoint { secret: Some(\"[REDACTED]\"), mode: \"service\" }"
        );
        assert_eq!(
            scrub_secrets("Authorization: Basic dXNlcjpwYXNz ok"),
            "Authorization: Basic [REDACTED] ok"
        );
        // CamelCase sensitive keys across JSON, debug-escaped JSON, Debug structs, and k=v
        assert_eq!(
            scrub_secrets(
                r#"{"accessToken":"at1","apiKey":"ak1","refreshToken":"rt1","bearerToken":"bt1","controlSecret":"cs1","privateKey":"pk1","clientSecret":"cls1","authToken":"aut1","sessionToken":"st1"}"#
            ),
            r#"{"accessToken":"[REDACTED]","apiKey":"[REDACTED]","refreshToken":"[REDACTED]","bearerToken":"[REDACTED]","controlSecret":"[REDACTED]","privateKey":"[REDACTED]","clientSecret":"[REDACTED]","authToken":"[REDACTED]","sessionToken":"[REDACTED]"}"#
        );
        assert_eq!(
            scrub_secrets(
                "accessToken=a1 refreshToken=r1 bearerToken=b1 controlSecret=c1 privateKey=p1 clientSecret=cs1 authToken=au1 sessionToken=s1"
            ),
            "accessToken=[REDACTED] refreshToken=[REDACTED] bearerToken=[REDACTED] controlSecret=[REDACTED] privateKey=[REDACTED] clientSecret=[REDACTED] authToken=[REDACTED] sessionToken=[REDACTED]"
        );
        let formatted = format_service_log_line(
            "2026-12-06T00:00:00.000Z",
            "WARN",
            "ipc",
            "line1\r\n[INFO] forged\x1b[31mred",
            &[
                ("auth_token".into(), "raw-secret".into()),
                ("secret_source".into(), "env".into()),
            ],
        );
        assert_eq!(formatted.matches('\n').count(), 1);
        assert!(formatted.contains("\\r\\n[INFO] forged\\x1b[31mred"));
        assert!(formatted.contains("auth_token=[REDACTED]"));
        assert!(formatted.contains("secret_source=env"));
        assert!(!formatted.contains("raw-secret"));

        // Truncated quoted secrets (missing closing quote) MUST still be redacted.
        assert_eq!(
            scrub_secrets(r#"{"secret":"truncated-json-secret"#),
            r#"{"secret":"[REDACTED]"#
        );
        assert_eq!(
            scrub_secrets(r#"body="{\"token\":\"truncated-escaped-tok"#),
            r#"body="{\"token\":\"[REDACTED]"#
        );
        assert_eq!(
            scrub_secrets("Endpoint { secret: Some(\"truncated-debug-secret"),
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

    #[test]
    fn verify_safe_backup_slot_rejects_hardlinks() {
        let root = temp_test_dir("hardlink-backup");
        let target = root.join("victim.txt");
        let slot = root.join("service.log.1");
        std::fs::write(&target, "sensitive").unwrap();
        if std::fs::hard_link(&target, &slot).is_ok() {
            let err = verify_safe_backup_slot(&slot).unwrap_err();
            assert!(err.contains("hardlinked"), "unexpected err: {}", err);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rotation_cooldown_preserves_backups_and_continues_appending_when_rotation_blocked() {
        let root = temp_test_dir("cooldown");
        let logs_dir = root.join("logs");
        let mut sink =
            ServiceRotatingLog::open(logs_dir.clone(), "service.log", 1024, 2).expect("open sink");
        std::fs::write(logs_dir.join("service.log.1"), "existing-backup-1\n").unwrap();
        // Plant a directory at staging slot so rotate() fails cleanly.
        std::fs::create_dir(logs_dir.join("service.log.rotating")).unwrap();

        let big = format!("2026-12-06T00:00:00.000Z [INFO] t: {}\n", "z".repeat(600));
        sink.write_line(&big).expect("first write");
        // Second write exceeds max_bytes -> triggers rotate(), fails, sets cooldown, and still appends.
        sink.write_line(&big).expect("second write during cooldown");
        assert!(sink.rotate_retry_after.is_some());
        // Existing backup .1 was NOT destroyed.
        assert_eq!(
            std::fs::read_to_string(logs_dir.join("service.log.1")).unwrap(),
            "existing-backup-1\n"
        );
        // Third write immediately succeeds without retrying rotation.
        sink.write_line(&big).expect("third write under cooldown");

        let _ = std::fs::remove_dir_all(&root);
    }
}
