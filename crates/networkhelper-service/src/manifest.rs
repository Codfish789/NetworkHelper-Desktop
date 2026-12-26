use crate::security::{
    ensure_secure_dir, validate_allowed_client_sid, validate_allowed_client_uid,
};
use networkhelper_service_protocol::{
    default_core_ipc_path, default_install_bin_dir, default_service_state_dir,
    default_system_data_dir,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use thiserror::Error;

const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MAX_BINARY_BYTES: u64 = 256 * 1024 * 1024;

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Error)]
pub enum ManifestError {
    #[error("service manifest unavailable at {0}; reinstall SYSTEM service")]
    Missing(String),
    #[error("pinned binary security verification failed: {0}")]
    Integrity(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("JSON parse error: {0}")]
    Json(#[from] serde_json::Error),
}

/// Root/Administrator-owned immutable manifest pinning the exact NetworkHelper-Core binary,
/// its SHA-256 digest, data directory, loopback/IPC endpoints, and authorized interactive desktop principal.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceManifest {
    pub core_binary: PathBuf,
    pub core_sha256: String,
    pub data_dir: PathBuf,
    pub control_listen: String,
    pub control_ipc: Option<String>,
    #[serde(default)]
    pub allowed_client_sid: Option<String>,
    #[serde(default)]
    pub allowed_client_uid: Option<u32>,
}

/// Holds an open non-write-shared handle to the verified binary across spawn to close TOCTOU races.
pub struct VerifiedBinary {
    pub path: PathBuf,
    pub _lock_handle: std::fs::File,
}

pub fn manifest_path() -> PathBuf {
    default_service_state_dir().join("service-manifest.json")
}

pub fn compute_reader_sha256<R: Read>(mut reader: R) -> Result<String, ManifestError> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = reader.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn compute_file_sha256(path: &Path) -> Result<String, ManifestError> {
    let file = open_verified_readonly(path)?;
    compute_reader_sha256(file)
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Validates that `listen` is `"off"` or a strict loopback TCP socket address (`127.0.0.1:PORT` / `[::1]:PORT` / `localhost:PORT`).
pub fn validate_loopback_listen(listen: &str) -> Result<(), ManifestError> {
    let trimmed = listen.trim();
    if trimmed.eq_ignore_ascii_case("off") {
        return Ok(());
    }
    if let Ok(sock) = trimmed.parse::<SocketAddr>() {
        if sock.ip().is_loopback() && sock.port() > 0 {
            return Ok(());
        }
        return Err(ManifestError::Integrity(format!(
            "controlListen '{}' must bind strictly to loopback",
            trimmed
        )));
    }
    if let Some((host, port_s)) = trimmed.rsplit_once(':') {
        let port: u16 = port_s.parse().map_err(|_| {
            ManifestError::Integrity(format!("invalid port in controlListen '{}'", trimmed))
        })?;
        if host.eq_ignore_ascii_case("localhost") && port > 0 {
            return Ok(());
        }
    }
    Err(ManifestError::Integrity(format!(
        "controlListen '{}' is not a valid loopback host:port",
        trimmed
    )))
}

pub(crate) fn open_verified_readonly(path: &Path) -> Result<std::fs::File, ManifestError> {
    #[cfg(target_os = "windows")]
    {
        crate::security::win::open_verified_readonly_file(path).map_err(|err| match err {
            crate::security::win::ReadonlyOpenError::Io(e) => ManifestError::Io(e),
            crate::security::win::ReadonlyOpenError::Integrity(msg) => {
                ManifestError::Integrity(msg)
            }
        })
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let file = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(ManifestError::Io)?;
        let meta = file.metadata().map_err(ManifestError::Io)?;
        if !meta.is_file() {
            return Err(ManifestError::Integrity(format!(
                "refusing non-regular file {}",
                path.display()
            )));
        }
        if meta.nlink() > 1 {
            return Err(ManifestError::Integrity(format!(
                "refusing hardlinked file {} (links={})",
                path.display(),
                meta.nlink()
            )));
        }
        Ok(file)
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        std::fs::File::open(path).map_err(ManifestError::Io)
    }
}

/// Validates install CLI arguments and verifies the source `networkhelper-core` binary BEFORE
/// stopping or removing any currently running service instance.
pub fn validate_install_args(
    explicit_core_src: Option<&Path>,
    allowed_client_sid: Option<&str>,
    allowed_client_uid: Option<u32>,
) -> Result<(), String> {
    if let Some(sid) = allowed_client_sid {
        validate_allowed_client_sid(sid)?;
    }
    if let Some(uid) = allowed_client_uid {
        validate_allowed_client_uid(uid)?;
    }
    let core_name = if cfg!(target_os = "windows") {
        "networkhelper-core.exe"
    } else {
        "networkhelper-core"
    };
    match explicit_core_src {
        Some(p) => {
            let meta = std::fs::symlink_metadata(p)
                .map_err(|e| format!("explicit --core-src {} unreadable: {}", p.display(), e))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "explicit --core-src {} must be a regular non-symlink file",
                    p.display()
                ));
            }
        }
        None => {
            let cur_exe =
                std::env::current_exe().map_err(|e| format!("resolve current_exe: {}", e))?;
            let found = cur_exe
                .parent()
                .map(|d| d.join(core_name))
                .filter(|p| {
                    std::fs::symlink_metadata(p)
                        .map(|m| !m.file_type().is_symlink() && m.is_file())
                        .unwrap_or(false)
                })
                .is_some();
            if !found {
                return Err(format!(
                    "{} not found beside service binary (pass --core-src <path> during install)",
                    core_name
                ));
            }
        }
    }
    Ok(())
}

