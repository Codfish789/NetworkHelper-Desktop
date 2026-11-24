use std::path::Path;

/// Validates a Windows domain/local user SID (`S-1-5-21-...`) strictly to prevent SDDL injection
/// and block overly broad well-known SIDs (Everyone, Authenticated Users, Guests, Anonymous).
pub fn validate_allowed_client_sid(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err("client SID must be 1..96 characters".into());
    }
    if !trimmed.starts_with("S-1-5-21-") {
        return Err(format!(
            "refusing broad or non-user Windows SID '{}' (expected S-1-5-21-...)",
            trimmed
        ));
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    if parts.len() < 8 {
        return Err(format!("malformed Windows user SID '{}'", trimmed));
    }
    for part in &parts[1..] {
        if part.is_empty() || !part.chars().all(|c| c.is_ascii_digit()) {
            return Err(format!("invalid numeric segment in SID '{}'", trimmed));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if !win::is_valid_sid_str(trimmed) {
            return Err(format!("Windows rejected SID '{}'", trimmed));
        }
    }
    Ok(trimmed.to_string())
}

/// Validates a Unix UID intended as the authorized interactive desktop client.
#[allow(dead_code)]
pub fn validate_allowed_client_uid(uid: u32) -> Result<u32, String> {
    // Reject nobody/overflow UIDs while permitting normal local users and root (0).
    if uid == u32::MAX || uid == 65534 {
        return Err(format!("refusing unprivileged/overflow UID {}", uid));
    }
    Ok(uid)
}

#[cfg(target_os = "windows")]
pub mod win {
    use super::validate_allowed_client_sid;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::{
        CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, GetNamedSecurityInfoW, SetNamedSecurityInfoW, SDDL_REVISION_1,
        SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        AclSizeInformation, GetAce, GetAclInformation, GetSecurityDescriptorControl,
        GetSecurityDescriptorDacl, GetTokenInformation, TokenElevation, TokenUser,
        ACCESS_ALLOWED_ACE, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        SECURITY_ATTRIBUTES, SE_DACL_PROTECTED, TOKEN_ELEVATION, TOKEN_QUERY, TOKEN_USER,
    };
    const ACCESS_ALLOWED_ACE_TYPE: u32 = 0;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, FILE_APPEND_DATA, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA,
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const WRITE_MASK: u32 = FILE_WRITE_DATA
        | FILE_APPEND_DATA
        | FILE_WRITE_EA
        | FILE_WRITE_ATTRIBUTES
        | 0x0004_0000 // WRITE_DAC
        | 0x0008_0000 // WRITE_OWNER
        | 0x4000_0000 // GENERIC_WRITE
        | 0x1000_0000; // GENERIC_ALL

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn is_valid_sid_str(sid: &str) -> bool {
        let wide = to_wide_null(OsStr::new(sid));
        let mut psid = null_mut();
        let ok = unsafe { ConvertStringSidToSidW(wide.as_ptr(), &mut psid) };
        if ok != 0 && !psid.is_null() {
            unsafe { LocalFree(psid as HLOCAL) };
            true
        } else {
            false
        }
    }

    pub fn is_process_elevated() -> bool {
        unsafe {
            let mut token: HANDLE = INVALID_HANDLE_VALUE;
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return false;
            }
            let mut elev = TOKEN_ELEVATION { TokenIsElevated: 0 };
            let mut ret_len = 0u32;
            let ok = GetTokenInformation(
                token,
                TokenElevation,
                &mut elev as *mut _ as *mut _,
                std::mem::size_of::<TOKEN_ELEVATION>() as u32,
                &mut ret_len,
            );
            CloseHandle(token);
            ok != 0 && elev.TokenIsElevated != 0
        }
    }

    pub fn current_user_sid_string() -> Option<String> {
        unsafe {
            let mut token: HANDLE = INVALID_HANDLE_VALUE;
            if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
                return None;
            }
            let mut len = 0u32;
            GetTokenInformation(token, TokenUser, null_mut(), 0, &mut len);
            if len == 0 {
                CloseHandle(token);
                return None;
            }
            let mut buf = vec![0u8; len as usize];
            let ok =
                GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut _, len, &mut len);
            CloseHandle(token);
            if ok == 0 {
                return None;
            }
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            sid_to_string(user.User.Sid)
        }
    }

    unsafe fn sid_to_string(psid: *mut std::ffi::c_void) -> Option<String> {
        if psid.is_null() {
            return None;
        }
        let mut wide_ptr: *mut u16 = null_mut();
        if ConvertSidToStringSidW(psid, &mut wide_ptr) == 0 || wide_ptr.is_null() {
            return None;
        }
        let mut len = 0usize;
        while *wide_ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(wide_ptr, len);
        let out = String::from_utf16_lossy(slice);
        LocalFree(wide_ptr as HLOCAL);
        Some(out)
    }

    /// Builds the SDDL string for the `networkhelper-service` Named Pipe:
    /// - Protected DACL (`D:P`) blocking inherited permissions
    /// - Full access to SYSTEM (`SY`) and Built-in Administrators (`BA`)
    /// - Read/Write access (`GRGW`) strictly to the recorded installing user SID (or Interactive Users `IU` fallback)
    /// - Mandatory Integrity Label `S:(ML;;NW;;;ME)` blocking Low-Integrity & AppContainer sandboxed processes!
    pub fn build_service_pipe_sddl(allowed_client_sid: Option<&str>) -> String {
        let client_trustee = match allowed_client_sid {
            Some(raw) => match validate_allowed_client_sid(raw) {
                Ok(valid) => valid,
                Err(_) => "IU".to_string(),
            },
            None => "IU".to_string(),
        };
        format!(
            "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{})S:(ML;;NW;;;ME)",
            client_trustee
        )
    }

    /// Creates a Tokio `NamedPipeServer` using a protected SDDL security descriptor + Medium Integrity label.
    pub fn create_secured_pipe(
        pipe_name: &str,
        first_instance: bool,
        allowed_client_sid: Option<&str>,
    ) -> std::io::Result<tokio::net::windows::named_pipe::NamedPipeServer> {
        let sddl = build_service_pipe_sddl(allowed_client_sid);
        let wide_sddl = to_wide_null(OsStr::new(&sddl));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide_sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let mut opts = tokio::net::windows::named_pipe::ServerOptions::new();
        opts.first_pipe_instance(first_instance)
            .reject_remote_clients(true);
        let res = unsafe {
            opts.create_with_security_attributes_raw(
                pipe_name,
                &mut sa as *mut SECURITY_ATTRIBUTES as *mut std::ffi::c_void,
            )
        };
        unsafe { LocalFree(sd as HLOCAL) };
        res
    }

    /// Applies a protected DACL from an SDDL string onto an existing file or directory.
    fn apply_protected_sddl(path: &Path, sddl: &str) -> Result<(), String> {
        let wide_sddl = to_wide_null(OsStr::new(sddl));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide_sddl.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err(format!(
                "parse SDDL for {}: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let mut dacl_present = 0i32;
        let mut dacl: *mut ACL = null_mut();
        let mut dacl_defaulted = 0i32;
        let got = unsafe {
            GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted)
        };
        if got == 0 || dacl_present == 0 || dacl.is_null() {
            unsafe { LocalFree(sd as HLOCAL) };
            return Err(format!("extract DACL for {}", path.display()));
        }

        let mut wide_path = to_wide_null(path.as_os_str());
        let rc = unsafe {
            SetNamedSecurityInfoW(
                wide_path.as_mut_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                dacl,
                null_mut(),
            )
        };
        unsafe { LocalFree(sd as HLOCAL) };
        if rc != ERROR_SUCCESS {
            return Err(format!(
                "SetNamedSecurityInfoW({}) failed with Win32 error {}",
                path.display(),
                rc
            ));
        }
        Ok(())
    }

    /// Locks down install dir & pinned binaries: SYSTEM & Administrators full control, Authenticated Users read/execute only.
    pub fn apply_install_readonly_acl(path: &Path) -> Result<(), String> {
        apply_protected_sddl(
            path,
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FRFX;;;AU)",
        )
    }

    /// Locks down service state dir, manifest, and system data dir strictly to SYSTEM & Administrators.
    pub fn apply_admin_private_acl(path: &Path) -> Result<(), String> {
        apply_protected_sddl(path, "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)")
    }

    /// Verifies that a file or directory is NOT writable by any non-SYSTEM / non-Administrator principal
    /// (and is owned by SYSTEM or Administrators when elevated).
    pub fn verify_admin_write_protected(
        path: &Path,
        enforce_when_unprivileged: bool,
    ) -> Result<(), String> {
        if !enforce_when_unprivileged && !is_process_elevated() {
            return Ok(());
        }
        let wide = to_wide_null(path.as_os_str());
        let mut owner_sid = null_mut();
        let mut dacl: *mut ACL = null_mut();
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let rc = unsafe {
            GetNamedSecurityInfoW(
                wide.as_ptr(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
                &mut owner_sid,
                null_mut(),
                &mut dacl,
                null_mut(),
                &mut sd,
            )
        };
        if rc != ERROR_SUCCESS || sd.is_null() {
            return Err(format!(
                "GetNamedSecurityInfoW({}) failed with Win32 error {}",
                path.display(),
                rc
            ));
        }

        let res = (|| -> Result<(), String> {
            let mut ctrl = 0u16;
            let mut rev = 0u32;
            if unsafe { GetSecurityDescriptorControl(sd, &mut ctrl, &mut rev) } == 0 {
                return Err(format!(
                    "GetSecurityDescriptorControl({}) failed",
                    path.display()
                ));
            }
            if (ctrl & SE_DACL_PROTECTED) == 0 {
                return Err(format!(
                    "{} does not have SE_DACL_PROTECTED (inherited permissions could allow tampering)",
                    path.display()
                ));
            }
            if let Some(owner) = unsafe { sid_to_string(owner_sid) } {
                if !is_privileged_sid(&owner) {
                    return Err(format!(
                        "{} owned by non-privileged SID {}",
                        path.display(),
                        owner
                    ));
                }
            }
            if dacl.is_null() {
                return Err(format!(
                    "{} has NULL DACL (grants Everyone full access)",
                    path.display()
                ));
            }
            let mut size_info = ACL_SIZE_INFORMATION {
                AceCount: 0,
                AclBytesInUse: 0,
                AclBytesFree: 0,
            };
            if unsafe {
                GetAclInformation(
                    dacl,
                    &mut size_info as *mut _ as *mut _,
                    std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
                    AclSizeInformation,
                )
            } == 0
            {
                return Err(format!("GetAclInformation({}) failed", path.display()));
            }
            for i in 0..size_info.AceCount {
                let mut ace_ptr = null_mut();
                if unsafe { GetAce(dacl, i, &mut ace_ptr) } == 0 || ace_ptr.is_null() {
                    continue;
                }
                let ace = unsafe { &*(ace_ptr as *const ACCESS_ALLOWED_ACE) };
                // Check standard ACCESS_ALLOWED_ACE_TYPE (0) as well as object/callback variants (5, 9, 11).
                let ace_type = ace.Header.AceType as u32;
                let is_allow = matches!(ace_type, ACCESS_ALLOWED_ACE_TYPE | 5 | 9 | 11);
                if is_allow && (ace.Mask & WRITE_MASK) != 0 {
                    let sid_ptr = &ace.SidStart as *const u32 as *mut std::ffi::c_void;
                    if let Some(sid_str) = unsafe { sid_to_string(sid_ptr) } {
                        if !is_privileged_sid(&sid_str) {
                            return Err(format!(
                                "{} grants write mask 0x{:x} to non-privileged SID {}",
                                path.display(),
                                ace.Mask,
                                sid_str
                            ));
                        }
                    }
                }
            }
            Ok(())
        })();

        unsafe { LocalFree(sd as HLOCAL) };
        res
    }

    fn is_privileged_sid(sid: &str) -> bool {
        // S-1-5-18 = LocalSystem, S-1-5-32-544 = Built-in Administrators, S-1-5-80-956008885-... = TrustedInstaller
        sid == "S-1-5-18"
            || sid == "S-1-5-32-544"
            || sid == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
    }

    /// Atomically replaces `dst` with `src` using `MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)`.
    pub fn atomic_replace_file(src: &Path, dst: &Path) -> Result<(), std::io::Error> {
        let src_w = to_wide_null(src.as_os_str());
        let dst_w = to_wide_null(dst.as_os_str());
        let ok = unsafe {
            MoveFileExW(
                src_w.as_ptr(),
                dst_w.as_ptr(),
                MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
            )
        };
        if ok == 0 {
            Err(std::io::Error::last_os_error())
        } else {
            Ok(())
        }
    }

    #[allow(dead_code)]
    pub fn _keep_null_used() -> *const u8 {
        null()
    }
}

