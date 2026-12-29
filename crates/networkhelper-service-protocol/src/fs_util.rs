use std::path::{Path, PathBuf};

/// Returns true if `path` exists and is a Windows reparse point or Unix symlink.
pub fn is_reparse_point_if_exists(path: &Path) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        crate::win_hardening::is_reparse_point_if_exists(path)
    }
    #[cfg(unix)]
    {
        match std::fs::symlink_metadata(path) {
            Ok(meta) => Ok(meta.file_type().is_symlink()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("stat {}: {}", path.display(), e)),
        }
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let _ = path;
        Ok(false)
    }
}

/// Returns true on macOS for root-owned compatibility symlinks in strict ancestor positions.
pub fn is_allowed_macos_root_symlink(cur: &Path, target: &Path, meta: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        crate::unix_hardening::is_allowed_macos_root_symlink(cur, target, meta)
    }
    #[cfg(not(unix))]
    {
        let _ = (cur, target, meta);
        false
    }
}

/// Verifies that neither `path` nor any existing ancestor is a reparse point / symlink
/// (permitting macOS root-owned compatibility symlinks such as `/var -> /private/var` in
/// strict ancestor positions).
pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        crate::win_hardening::verify_no_reparse_ancestors(path)
    }
    #[cfg(unix)]
    {
        for anc in path.ancestors() {
            if anc.as_os_str().is_empty() {
                break;
            }
            match std::fs::symlink_metadata(anc) {
                Ok(meta) => {
                    if meta.file_type().is_symlink()
                        && !is_allowed_macos_root_symlink(anc, path, &meta)
                    {
                        return Err(format!("refusing symlink in path chain: {}", anc.display()));
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("stat ancestor {}: {}", anc.display(), e)),
            }
        }
        Ok(())
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let _ = path;
        Ok(())
    }
}

/// Validates an existing file slot without following symlinks, rejecting symlinks, reparse points,
/// directories, and hardlinks (`nNumberOfLinks > 1` / `nlink > 1`).
/// Returns `Ok(true)` if the slot exists as a safe single-link regular file, `Ok(false)` if absent.
pub fn verify_existing_safe_regular_file(path: &Path) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    if crate::win_hardening::is_reparse_point_if_exists(path)? {
        return Err(format!("refusing reparse point file {}", path.display()));
    }
    let meta = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("stat {}: {}", path.display(), e)),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "refusing symlink or non-regular file {}",
            path.display()
        ));
    }
    #[cfg(target_os = "windows")]
    {
        let is_dir = crate::win_hardening::verify_non_reparse_no_hardlink(path)?;
        if is_dir {
            return Err(format!("refusing directory {}", path.display()));
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() > 1 {
            return Err(format!(
                "refusing hardlinked file {} (links={})",
                path.display(),
                meta.nlink()
            ));
        }
    }
    Ok(true)
}

/// Best-effort owner-only private permissions (`SYSTEM`/`Administrators`/current user on Windows,
/// `0700`/`0600` via `O_NOFOLLOW` fd on Unix).
pub fn harden_owner_only_path(path: &Path, is_dir: bool) {
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::ffi::OsStrExt;
        use std::os::windows::io::{AsHandle, AsRawHandle, FromRawHandle, OwnedHandle};
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
        use windows_sys::Win32::Storage::FileSystem::{
            CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
            OPEN_EXISTING, READ_CONTROL, WRITE_DAC,
        };

        let wide: Vec<u16> = path
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let flags = if is_dir {
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS
        } else {
            FILE_FLAG_OPEN_REPARSE_POINT
        };
        let handle = unsafe {
            CreateFileW(
                wide.as_ptr(),
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                flags,
                null_mut(),
            )
        };
        if handle.is_null() || handle == INVALID_HANDLE_VALUE {
            return;
        }
        let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(handle.as_raw_handle(), &mut info) };
        if ok != 0 && (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) == 0 {
            if let Some(sddl) = build_windows_owner_only_sddl(is_dir) {
                let _ = crate::win_hardening::apply_sddl_on_handle(
                    handle.as_handle(),
                    &sddl,
                    false,
                    "owner-only",
                );
            }
        }
    }
    #[cfg(unix)]
    {
        crate::unix_hardening::harden_owner_only_path(path, is_dir);
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let _ = (path, is_dir);
    }
}

/// Builds a protected SDDL granting Full Control strictly to `SYSTEM`, `Administrators`, and the
/// current process user SID (omitting redundant user ACE when already running as `SY` or `BA`).
#[cfg(target_os = "windows")]
pub fn build_windows_owner_only_sddl(is_dir: bool) -> Option<String> {
    let sid = crate::win_hardening::current_user_sid_string()?;
    if !sid.starts_with("S-1-")
        || !sid
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'-' || b == b'S')
    {
        return None;
    }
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

/// Strips the Windows `\\?\` or `\\?\UNC\` verbatim prefix returned by `std::fs::canonicalize`.
pub fn strip_verbatim_prefix(path: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        let s = path.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", rest));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path.to_path_buf()
}