/// Verifies that the pinned core binary and its parent directory are non-symlink, admin/root write-protected,
/// contained inside `trusted_dir`, and match the exact recorded SHA-256 digest using a single open handle
/// (closing TOCTOU windows between hash check and process launch).
pub fn verify_pinned_binary(
    manifest: &ServiceManifest,
    trusted_dir: &Path,
) -> Result<VerifiedBinary, ManifestError> {
    let bin = &manifest.core_binary;
    if !bin.is_absolute() {
        return Err(ManifestError::Integrity(
            "pinned core binary path must be absolute".into(),
        ));
    }
    let dir_meta = std::fs::symlink_metadata(trusted_dir)?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return Err(ManifestError::Integrity(
            "trusted install directory is missing or symlinked".into(),
        ));
    }

    let meta = std::fs::symlink_metadata(bin)?;
    if meta.file_type().is_symlink() {
        return Err(ManifestError::Integrity(
            "refusing symlink pinned core binary".into(),
        ));
    }
    if !meta.is_file() {
        return Err(ManifestError::Integrity(
            "pinned core binary is not a regular file".into(),
        ));
    }

    // Run reparse-point/symlink and ancestor Owner/DACL verification BEFORE canonicalize()
    // so junctions or symlinked ancestors are evaluated on the raw paths rather than resolved targets.
    #[cfg(unix)]
    {
        crate::security::unix_sec::verify_root_write_protected(trusted_dir)
            .map_err(ManifestError::Integrity)?;
        crate::security::unix_sec::verify_root_write_protected(bin)
            .map_err(ManifestError::Integrity)?;
    }
    #[cfg(target_os = "windows")]
    {
        crate::security::win::verify_admin_write_protected(trusted_dir, false)
            .map_err(ManifestError::Integrity)?;
        crate::security::win::verify_admin_write_protected(bin, false)
            .map_err(ManifestError::Integrity)?;
    }

    let canon_dir = trusted_dir
        .canonicalize()
        .map_err(|e| ManifestError::Integrity(format!("trusted install dir invalid: {}", e)))?;
    let canon_bin = bin
        .canonicalize()
        .map_err(|e| ManifestError::Integrity(format!("canonicalize core binary: {}", e)))?;
    if !canon_bin.starts_with(&canon_dir) {
        return Err(ManifestError::Integrity(format!(
            "core binary {} escapes trusted install dir {}",
            canon_bin.display(),
            canon_dir.display()
        )));
    }

    #[cfg(unix)]
    {
        crate::security::unix_sec::verify_root_write_protected(&canon_dir)
            .map_err(ManifestError::Integrity)?;
        crate::security::unix_sec::verify_root_write_protected(&canon_bin)
            .map_err(ManifestError::Integrity)?;
    }
    #[cfg(target_os = "windows")]
    {
        crate::security::win::verify_admin_write_protected(&canon_dir, false)
            .map_err(ManifestError::Integrity)?;
        crate::security::win::verify_admin_write_protected(&canon_bin, false)
            .map_err(ManifestError::Integrity)?;
    }

    let expected = manifest.core_sha256.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ManifestError::Integrity(
            "manifest missing valid 64-hex SHA-256 digest".into(),
        ));
    }

    let mut file = open_verified_readonly(&canon_bin)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let fd_meta = file.metadata()?;
        if fd_meta.dev() != meta.dev() || fd_meta.ino() != meta.ino() {
            return Err(ManifestError::Integrity(
                "core binary inode changed during verification (TOCTOU detected)".into(),
            ));
        }
    }

    let actual = compute_reader_sha256(&mut file)?;
    if !constant_time_eq(actual.as_bytes(), expected.as_bytes()) {
        return Err(ManifestError::Integrity(format!(
            "SHA-256 mismatch for {}: expected {}, computed {}",
            canon_bin.display(),
            expected,
            actual
        )));
    }
    Ok(VerifiedBinary {
        path: canon_bin,
        _lock_handle: file,
    })
}

