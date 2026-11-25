use std::path::Path;

/// Validates a Windows user SID strictly to prevent SDDL injection and block overly broad
/// well-known SIDs (Everyone, Authenticated Users, Interactive Users, Guests, Anonymous).
/// Accepts:
/// - Local / Active Directory domain user SIDs: `S-1-5-21-<d1>-<d2>-<d3>-<rid>`
/// - Microsoft Entra ID (Azure AD) user SIDs:   `S-1-12-1-<a1>-<a2>-<a3>-<a4>`
pub fn validate_allowed_client_sid(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 96 {
        return Err("client SID must be 1..96 characters".into());
    }
    let is_domain_user = trimmed.starts_with("S-1-5-21-");
    let is_entra_user = trimmed.starts_with("S-1-12-1-");
    if !is_domain_user && !is_entra_user {
        return Err(format!(
            "refusing broad or non-user Windows SID '{}' (expected S-1-5-21-... or S-1-12-1-...)",
            trimmed
        ));
    }
    let parts: Vec<&str> = trimmed.split('-').collect();
    if is_entra_user && parts.len() != 8 {
        return Err(format!("malformed Entra ID user SID '{}'", trimmed));
    }
    if is_domain_user && parts.len() < 8 {
        return Err(format!("malformed Windows user SID '{}'", trimmed));
    }
    for part in &parts[1..] {
        if part.is_empty() || part.parse::<u32>().is_err() {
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
        CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, LUID,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, GetNamedSecurityInfoW, SetNamedSecurityInfoW, SDDL_REVISION_1,
        SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        AclSizeInformation, AdjustTokenPrivileges, GetAce, GetAclInformation,
        GetSecurityDescriptorControl, GetSecurityDescriptorDacl, GetTokenInformation,
        LookupPrivilegeValueW, TokenElevation, TokenUser, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
        ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES,
        OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
        SECURITY_ATTRIBUTES, SE_DACL_PROTECTED, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES,
        TOKEN_ELEVATION, TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesW, MoveFileExW, FILE_APPEND_DATA, FILE_ATTRIBUTE_REPARSE_POINT,
        FILE_DELETE_CHILD, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA,
        INVALID_FILE_ATTRIBUTES, MOVEFILE_DELAY_UNTIL_REBOOT, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    const ACCESS_ALLOWED_ACE_TYPE: u32 = 0;
    const ACCESS_ALLOWED_COMPOUND_ACE_TYPE: u32 = 4;
    const ACCESS_ALLOWED_OBJECT_ACE_TYPE: u32 = 5;
    const ACCESS_ALLOWED_CALLBACK_ACE_TYPE: u32 = 9;
    const ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE: u32 = 11;

    const WRITE_MASK: u32 = FILE_WRITE_DATA
        | FILE_APPEND_DATA
        | FILE_WRITE_EA
        | FILE_WRITE_ATTRIBUTES
        | FILE_DELETE_CHILD
        | 0x0001_0000 // DELETE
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

    /// Best-effort enable of a Windows privilege on the current process token (e.g. SeTakeOwnershipPrivilege
    /// or SeRestorePrivilege) so elevated installs can atomically reclaim ownership of squatted directories.
    fn try_enable_privilege(name: &str) {
        unsafe {
            let mut token: HANDLE = INVALID_HANDLE_VALUE;
            if OpenProcessToken(
                GetCurrentProcess(),
                TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY,
                &mut token,
            ) == 0
            {
                return;
            }
            let wide_name = to_wide_null(OsStr::new(name));
            let mut luid = LUID {
                LowPart: 0,
                HighPart: 0,
            };
            if LookupPrivilegeValueW(null(), wide_name.as_ptr(), &mut luid) != 0 {
                let tp = TOKEN_PRIVILEGES {
                    PrivilegeCount: 1,
                    Privileges: [LUID_AND_ATTRIBUTES {
                        Luid: luid,
                        Attributes: SE_PRIVILEGE_ENABLED,
                    }],
                };
                AdjustTokenPrivileges(token, 0, &tp, 0, null_mut(), null_mut());
            }
            CloseHandle(token);
        }
    }

    /// Returns true if `path` exists and carries `FILE_ATTRIBUTE_REPARSE_POINT` (symlink/junction/mount point).
    pub fn is_reparse_point(path: &Path) -> Result<bool, String> {
        let wide = to_wide_null(path.as_os_str());
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            return Err(format!(
                "GetFileAttributesW({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        Ok((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
    }

    /// Verifies that neither `path` nor any existing ancestor directory (above filesystem root)
    /// is a Windows reparse point (junction or directory symlink).
    pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
        for anc in path.ancestors() {
            // Stop at drive root (`C:\`) or prefix root.
            if anc.parent().is_none() {
                break;
            }
            let wide = to_wide_null(anc.as_os_str());
            let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
            if attrs == INVALID_FILE_ATTRIBUTES {
                continue;
            }
            if (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
                return Err(format!(
                    "refusing reparse point / junction in path chain: {}",
                    anc.display()
                ));
            }
        }
        Ok(())
    }

    /// Builds the SDDL string for the `networkhelper-service` Named Pipe:
    /// - Protected DACL (`D:P`) blocking inherited permissions
    /// - Full access to SYSTEM (`SY`) and Built-in Administrators (`BA`)
    /// - Read/Write access (`GRGW`) strictly to the validated installing user SID; if absent or invalid,
    ///   fails closed to `SY`/`BA`-only (NEVER broadens to Interactive Users `IU` or Everyone `WD`)
    /// - Mandatory Integrity Label `S:(ML;;NWNR;;;ME)` blocking Low-Integrity & AppContainer reads/writes!
    pub fn build_service_pipe_sddl(allowed_client_sid: Option<&str>) -> String {
        match allowed_client_sid.and_then(|raw| validate_allowed_client_sid(raw).ok()) {
            Some(valid) => format!(
                "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;{})S:(ML;;NWNR;;;ME)",
                valid
            ),
            None => "D:P(A;;GA;;;SY)(A;;GA;;;BA)S:(ML;;NWNR;;;ME)".to_string(),
        }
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

    /// Applies both a privileged Owner SID (SYSTEM or Built-in Administrators) and a protected DACL
    /// from an SDDL string onto an existing non-reparse file or directory.
    fn apply_protected_sddl(path: &Path, sddl: &str) -> Result<(), String> {
        verify_no_reparse_ancestors(path)?;
        if is_reparse_point(path)? {
            return Err(format!("refusing reparse point {}", path.display()));
        }

        try_enable_privilege("SeTakeOwnershipPrivilege");
        try_enable_privilege("SeRestorePrivilege");

        let owner_sddl = if current_user_sid_string().as_deref() == Some("S-1-5-18") {
            "S-1-5-18"
        } else {
            "S-1-5-32-544"
        };
        let wide_owner = to_wide_null(OsStr::new(owner_sddl));
        let mut owner_psid = null_mut();
        if unsafe { ConvertStringSidToSidW(wide_owner.as_ptr(), &mut owner_psid) } == 0
            || owner_psid.is_null()
        {
            return Err(format!("resolve privileged owner SID {}", owner_sddl));
        }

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
            unsafe { LocalFree(owner_psid as HLOCAL) };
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
            unsafe {
                LocalFree(sd as HLOCAL);
                LocalFree(owner_psid as HLOCAL);
            }
            return Err(format!("extract DACL for {}", path.display()));
        }

        let mut wide_path = to_wide_null(path.as_os_str());
        let rc = unsafe {
            SetNamedSecurityInfoW(
                wide_path.as_mut_ptr(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION
                    | DACL_SECURITY_INFORMATION
                    | PROTECTED_DACL_SECURITY_INFORMATION,
                owner_psid,
                null_mut(),
                dacl,
                null_mut(),
            )
        };
        unsafe {
            LocalFree(sd as HLOCAL);
            LocalFree(owner_psid as HLOCAL);
        }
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

    /// Verifies that a file or directory (and its ancestor chain) has no reparse points,
    /// is NOT writable/deletable by any non-SYSTEM / non-Administrator principal,
    /// and is owned by SYSTEM, Administrators, or TrustedInstaller when elevated.
    pub fn verify_admin_write_protected(
        path: &Path,
        enforce_when_unprivileged: bool,
    ) -> Result<(), String> {
        verify_no_reparse_ancestors(path)?;
        if is_reparse_point(path)? {
            return Err(format!("refusing reparse point {}", path.display()));
        }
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
            let owner = unsafe { sid_to_string(owner_sid) }
                .ok_or_else(|| format!("unable to decode owner SID on {}", path.display()))?;
            if !is_privileged_sid(&owner) {
                return Err(format!(
                    "{} owned by non-privileged SID {}",
                    path.display(),
                    owner
                ));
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
                    return Err(format!(
                        "GetAce({}) on {} failed (fail-closed)",
                        i,
                        path.display()
                    ));
                }
                let header = unsafe { &*(ace_ptr as *const ACE_HEADER) };
                let ace_type = header.AceType as u32;
                match ace_type {
                    ACCESS_ALLOWED_ACE_TYPE | ACCESS_ALLOWED_CALLBACK_ACE_TYPE => {
                        if (header.AceSize as usize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>() {
                            return Err(format!("malformed short ACE {} on {}", i, path.display()));
                        }
                        let ace = unsafe { &*(ace_ptr as *const ACCESS_ALLOWED_ACE) };
                        if (ace.Mask & WRITE_MASK) != 0 {
                            let sid_ptr = &ace.SidStart as *const u32 as *mut std::ffi::c_void;
                            let sid_str = unsafe { sid_to_string(sid_ptr) }.ok_or_else(|| {
                                format!("unable to decode ACE {} SID on {}", i, path.display())
                            })?;
                            if !is_privileged_sid(&sid_str) {
                                return Err(format!(
                                    "{} grants write/delete mask 0x{:x} to non-privileged SID {}",
                                    path.display(),
                                    ace.Mask,
                                    sid_str
                                ));
                            }
                        }
                    }
                    ACCESS_ALLOWED_OBJECT_ACE_TYPE
                    | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE
                    | ACCESS_ALLOWED_COMPOUND_ACE_TYPE => {
                        return Err(format!(
                            "{} contains unsupported object/compound allow ACE type {} (fail-closed)",
                            path.display(),
                            ace_type
                        ));
                    }
                    _ => {
                        // Deny or system audit ACEs do not grant write/delete access.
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

    /// Schedules deletion of a locked file on next system reboot (used when service binary uninstalls itself).
    pub fn schedule_delete_on_reboot(path: &Path) {
        let wide = to_wide_null(path.as_os_str());
        unsafe {
            MoveFileExW(wide.as_ptr(), null(), MOVEFILE_DELAY_UNTIL_REBOOT);
        }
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

    /// Thread-safe primary GID lookup using `getpwuid_r` (avoids MT-unsafe `getpwuid`).
    pub fn primary_gid_for_uid(uid: u32) -> Option<u32> {
        let mut buf_len = 16 * 1024usize;
        loop {
            let mut buf = vec![0u8; buf_len];
            let mut pwd: libc::passwd = unsafe { std::mem::zeroed() };
            let mut res: *mut libc::passwd = std::ptr::null_mut();
            let rc = unsafe {
                libc::getpwuid_r(
                    uid as libc::uid_t,
                    &mut pwd,
                    buf.as_mut_ptr() as *mut libc::c_char,
                    buf.len(),
                    &mut res,
                )
            };
            if rc == 0 {
                if res.is_null() {
                    return None;
                }
                return Some(pwd.pw_gid as u32);
            }
            if rc == libc::ERANGE && buf_len < 1024 * 1024 {
                buf_len *= 2;
                continue;
            }
            return None;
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

    /// Verifies that `path` and its ancestor directory chain are non-symlink, not group/world writable,
    /// and owned by root when euid == 0.
    pub fn verify_root_write_protected(path: &Path) -> Result<(), String> {
        let euid = current_euid();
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
                // On macOS, root-owned OS compatibility symlinks (/var -> /private/var) are permitted
                // only if owned by root; any non-root symlink in an ancestor is always rejected.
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

/// Rejects symlinks/reparse points across the ancestor chain, creates missing segments safely,
/// and enforces hardened ownership + permissions on `path`.
pub fn ensure_secure_dir(path: &Path, admin_private: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    win::verify_no_reparse_ancestors(path)?;

    // Create missing directories component-by-component so we never traverse through an existing symlink.
    let mut current = std::path::PathBuf::new();
    for comp in path.components() {
        current.push(comp);
        if current.parent().is_none() {
            continue;
        }
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!(
                        "refusing symlink directory component {}",
                        current.display()
                    ));
                }
                #[cfg(target_os = "windows")]
                if win::is_reparse_point(&current)? {
                    return Err(format!(
                        "refusing reparse point directory component {}",
                        current.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!("expected directory at {}", current.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current)
                    .map_err(|ce| format!("create dir {}: {}", current.display(), ce))?;
            }
            Err(e) => {
                return Err(format!("stat dir {}: {}", current.display(), e));
            }
        }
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
            unix_sec::chown_path(path, 0, 0)?;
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
        // Entra ID / Azure AD user SIDs must be accepted
        assert!(validate_allowed_client_sid(
            "S-1-12-1-2491234567-1234567890-3456789012-1001234567"
        )
        .is_ok());
        // Reject malformed Entra ID SIDs, broad well-known SIDs, overflow segments, and SDDL injection
        assert!(validate_allowed_client_sid("S-1-12-1-1-2-3").is_err());
        assert!(validate_allowed_client_sid("S-1-1-0").is_err());
        assert!(validate_allowed_client_sid("S-1-5-11").is_err());
        assert!(validate_allowed_client_sid("S-1-5-4").is_err());
        assert!(validate_allowed_client_sid("S-1-5-7").is_err());
        assert!(validate_allowed_client_sid("S-1-5-21-999999999999999-2-3-1001").is_err());
        assert!(validate_allowed_client_sid("S-1-5-21-1-2-3-1001)(A;;GA;;;WD").is_err());
        assert!(validate_allowed_client_sid("").is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn builds_sddl_with_mandatory_medium_integrity_and_fail_closed_fallback() {
        let sddl =
            win::build_service_pipe_sddl(Some("S-1-5-21-3623811015-3361044348-30300820-1001"));
        assert!(sddl.starts_with("D:P("));
        assert!(sddl.contains("S-1-5-21-3623811015-3361044348-30300820-1001"));
        assert!(sddl.ends_with("S:(ML;;NWNR;;;ME)"));
        assert!(!sddl.contains("WD"));

        // Invalid or missing client SID must fail closed to SY/BA only (NEVER IU!)
        let fallback_bad = win::build_service_pipe_sddl(Some("S-1-1-0"));
        assert_eq!(fallback_bad, "D:P(A;;GA;;;SY)(A;;GA;;;BA)S:(ML;;NWNR;;;ME)");
        let fallback_none = win::build_service_pipe_sddl(None);
        assert_eq!(
            fallback_none,
            "D:P(A;;GA;;;SY)(A;;GA;;;BA)S:(ML;;NWNR;;;ME)"
        );
    }
}
