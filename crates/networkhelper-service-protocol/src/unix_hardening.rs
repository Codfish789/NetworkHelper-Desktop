use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

/// Returns the effective Unix UID of the current process.
pub fn current_euid() -> u32 {
    #[allow(clippy::unnecessary_cast)]
    unsafe {
        libc::geteuid() as u32
    }
}

/// Returns true when the current Unix process runs with effective UID 0 (root).
pub fn is_root() -> bool {
    current_euid() == 0
}

/// Returns true on macOS for root-owned compatibility symlinks in strict ancestor positions
/// (such as `/var -> /private/var` or `/tmp -> /private/tmp`).
pub fn is_allowed_macos_root_symlink(cur: &Path, target: &Path, meta: &std::fs::Metadata) -> bool {
    cfg!(target_os = "macos") && meta.uid() == 0 && cur != target
}

/// Applies `0700` (dir) or `0600` (regular single-link file) strictly via an `O_NOFOLLOW`
/// descriptor (never follows symlinks and skips hardlinked regular files).
pub fn harden_owner_only_path(path: &Path, is_dir: bool) {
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

/// Verifies that `path` and its ancestor directory chain are non-symlink, not group/world writable,
/// and owned by root when `euid == 0`.
pub fn verify_root_write_protected(path: &Path) -> Result<(), String> {
    let euid = current_euid();
    let meta =
        std::fs::symlink_metadata(path).map_err(|e| format!("stat {}: {}", path.display(), e))?;
    if meta.file_type().is_symlink() {
        return Err(format!("refusing symlink path {}", path.display()));
    }
    let mode = meta.mode();
    if (mode & 0o022) != 0 {
        return Err(format!(
            "path {} has insecure write permissions ({:o})",
            path.display(),
            mode & 0o777
        ));
    }
    if euid == 0 && meta.uid() != 0 {
        return Err(format!(
            "path {} must be owned by root (found uid={})",
            path.display(),
            meta.uid()
        ));
    }

    // Walk strict ancestors to block parent directory symlink/rename hijacking.
    for anc in path.ancestors().skip(1) {
        if anc.as_os_str().is_empty() {
            break;
        }
        let ameta = std::fs::symlink_metadata(anc)
            .map_err(|e| format!("stat ancestor {}: {}", anc.display(), e))?;
        if ameta.file_type().is_symlink() {
            if ameta.uid() != 0 || cfg!(not(target_os = "macos")) {
                return Err(format!("refusing symlink ancestor {}", anc.display()));
            }
            continue;
        }
        let amode = ameta.mode();
        if euid == 0 {
            if ameta.uid() != 0 {
                return Err(format!(
                    "ancestor {} must be owned by root (found uid={})",
                    anc.display(),
                    ameta.uid()
                ));
            }
            if (amode & 0o022) != 0 {
                return Err(format!(
                    "ancestor {} has insecure write permissions ({:o})",
                    anc.display(),
                    amode & 0o777
                ));
            }
        } else if (amode & 0o022) != 0 && (amode & 0o1000) == 0 {
            return Err(format!(
                "ancestor {} has insecure non-sticky write permissions ({:o})",
                anc.display(),
                amode & 0o777
            ));
        }
    }
    Ok(())
}