pub fn load_manifest(path: &Path) -> Result<ServiceManifest, ManifestError> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(ManifestError::Missing(path.display().to_string()));
        }
        Err(e) => return Err(ManifestError::Io(e)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(ManifestError::Integrity(format!(
            "refusing non-regular or symlinked manifest {}",
            path.display()
        )));
    }
    if meta.len() > MAX_MANIFEST_BYTES {
        return Err(ManifestError::Integrity(format!(
            "manifest {} exceeds {} byte limit",
            path.display(),
            MAX_MANIFEST_BYTES
        )));
    }

    #[cfg(unix)]
    {
        if let Some(parent) = path.parent() {
            crate::security::unix_sec::verify_root_write_protected(parent)
                .map_err(ManifestError::Integrity)?;
        }
        crate::security::unix_sec::verify_root_write_protected(path)
            .map_err(ManifestError::Integrity)?;
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(parent) = path.parent() {
            crate::security::win::verify_admin_write_protected(parent, false)
                .map_err(ManifestError::Integrity)?;
        }
        crate::security::win::verify_admin_write_protected(path, false)
            .map_err(ManifestError::Integrity)?;
    }

    let mut raw = String::new();
    let f = open_verified_readonly(path)?;
    f.take(MAX_MANIFEST_BYTES + 1).read_to_string(&mut raw)?;
    if (raw.len() as u64) > MAX_MANIFEST_BYTES {
        return Err(ManifestError::Integrity(format!(
            "manifest {} exceeds {} byte limit",
            path.display(),
            MAX_MANIFEST_BYTES
        )));
    }
    let parsed: ServiceManifest = serde_json::from_str(&raw)?;

    if !parsed.data_dir.is_absolute() {
        return Err(ManifestError::Integrity(
            "manifest dataDir must be an absolute path".into(),
        ));
    }
    if let Ok(dm) = std::fs::symlink_metadata(&parsed.data_dir) {
        if dm.file_type().is_symlink() || !dm.is_dir() {
            return Err(ManifestError::Integrity(
                "manifest dataDir must be an existing non-symlink directory".into(),
            ));
        }
        #[cfg(unix)]
        crate::security::unix_sec::verify_root_write_protected(&parsed.data_dir)
            .map_err(ManifestError::Integrity)?;
        #[cfg(target_os = "windows")]
        crate::security::win::verify_admin_write_protected(&parsed.data_dir, false)
            .map_err(ManifestError::Integrity)?;
    } else {
        #[cfg(target_os = "windows")]
        crate::security::win::verify_no_reparse_ancestors(&parsed.data_dir)
            .map_err(ManifestError::Integrity)?;
    }
    validate_loopback_listen(&parsed.control_listen)?;
    if let Some(ref sid) = parsed.allowed_client_sid {
        validate_allowed_client_sid(sid).map_err(ManifestError::Integrity)?;
    }
    if let Some(uid) = parsed.allowed_client_uid {
        validate_allowed_client_uid(uid).map_err(ManifestError::Integrity)?;
    }
    Ok(parsed)
}

fn create_exclusive_temp_file(
    parent: &Path,
    base_name: &str,
    admin_private: bool,
) -> Result<(PathBuf, std::fs::File), ManifestError> {
    let _ = admin_private;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for _ in 0..8 {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(
            ".{}.tmp.{}.{}.{}",
            base_name,
            std::process::id(),
            nanos,
            seq
        ));
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(if admin_private { 0o600 } else { 0o755 });
        }
        match opts.open(&tmp) {
            Ok(file) => return Ok((tmp, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(ManifestError::Io(e)),
        }
    }
    Err(ManifestError::Integrity(
        "failed to allocate unique temporary file".into(),
    ))
}

#[cfg(target_os = "windows")]
fn is_transient_windows_replace_lock(err: &std::io::Error) -> bool {
    const ERROR_ACCESS_DENIED: i32 = 5;
    const ERROR_SHARING_VIOLATION: i32 = 32;
    matches!(
        err.raw_os_error(),
        Some(ERROR_ACCESS_DENIED) | Some(ERROR_SHARING_VIOLATION)
    ) || err.kind() == std::io::ErrorKind::PermissionDenied
}