#[cfg(unix)]
pub mod unix_sec {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    use std::path::Path;

    pub fn current_euid() -> u32 {
        unsafe { libc::geteuid() }
    }

    /// Looks up the primary GID for a given Unix UID via `getpwuid`.
    pub fn primary_gid_for_uid(uid: u32) -> Option<u32> {
        unsafe {
            let pw = libc::getpwuid(uid as libc::uid_t);
            if pw.is_null() {
                None
            } else {
                Some((*pw).pw_gid as u32)
            }
        }
    }

    pub fn chown_path(path: &Path, uid: u32, gid: u32) -> Result<(), String> {
        let cstr = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| format!("invalid path with NUL: {}", path.display()))?;
        let rc = unsafe { libc::lchown(cstr.as_ptr(), uid as libc::uid_t, gid as libc::gid_t) };
        if rc != 0 {
            return Err(format!(
                "lchown({}, {}:{}) failed: {}",
                path.display(),
                uid,
                gid,
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    pub fn chmod_path(path: &Path, mode: u32) -> Result<(), String> {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
            .map_err(|e| format!("chmod({:o}, {}): {}", mode, path.display(), e))
    }

    /// Verifies that `path` is not a symlink, is not group/world writable, and is owned by root when euid == 0.
    pub fn verify_root_write_protected(path: &Path) -> Result<(), String> {
        let meta = std::fs::symlink_metadata(path)
            .map_err(|e| format!("stat {}: {}", path.display(), e))?;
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
        if current_euid() == 0 && meta.uid() != 0 {
            return Err(format!(
                "path {} must be owned by root (found uid={})",
                path.display(),
                meta.uid()
            ));
        }
        Ok(())
    }

    /// Detects the non-root installing desktop user UID from `PKEXEC_UID` or `SUDO_UID`.
    pub fn detect_invoking_desktop_uid() -> Option<u32> {
        for var in ["PKEXEC_UID", "SUDO_UID"] {
            if let Ok(val) = std::env::var(var) {
                if let Ok(uid) = val.trim().parse::<u32>() {
                    if uid > 0 && uid != u32::MAX && uid != 65534 {
                        return Some(uid);
                    }
                }
            }
        }
        None
    }
}

/// Rejects symlinks at `path` (if it exists) and creates `path` with hardened permissions.
pub fn ensure_secure_dir(path: &Path, admin_private: bool) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!("refusing symlink directory {}", path.display()));
        }
        if !meta.is_dir() {
            return Err(format!("expected directory at {}", path.display()));
        }
    } else {
        std::fs::create_dir_all(path)
            .map_err(|e| format!("create dir {}: {}", path.display(), e))?;
    }

    #[cfg(target_os = "windows")]
    {
        if win::is_process_elevated() {
            if admin_private {
                win::apply_admin_private_acl(path)?;
            } else {
                win::apply_install_readonly_acl(path)?;
            }
        }
    }

    #[cfg(unix)]
    {
        let mode = if admin_private { 0o700 } else { 0o755 };
        unix_sec::chmod_path(path, mode)?;
        if unix_sec::current_euid() == 0 {
            let _ = unix_sec::chown_path(path, 0, 0);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_windows_user_sids_strictly() {
        assert!(
            validate_allowed_client_sid("S-1-5-21-3623811015-3361044348-30300820-1001").is_ok()
        );
        // Reject broad well-known SIDs and SDDL injection payloads
        assert!(validate_allowed_client_sid("S-1-1-0").is_err());
        assert!(validate_allowed_client_sid("S-1-5-11").is_err());
        assert!(validate_allowed_client_sid("S-1-5-7").is_err());
        assert!(validate_allowed_client_sid("S-1-5-21-1-2-3-1001)(A;;GA;;;WD").is_err());
        assert!(validate_allowed_client_sid("").is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn builds_sddl_with_mandatory_medium_integrity_label() {
        let sddl =
            win::build_service_pipe_sddl(Some("S-1-5-21-3623811015-3361044348-30300820-1001"));
        assert!(sddl.starts_with("D:P("));
        assert!(sddl.contains("S-1-5-21-3623811015-3361044348-30300820-1001"));
        assert!(sddl.ends_with("S:(ML;;NW;;;ME)"));
        assert!(!sddl.contains("WD"));

        let fallback = win::build_service_pipe_sddl(Some("S-1-1-0"));
        assert!(fallback.contains(";;;IU)"));
        assert!(fallback.ends_with("S:(ML;;NW;;;ME)"));
    }
}
