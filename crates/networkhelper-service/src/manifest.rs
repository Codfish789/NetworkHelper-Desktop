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

fn open_verified_readonly(path: &Path) -> Result<std::fs::File, ManifestError> {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::fs::OpenOptionsExt;
        if crate::security::win::is_reparse_point(path).map_err(ManifestError::Integrity)? {
            return Err(ManifestError::Integrity(format!(
                "refusing reparse point {}",
                path.display()
            )));
        }
        // FILE_SHARE_READ only (0x1): blocks concurrent writers/renamers/deleters while hashing & spawning!
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x0000_0001)
            .open(path)
            .map_err(ManifestError::Io)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(path)
            .map_err(ManifestError::Io)
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        std::fs::File::open(path).map_err(ManifestError::Io)
    }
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
        crate::security::unix_sec::chmod_path(tmp, mode).map_err(ManifestError::Integrity)?;
        if crate::security::unix_sec::current_euid() == 0 {
            crate::security::unix_sec::chown_path(tmp, 0, 0).map_err(ManifestError::Integrity)?;
        }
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
        crate::security::win::atomic_replace_file(tmp, dst)?;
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
        crate::security::unix_sec::chmod_path(path, 0o755)?;
        if crate::security::unix_sec::current_euid() == 0 {
            crate::security::unix_sec::chown_path(path, 0, 0)?;
        }
    }
    Ok(())
}

fn atomic_copy_binary(src: &Path, dst: &Path) -> Result<(), String> {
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

    ensure_secure_dir(&install_dir, false)?;
    ensure_secure_dir(&state_dir, true)?;
    ensure_secure_dir(&data_dir, true)?;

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
            }
            #[cfg(not(target_os = "windows"))]
            {
                None
            }
        }
    };
    let validated_uid = match allowed_client_uid {
        Some(u) => Some(validate_allowed_client_uid(u)?),
        None => {
            #[cfg(unix)]
            {
                crate::security::unix_sec::detect_invoking_desktop_uid()
            }
            #[cfg(not(unix))]
            {
                None
            }
        }
    };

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

/// Removes installed service manifest and pinned binaries on uninstall while preserving user `data_dir`.
pub fn cleanup_installed_artifacts() {
    let mp = manifest_path();
    let _ = std::fs::remove_file(&mp);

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
    let _ = std::fs::remove_file(install_dir.join(core_name));
    let svc_path = install_dir.join(svc_name);
    if std::fs::remove_file(&svc_path).is_err() {
        #[cfg(target_os = "windows")]
        if svc_path.exists() {
            crate::security::win::schedule_delete_on_reboot(&svc_path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verify_pinned_binary_enforces_sha256_and_containment() {
        let dir = std::env::temp_dir().join(format!("nh-manifest-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let bin = dir.join("fake-core.bin");
        std::fs::write(&bin, b"networkhelper-core-binary-content").unwrap();
        let digest = compute_file_sha256(&bin).unwrap();

        let manifest = ServiceManifest {
            core_binary: bin.clone(),
            core_sha256: digest.clone(),
            data_dir: dir.join("data"),
            control_listen: "127.0.0.1:35566".into(),
            control_ipc: None,
            allowed_client_sid: None,
            allowed_client_uid: None,
        };
        #[cfg(target_os = "windows")]
        if crate::security::win::is_process_elevated() {
            // Unhardened temp paths must fail closed when running elevated (e.g., CI runners).
            assert!(verify_pinned_binary(&manifest, &dir).is_err());
            crate::security::win::apply_install_readonly_acl(&dir).unwrap();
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

        let _ = std::fs::remove_dir_all(&dir);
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
}