#[cfg(target_os = "windows")]
fn replace_file_with_retry_and_fallback<FReplace, FRenameAside>(
    tmp: &Path,
    dst: &Path,
    backoff_ms: &[u64],
    mut do_replace: FReplace,
    mut do_rename_aside: FRenameAside,
) -> Result<(), std::io::Error>
where
    FReplace: FnMut(&Path, &Path) -> Result<(), std::io::Error>,
    FRenameAside: FnMut(&Path) -> Result<PathBuf, std::io::Error>,
{
    let mut last_err: Option<std::io::Error> = None;
    for (idx, &delay_ms) in std::iter::once(&0u64).chain(backoff_ms.iter()).enumerate() {
        if idx > 0 && delay_ms > 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay_ms));
        }
        match do_replace(tmp, dst) {
            Ok(()) => return Ok(()),
            Err(err) if is_transient_windows_replace_lock(&err) => {
                last_err = Some(err);
            }
            Err(err) => return Err(err),
        }
    }

    // Still locked after retries (e.g. Defender/image-mapping lock on the existing target):
    // rename the locked file aside to a unique `.del.<pid>` sibling and queue delayed reboot
    // deletion ONLY on the renamed path — NEVER schedule reboot deletion on canonical `dst`.
    if let Ok(meta) = std::fs::symlink_metadata(dst) {
        if !meta.file_type().is_symlink() && meta.is_file() {
            match do_rename_aside(dst) {
                Ok(_renamed) => return do_replace(tmp, dst),
                Err(rename_err) => {
                    return Err(last_err.unwrap_or(rename_err));
                }
            }
        }
    }

    Err(last_err.unwrap_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "failed to replace locked target file",
        )
    }))
}

fn finalize_temp_file(tmp: &Path, dst: &Path, admin_private: bool) -> Result<(), ManifestError> {
    if let Ok(meta) = std::fs::symlink_metadata(dst) {
        if meta.file_type().is_symlink() {
            return Err(ManifestError::Integrity(format!(
                "refusing to replace symlink target {}",
                dst.display()
            )));
        }
    }
    #[cfg(unix)]
    {
        let mode = if admin_private { 0o600 } else { 0o755 };
        let owner = if crate::security::unix_sec::current_euid() == 0 {
            Some((0, 0))
        } else {
            None
        };
        crate::security::unix_sec::harden_path_fd(tmp, Some(false), mode, owner)
            .map_err(ManifestError::Integrity)?;
    }
    #[cfg(target_os = "windows")]
    {
        if crate::security::win::is_process_elevated() {
            if admin_private {
                crate::security::win::apply_admin_private_acl(tmp)
                    .map_err(ManifestError::Integrity)?;
            } else {
                crate::security::win::apply_install_readonly_acl(tmp)
                    .map_err(ManifestError::Integrity)?;
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        replace_file_with_retry_and_fallback(
            tmp,
            dst,
            &[50, 100, 200, 350, 500],
            crate::security::win::atomic_replace_file,
            crate::security::win::rename_and_schedule_delete_on_reboot,
        )?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::rename(tmp, dst)?;
    }
    Ok(())
}

fn atomic_write_file(path: &Path, data: &[u8], admin_private: bool) -> Result<(), ManifestError> {
    let parent = path.parent().ok_or_else(|| {
        ManifestError::Integrity(format!("target {} has no parent directory", path.display()))
    })?;
    ensure_secure_dir(parent, admin_private).map_err(ManifestError::Integrity)?;

    let base_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let (tmp, mut file) = create_exclusive_temp_file(parent, base_name, admin_private)?;
    let write_res = (|| -> Result<(), ManifestError> {
        file.write_all(data)?;
        file.sync_all()?;
        drop(file);
        finalize_temp_file(&tmp, path, admin_private)
    })();
    if write_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    write_res
}

pub fn save_manifest(path: &Path, manifest: &ServiceManifest) -> Result<(), ManifestError> {
    let raw = serde_json::to_string_pretty(manifest)?;
    atomic_write_file(path, raw.as_bytes(), true)
}

fn apply_installed_binary_acl(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        if crate::security::win::is_process_elevated() {
            crate::security::win::apply_install_readonly_acl(path)?;
        }
    }
    #[cfg(unix)]
    {
        let owner = if crate::security::unix_sec::current_euid() == 0 {
            Some((0, 0))
        } else {
            None
        };
        crate::security::unix_sec::harden_path_fd(path, Some(false), 0o755, owner)?;
    }
    Ok(())
}

pub(crate) fn atomic_copy_binary(src: &Path, dst: &Path) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(src)
        .map_err(|e| format!("stat binary {}: {}", src.display(), e))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "refusing non-regular or symlinked binary source {}",
            src.display()
        ));
    }
    if meta.len() > MAX_BINARY_BYTES {
        return Err(format!(
            "binary source {} exceeds {} MiB cap",
            src.display(),
            MAX_BINARY_BYTES / (1024 * 1024)
        ));
    }

    let parent = dst
        .parent()
        .ok_or_else(|| format!("target {} has no parent directory", dst.display()))?;
    ensure_secure_dir(parent, false)?;

    let mut reader =
        open_verified_readonly(src).map_err(|e| format!("open binary {}: {}", src.display(), e))?;
    let base_name = dst.file_name().and_then(|n| n.to_str()).unwrap_or("binary");
    let (tmp, mut writer) = create_exclusive_temp_file(parent, base_name, false)
        .map_err(|e| format!("create temp for {}: {}", dst.display(), e))?;

    let copy_res = (|| -> Result<(), String> {
        let mut buf = [0u8; 64 * 1024];
        let mut total: u64 = 0;
        loop {
            let n = reader
                .read(&mut buf)
                .map_err(|e| format!("read {}: {}", src.display(), e))?;
            if n == 0 {
                break;
            }
            total = total.saturating_add(n as u64);
            if total > MAX_BINARY_BYTES {
                return Err(format!(
                    "binary source {} exceeded {} MiB stream limit",
                    src.display(),
                    MAX_BINARY_BYTES / (1024 * 1024)
                ));
            }
            writer
                .write_all(&buf[..n])
                .map_err(|e| format!("write temp {}: {}", tmp.display(), e))?;
        }
        writer
            .sync_all()
            .map_err(|e| format!("sync temp {}: {}", tmp.display(), e))?;
        drop(writer);
        finalize_temp_file(&tmp, dst, false)
            .map_err(|e| format!("install binary to {}: {}", dst.display(), e))
    })();
    if copy_res.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    copy_res
}

