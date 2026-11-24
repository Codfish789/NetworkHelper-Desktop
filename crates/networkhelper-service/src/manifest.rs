use crate::security::{
    ensure_secure_dir, validate_allowed_client_sid, validate_allowed_client_uid,
};
use networkhelper_service_protocol::{
    default_core_ipc_path, default_install_bin_dir, default_service_state_dir,
    default_system_data_dir,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use thiserror::Error;

const MAX_MANIFEST_BYTES: u64 = 64 * 1024;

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
    let file = std::fs::File::open(path)?;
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
        // FILE_SHARE_READ only (0x1): blocks concurrent writers/renamers/deleters while hashing & spawning!
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0x0000_0001)
            .open(path)
            .map_err(ManifestError::Io)
    }
    #[cfg(not(target_os = "windows"))]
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

    let raw = std::fs::read_to_string(path)?;
    let parsed: ServiceManifest = serde_json::from_str(&raw)?;

    if !parsed.data_dir.is_absolute() {
        return Err(ManifestError::Integrity(
            "manifest dataDir must be an absolute path".into(),
        ));
    }
    if let Ok(dm) = std::fs::symlink_metadata(&parsed.data_dir) {
        if dm.file_type().is_symlink() {
            return Err(ManifestError::Integrity(
                "manifest dataDir must not be a symlink".into(),
            ));
        }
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

fn atomic_write_file(path: &Path, data: &[u8], admin_private: bool) -> Result<(), ManifestError> {
    let parent = path.parent().ok_or_else(|| {
        ManifestError::Integrity(format!("target {} has no parent directory", path.display()))
    })?;
    ensure_secure_dir(parent, admin_private).map_err(ManifestError::Integrity)?;

    let tmp = parent.join(format!(
        ".{}.tmp.{}",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        std::process::id()
    ));
    let _ = std::fs::remove_file(&tmp);
    std::fs::write(&tmp, data)?;

    #[cfg(unix)]
    {
        let mode = if admin_private { 0o600 } else { 0o755 };
        crate::security::unix_sec::chmod_path(&tmp, mode).map_err(ManifestError::Integrity)?;
        if crate::security::unix_sec::current_euid() == 0 {
            let _ = crate::security::unix_sec::chown_path(&tmp, 0, 0);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if crate::security::win::is_process_elevated() {
            if admin_private {
                crate::security::win::apply_admin_private_acl(&tmp)
                    .map_err(ManifestError::Integrity)?;
            } else {
                crate::security::win::apply_install_readonly_acl(&tmp)
                    .map_err(ManifestError::Integrity)?;
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        crate::security::win::atomic_replace_file(&tmp, path)?;
    }
    #[cfg(not(target_os = "windows"))]
    {
        std::fs::rename(&tmp, path)?;
    }
    Ok(())
}

pub fn save_manifest(path: &Path, manifest: &ServiceManifest) -> Result<(), ManifestError> {
    let raw = serde_json::to_string_pretty(manifest)?;
    atomic_write_file(path, raw.as_bytes(), true)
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
    let bytes = std::fs::read(src).map_err(|e| format!("read {}: {}", src.display(), e))?;
    atomic_write_file(dst, &bytes, false)
        .map_err(|e| format!("install binary to {}: {}", dst.display(), e))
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
    // Best-effort removal of service binary (may fail on Windows if invoked from inside install_dir itself).
    let _ = std::fs::remove_file(install_dir.join(svc_name));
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
