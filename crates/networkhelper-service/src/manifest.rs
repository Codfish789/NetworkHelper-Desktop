use crate::protocol::{
    default_install_bin_dir, default_service_state_dir, default_system_data_dir,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use thiserror::Error;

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
/// its SHA-256 digest, data directory, and loopback/IPC endpoints.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServiceManifest {
    pub core_binary: PathBuf,
    pub core_sha256: String,
    pub data_dir: PathBuf,
    pub control_listen: String,
    pub control_ipc: Option<String>,
}

pub fn manifest_path() -> PathBuf {
    default_service_state_dir().join("service-manifest.json")
}

pub fn default_core_ipc_path() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        Some(r"\\.\pipe\networkhelper-core".to_string())
    }
    #[cfg(not(target_os = "windows"))]
    {
        Some("/run/networkhelper-core/core.sock".to_string())
    }
}

pub fn compute_file_sha256(path: &Path) -> Result<String, ManifestError> {
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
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

/// Verifies that the pinned core binary exists, is a regular non-symlink file inside the
/// expected trusted directory, has safe permissions on Unix, and matches the recorded SHA-256 digest.
pub fn verify_pinned_binary(
    manifest: &ServiceManifest,
    trusted_dir: &Path,
) -> Result<PathBuf, ManifestError> {
    let bin = &manifest.core_binary;
    if !bin.is_absolute() {
        return Err(ManifestError::Integrity(
            "pinned core binary path must be absolute".into(),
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
        use std::os::unix::fs::MetadataExt;
        // Require non-group/non-world writable permissions; when running as root, require root ownership.
        let mode = meta.mode();
        if (mode & 0o022) != 0 {
            return Err(ManifestError::Integrity(format!(
                "core binary {} has insecure write permissions ({:o})",
                canon_bin.display(),
                mode & 0o777
            )));
        }
        // Only enforce uid == 0 when the supervisor itself is running as root (keeps unit tests portable).
        if unsafe { libc_geteuid() } == 0 && meta.uid() != 0 {
            return Err(ManifestError::Integrity(format!(
                "core binary {} must be owned by root",
                canon_bin.display()
            )));
        }
    }

    let expected = manifest.core_sha256.trim().to_ascii_lowercase();
    if expected.len() != 64 {
        return Err(ManifestError::Integrity(
            "manifest missing valid 64-hex SHA-256 digest".into(),
        ));
    }
    let actual = compute_file_sha256(&canon_bin)?;
    if !constant_time_eq(actual.as_bytes(), expected.as_bytes()) {
        return Err(ManifestError::Integrity(format!(
            "SHA-256 mismatch for {}: expected {}, computed {}",
            canon_bin.display(),
            expected,
            actual
        )));
    }
    Ok(canon_bin)
}

#[cfg(unix)]
unsafe fn libc_geteuid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    geteuid()
}

pub fn load_manifest(path: &Path) -> Result<ServiceManifest, ManifestError> {
    if !path.exists() {
        return Err(ManifestError::Missing(path.display().to_string()));
    }
    let raw = std::fs::read_to_string(path)?;
    let parsed: ServiceManifest = serde_json::from_str(&raw)?;
    Ok(parsed)
}

pub fn save_manifest(path: &Path, manifest: &ServiceManifest) -> Result<(), ManifestError> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let raw = serde_json::to_string_pretty(manifest)?;
    std::fs::write(path, raw)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Copies the service executable and networkhelper-core binary into the root/Administrator-owned
/// installation directory and writes the pinned SHA-256 manifest.
/// Returns the installed service executable path for OS service registration.
pub fn install_pinned_binaries(explicit_core_src: Option<&Path>) -> Result<(PathBuf, ServiceManifest), String> {
    let install_dir = default_install_bin_dir();
    std::fs::create_dir_all(&install_dir)
        .map_err(|e| format!("create install dir {}: {}", install_dir.display(), e))?;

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
        std::fs::copy(&cur_exe, &installed_svc).map_err(|e| {
            format!(
                "copy service binary to {}: {}",
                installed_svc.display(),
                e
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&installed_svc, std::fs::Permissions::from_mode(0o755));
        }
    }

    let core_src = match explicit_core_src {
        Some(p) if p.is_file() => p.to_path_buf(),
        _ => cur_exe
            .parent()
            .map(|d| d.join(core_name))
            .filter(|p| p.is_file())
            .ok_or_else(|| {
                format!(
                    "{} not found beside service binary (pass --core-src <path> during install)",
                    core_name
                )
            })?,
    };

    let installed_core = install_dir.join(core_name);
    if core_src.canonicalize().ok() != installed_core.canonicalize().ok() {
        std::fs::copy(&core_src, &installed_core).map_err(|e| {
            format!(
                "copy core binary from {} to {}: {}",
                core_src.display(),
                installed_core.display(),
                e
            )
        })?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&installed_core, std::fs::Permissions::from_mode(0o755));
        }
    }

    let core_sha256 = compute_file_sha256(&installed_core)
        .map_err(|e| format!("hash installed core binary: {}", e))?;

    let manifest = ServiceManifest {
        core_binary: installed_core,
        core_sha256,
        data_dir: default_system_data_dir(),
        control_listen: "127.0.0.1:35566".to_string(),
        control_ipc: default_core_ipc_path(),
    };
    save_manifest(&manifest_path(), &manifest)
        .map_err(|e| format!("write service manifest: {}", e))?;

    Ok((installed_svc, manifest))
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
}