/// Copies the service executable and networkhelper-core binary atomically into the root/Administrator-owned
/// installation directory, locks down directory/file ACLs, and writes the pinned SHA-256 manifest.
pub fn install_pinned_binaries(
    explicit_core_src: Option<&Path>,
    allowed_client_sid: Option<&str>,
    allowed_client_uid: Option<u32>,
) -> Result<(PathBuf, ServiceManifest), String> {
    let install_dir = default_install_bin_dir();
    let state_dir = default_service_state_dir();
    let data_dir = default_system_data_dir();

    // Preserve previously authorized desktop user principal across silent upgrades
    // (e.g. OS package manager or SYSTEM-context installer hook) when no new principal is supplied.
    let prior_manifest = load_manifest(&manifest_path()).ok();

    ensure_secure_dir(&install_dir, false)?;
    ensure_secure_dir(&state_dir, true)?;
    ensure_secure_dir(&data_dir, true)?;
    cleanup_stale_delayed_delete_files(&install_dir);

    let cur_exe = std::env::current_exe().map_err(|e| format!("resolve current_exe: {}", e))?;
    let svc_name = if cfg!(target_os = "windows") {
        "networkhelper-service.exe"
    } else {
        "networkhelper-service"
    };
    let core_name = if cfg!(target_os = "windows") {
        "networkhelper-core.exe"
    } else {
        "networkhelper-core"
    };

    let installed_svc = install_dir.join(svc_name);
    if cur_exe.canonicalize().ok() != installed_svc.canonicalize().ok() {
        atomic_copy_binary(&cur_exe, &installed_svc)?;
    } else {
        apply_installed_binary_acl(&installed_svc)?;
    }

    // Fail closed if --core-src was explicitly supplied but missing/symlinked!
    let core_src = match explicit_core_src {
        Some(p) => {
            let meta = std::fs::symlink_metadata(p)
                .map_err(|e| format!("explicit --core-src {} unreadable: {}", p.display(), e))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(format!(
                    "explicit --core-src {} must be a regular non-symlink file",
                    p.display()
                ));
            }
            p.to_path_buf()
        }
        None => cur_exe
            .parent()
            .map(|d| d.join(core_name))
            .filter(|p| {
                std::fs::symlink_metadata(p)
                    .map(|m| !m.file_type().is_symlink() && m.is_file())
                    .unwrap_or(false)
            })
            .ok_or_else(|| {
                format!(
                    "{} not found beside service binary (pass --core-src <path> during install)",
                    core_name
                )
            })?,
    };

    let installed_core = install_dir.join(core_name);
    if core_src.canonicalize().ok() != installed_core.canonicalize().ok() {
        atomic_copy_binary(&core_src, &installed_core)?;
    } else {
        apply_installed_binary_acl(&installed_core)?;
    }

    let core_sha256 = compute_file_sha256(&installed_core)
        .map_err(|e| format!("hash installed core binary: {}", e))?;

    let validated_sid = match allowed_client_sid {
        Some(raw) => Some(validate_allowed_client_sid(raw)?),
        None => {
            #[cfg(target_os = "windows")]
            {
                crate::security::win::current_user_sid_string()
                    .and_then(|s| validate_allowed_client_sid(&s).ok())
                    .or_else(|| {
                        prior_manifest
                            .as_ref()
                            .and_then(|m| m.allowed_client_sid.clone())
                    })
            }
            #[cfg(not(target_os = "windows"))]
            {
                prior_manifest
                    .as_ref()
                    .and_then(|m| m.allowed_client_sid.clone())
            }
        }
    };
    #[cfg(unix)]
    let detected_uid = crate::security::unix_sec::detect_invoking_desktop_uid();
    #[cfg(not(unix))]
    let detected_uid: Option<u32> = None;
    let prior_uid = prior_manifest.as_ref().and_then(|m| m.allowed_client_uid);
    let validated_uid = resolve_allowed_client_uid(allowed_client_uid, detected_uid, prior_uid)?;

    let manifest = ServiceManifest {
        core_binary: installed_core,
        core_sha256,
        data_dir,
        control_listen: "127.0.0.1:35566".to_string(),
        control_ipc: default_core_ipc_path(),
        allowed_client_sid: validated_sid,
        allowed_client_uid: validated_uid,
    };
    save_manifest(&manifest_path(), &manifest)
        .map_err(|e| format!("write service manifest: {}", e))?;

    Ok((installed_svc, manifest))
}

fn resolve_allowed_client_uid(
    explicit: Option<u32>,
    detected: Option<u32>,
    prior: Option<u32>,
) -> Result<Option<u32>, String> {
    match explicit {
        Some(u) => {
            let valid = validate_allowed_client_uid(u)?;
            // Never let `--allowed-uid 0` (e.g., non-interactive root package upgrade) overwrite
            // a non-zero desktop user UID preserved from prior_manifest.
            if valid == 0 {
                if let Some(prev) = prior.filter(|&p| p > 0) {
                    return Ok(Some(prev));
                }
            }
            Ok(Some(valid))
        }
        None => Ok(detected.or(prior)),
    }
}

pub(crate) fn is_safe_uninstall_file(path: &Path) -> bool {
    #[cfg(target_os = "windows")]
    {
        if networkhelper_service_protocol::win_hardening::validate_local_disk_path(path).is_err() {
            return false;
        }
        if networkhelper_service_protocol::win_hardening::verify_no_reparse_ancestors(path).is_err()
        {
            return false;
        }
        matches!(
            networkhelper_service_protocol::win_hardening::verify_non_reparse_no_hardlink(path),
            Ok(false)
        )
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        for anc in path.ancestors().skip(1) {
            if anc.as_os_str().is_empty() {
                break;
            }
            let Ok(ameta) = std::fs::symlink_metadata(anc) else {
                return false;
            };
            if ameta.file_type().is_symlink() {
                let allowed_macos_root_link = cfg!(target_os = "macos") && ameta.uid() == 0;
                if !allowed_macos_root_link {
                    return false;
                }
            }
        }
        let Ok(meta) = std::fs::symlink_metadata(path) else {
            return false;
        };
        !meta.file_type().is_symlink() && meta.is_file() && meta.nlink() == 1
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        std::fs::symlink_metadata(path)
            .map(|m| !m.file_type().is_symlink() && m.is_file())
            .unwrap_or(false)
    }
}

fn cleanup_stale_delayed_delete_files(install_dir: &Path) {
    #[cfg(target_os = "windows")]
    if networkhelper_service_protocol::win_hardening::validate_local_disk_path(install_dir).is_err()
        || networkhelper_service_protocol::win_hardening::verify_no_reparse_ancestors(install_dir)
            .is_err()
    {
        return;
    }
    let Ok(entries) = std::fs::read_dir(install_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        if name_str.contains(".del.") {
            let candidate = entry.path();
            if is_safe_uninstall_file(&candidate) {
                let _ = std::fs::remove_file(candidate);
            }
        }
    }
}

/// Removes installed service manifest and pinned binaries on uninstall while preserving user `data_dir`.
pub fn cleanup_installed_artifacts() {
    let mp = manifest_path();
    if is_safe_uninstall_file(&mp) {
        let _ = std::fs::remove_file(&mp);
    }

    let install_dir = default_install_bin_dir();
    let core_name = if cfg!(target_os = "windows") {
        "networkhelper-core.exe"
    } else {
        "networkhelper-core"
    };
    let svc_name = if cfg!(target_os = "windows") {
        "networkhelper-service.exe"
    } else {
        "networkhelper-service"
    };
    let core_path = install_dir.join(core_name);
    if is_safe_uninstall_file(&core_path) {
        let _ = std::fs::remove_file(&core_path);
    }
    let svc_path = install_dir.join(svc_name);
    if is_safe_uninstall_file(&svc_path) && std::fs::remove_file(&svc_path).is_err() {
        #[cfg(target_os = "windows")]
        if is_safe_uninstall_file(&svc_path) {
            // Rename the running binary to a unique `.del.<pid>` sibling BEFORE scheduling
            // reboot deletion so reinstalling before reboot is never bricked on next boot.
            let _ = crate::security::win::rename_and_schedule_delete_on_reboot(&svc_path);
        }
    }
    cleanup_stale_delayed_delete_files(&install_dir);
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TempDirCleanup(PathBuf);
    impl Drop for TempDirCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn verify_pinned_binary_enforces_sha256_and_containment() {
        #[cfg(target_os = "windows")]
        let elevated = crate::security::win::is_process_elevated();
        #[cfg(not(target_os = "windows"))]
        let elevated = false;

        // When running elevated on Windows (e.g., CI runners), verify that a binary inside a
        // user-writable ancestor chain (`%TEMP%`) is rejected by ancestor ACL verification.
        #[cfg(target_os = "windows")]
        if elevated {
            let user_tmp =
                std::env::temp_dir().join(format!("nh-manifest-untrusted-{}", std::process::id()));
            let _guard = TempDirCleanup(user_tmp.clone());
            let _ = std::fs::remove_dir_all(&user_tmp);
            std::fs::create_dir_all(&user_tmp).unwrap();
            let bin = user_tmp.join("fake-core.bin");
            std::fs::write(&bin, b"networkhelper-core-binary-content").unwrap();
            crate::security::win::apply_install_readonly_acl(&user_tmp).unwrap();
            crate::security::win::apply_install_readonly_acl(&bin).unwrap();
            let digest = compute_file_sha256(&bin).unwrap();
            let untrusted_manifest = ServiceManifest {
                core_binary: bin,
                core_sha256: digest,
                data_dir: user_tmp.join("data"),
                control_listen: "127.0.0.1:35566".into(),
                control_ipc: None,
                allowed_client_sid: None,
                allowed_client_uid: None,
            };
            assert!(
                verify_pinned_binary(&untrusted_manifest, &user_tmp).is_err(),
                "elevated Windows verification must reject files under user-owned ancestor trees"
            );
        }

        // Use a privileged root (`%ProgramData%\NetworkHelper-Test-<pid>`) when elevated on Windows
        // so the full ancestor chain (`C:\ProgramData`) is admin-owned; otherwise use temp_dir.
        let base_root = if elevated {
            std::env::var_os("ProgramData")
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir)
                .join(format!("NetworkHelper-Test-{}", std::process::id()))
        } else {
            std::env::temp_dir().join(format!("nh-manifest-test-{}", std::process::id()))
        };
        let _cleanup = TempDirCleanup(base_root.clone());
        let _ = std::fs::remove_dir_all(&base_root);
        let dir = base_root.join("bin");
        std::fs::create_dir_all(&dir).unwrap();

        let bin = dir.join("fake-core.bin");
        std::fs::write(&bin, b"networkhelper-core-binary-content").unwrap();
        let digest = compute_file_sha256(&bin).unwrap();

        let manifest = ServiceManifest {
            core_binary: bin.clone(),
            core_sha256: digest.clone(),
            data_dir: base_root.join("data"),
            control_listen: "127.0.0.1:35566".into(),
            control_ipc: None,
            allowed_client_sid: None,
            allowed_client_uid: None,
        };
        #[cfg(target_os = "windows")]
        if elevated {
            // Unhardened parent/leaf directories must fail closed when running elevated.
            assert!(verify_pinned_binary(&manifest, &dir).is_err());
            // Hardening only the leaf while leaving `NetworkHelper-Test-*` unhardened must STILL fail!
            crate::security::win::apply_install_readonly_acl(&dir).unwrap();
            crate::security::win::apply_install_readonly_acl(&bin).unwrap();
            assert!(
                verify_pinned_binary(&manifest, &dir).is_err(),
                "unhardened NetworkHelper parent directory must fail ancestor ACL check"
            );
            // Hardening the owned tree via ensure_secure_dir must pass!
            ensure_secure_dir(&dir, false).unwrap();
            crate::security::win::apply_install_readonly_acl(&bin).unwrap();
        }
        assert!(verify_pinned_binary(&manifest, &dir).is_ok());

        // Tampered hash must be rejected
        let mut bad_hash = manifest.clone();
        bad_hash.core_sha256 = "0".repeat(64);
        assert!(verify_pinned_binary(&bad_hash, &dir).is_err());

        // Escaping trusted install dir must be rejected
        let outside_dir = dir.join("subdir");
        std::fs::create_dir_all(&outside_dir).unwrap();
        assert!(verify_pinned_binary(&manifest, &outside_dir).is_err());
    }

    #[test]
    fn validates_loopback_listen_strictly() {
        assert!(validate_loopback_listen("127.0.0.1:35566").is_ok());
        assert!(validate_loopback_listen("[::1]:35566").is_ok());
        assert!(validate_loopback_listen("localhost:35566").is_ok());
        assert!(validate_loopback_listen("off").is_ok());
        assert!(validate_loopback_listen("0.0.0.0:35566").is_err());
        assert!(validate_loopback_listen("192.168.1.5:35566").is_err());
        assert!(validate_loopback_listen("127.0.0.1:0").is_err());
    }

    #[test]
    fn allowed_uid_zero_never_overwrites_nonzero_prior_manifest_uid() {
        assert_eq!(
            resolve_allowed_client_uid(Some(0), None, Some(1000)).unwrap(),
            Some(1000)
        );
        assert_eq!(
            resolve_allowed_client_uid(Some(0), None, None).unwrap(),
            Some(0)
        );
        assert_eq!(
            resolve_allowed_client_uid(Some(1001), None, Some(1000)).unwrap(),
            Some(1001)
        );
        assert_eq!(
            resolve_allowed_client_uid(None, None, Some(1000)).unwrap(),
            Some(1000)
        );
        assert_eq!(
            resolve_allowed_client_uid(None, Some(1002), Some(1000)).unwrap(),
            Some(1002)
        );
        assert!(resolve_allowed_client_uid(Some(65534), None, Some(1000)).is_err());
        assert!(resolve_allowed_client_uid(Some(u32::MAX), None, Some(1000)).is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_replace_retries_on_sharing_violation_and_falls_back_to_rename_aside() {
        let dir =
            std::env::temp_dir().join(format!("nh-manifest-replace-retry-{}", std::process::id()));
        let _guard = TempDirCleanup(dir.clone());
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let tmp = dir.join("new.tmp");
        let dst = dir.join("networkhelper-service.exe");
        std::fs::write(&tmp, b"new-binary").unwrap();
        std::fs::write(&dst, b"old-binary").unwrap();

        let replace_attempts = std::cell::Cell::new(0usize);
        let renamed_aside = std::cell::Cell::new(false);
        replace_file_with_retry_and_fallback(
            &tmp,
            &dst,
            &[0, 0],
            |src, target| {
                replace_attempts.set(replace_attempts.get() + 1);
                if !renamed_aside.get() {
                    return Err(std::io::Error::from_raw_os_error(32)); // ERROR_SHARING_VIOLATION
                }
                crate::security::win::atomic_replace_file(src, target)
            },
            |target| {
                renamed_aside.set(true);
                let moved = crate::security::win::rename_for_delayed_delete(target)
                    .expect("rename aside succeeds");
                assert!(moved.is_file());
                let _ = std::fs::remove_file(&moved);
                Ok(moved)
            },
        )
        .expect("replace succeeds after rename-aside fallback");

        assert_eq!(replace_attempts.get(), 4);
        assert!(renamed_aside.get());
        assert_eq!(std::fs::read(&dst).unwrap(), b"new-binary");

        // When rename-aside itself fails, fail cleanly WITHOUT retrying replace or queueing canonical dst.
        let fail_tmp = dir.join("fail.tmp");
        std::fs::write(&fail_tmp, b"v3").unwrap();
        let fail_attempts = std::cell::Cell::new(0usize);
        let fail_res = replace_file_with_retry_and_fallback(
            &fail_tmp,
            &dst,
            &[0],
            |_, _| {
                fail_attempts.set(fail_attempts.get() + 1);
                Err(std::io::Error::from_raw_os_error(32))
            },
            |_| Err(std::io::Error::from_raw_os_error(5)),
        );
        assert!(fail_res.is_err());
        assert_eq!(fail_attempts.get(), 2);
        assert_eq!(std::fs::read(&dst).unwrap(), b"new-binary");
    }

    #[test]
    fn is_safe_uninstall_file_accepts_regular_files_and_rejects_hardlinks_and_dirs() {
        let dir = std::env::temp_dir().join(format!(
            "nh-manifest-uninstall-safety-{}",
            std::process::id()
        ));
        let _guard = TempDirCleanup(dir.clone());
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let regular = dir.join("networkhelper-core.exe");
        std::fs::write(&regular, b"bin").unwrap();
        assert!(is_safe_uninstall_file(&regular));
        assert!(!is_safe_uninstall_file(&dir));

        let victim = dir.join("victim.dat");
        let hardlink = dir.join("networkhelper-service.exe.del.1");
        std::fs::write(&victim, b"important").unwrap();
        if std::fs::hard_link(&victim, &hardlink).is_ok() {
            assert!(
                !is_safe_uninstall_file(&hardlink),
                "hardlinked artifact must be refused before deletion"
            );
            cleanup_stale_delayed_delete_files(&dir);
            assert!(
                hardlink.exists(),
                "cleanup_stale_delayed_delete_files must NOT delete hardlinked files"
            );
        }
    }
}
