use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};

/// Metadata about an authenticated local IPC peer process for defense-in-depth logging
/// and optional strict executable-location enforcement.
#[derive(Debug, Clone)]
pub struct PeerProcessInfo {
    pub pid: u32,
    pub executable_path: Option<PathBuf>,
    pub trusted_install_location: bool,
}

/// Returns true when optional strict peer executable enforcement is enabled via environment.
pub fn strict_peer_exe_enforcement_enabled() -> bool {
    std::env::var("NETWORKHELPER_SERVICE_STRICT_PEER_EXE")
        .map(|v| {
            let t = v.trim();
            t == "1" || t.eq_ignore_ascii_case("true")
        })
        .unwrap_or(false)
}

/// Returns true if a single path component belongs to the NetworkHelper namespace
/// (e.g., `NetworkHelper`, `networkhelper`, `networkhelper-core`, `networkhelper-service`).
pub fn is_networkhelper_owned_component(comp: &OsStr) -> bool {
    let lower = comp.to_string_lossy().to_ascii_lowercase();
    lower.starts_with("networkhelper")
}

/// Returns true if `path` lies at or beneath a `NetworkHelper*` directory component.
#[allow(dead_code)]
pub fn is_networkhelper_owned_path(path: &Path) -> bool {
    path.components().any(|c| match c {
        Component::Normal(name) => is_networkhelper_owned_component(name),
        _ => false,
    })
}

/// Computes the ordered parent-to-child list of directory segments that belong to NetworkHelper
/// (starting at the first `NetworkHelper*` component, plus any newly created directories and the leaf)
/// so ownership reclamation and protected DACLs/permissions harden every owned parent directory.
#[cfg(test)]
pub fn owned_hardening_segments(path: &Path, created_segments: &[PathBuf]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut current = PathBuf::new();
    let mut inside_owned_tree = false;

    for comp in path.components() {
        current.push(comp);
        if current.parent().is_none() {
            continue;
        }
        if let Component::Normal(name) = comp {
            if is_networkhelper_owned_component(name) {
                inside_owned_tree = true;
            }
        }
        if (inside_owned_tree || created_segments.iter().any(|c| c == &current))
            && !out.iter().any(|existing| existing == &current)
        {
            out.push(current.clone());
        }
    }

    if path.parent().is_some() && !out.iter().any(|existing| existing == path) {
        out.push(path.to_path_buf());
    }
    out
}

/// Evaluates whether a local IPC peer executable resides inside a known privileged/installed
/// NetworkHelper directory (used for defense-in-depth audit logging and opt-in strict enforcement).
pub fn is_trusted_peer_executable(exe_path: &Path) -> bool {
    let canon = exe_path
        .canonicalize()
        .unwrap_or_else(|_| exe_path.to_path_buf());
    let mut trusted_roots: Vec<PathBuf> =
        vec![networkhelper_service_protocol::default_install_bin_dir()];
    if let Some(parent) = networkhelper_service_protocol::default_install_bin_dir().parent() {
        if is_networkhelper_owned_path(parent) {
            trusted_roots.push(parent.to_path_buf());
        }
    }
    #[cfg(target_os = "windows")]
    {
        let program_files = networkhelper_service_protocol::windows_program_files_dir();
        trusted_roots.push(program_files.join("NetworkHelper Desktop"));
        trusted_roots.push(program_files.join("NetworkHelper"));
    }
    #[cfg(target_os = "macos")]
    {
        trusted_roots.push(PathBuf::from("/Applications/NetworkHelper Desktop.app"));
        trusted_roots.push(PathBuf::from(
            "/Library/PrivilegedHelperTools/NetworkHelper",
        ));
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(name) = canon.file_name().and_then(|n| n.to_str()) {
            let lower = name.to_ascii_lowercase();
            let known_bin = lower.starts_with("networkhelper") || lower == "nhctl";
            if known_bin
                && (canon.starts_with("/usr/bin")
                    || canon.starts_with("/usr/local/bin")
                    || canon.starts_with("/usr/libexec/networkhelper"))
            {
                return true;
            }
        }
    }

    for root in trusted_roots {
        let canon_root = root.canonicalize().unwrap_or(root);
        if canon.starts_with(&canon_root) {
            return true;
        }
    }

    if let Ok(cur_exe) = std::env::current_exe() {
        if let Some(cur_dir) = cur_exe.parent() {
            let canon_cur = cur_dir
                .canonicalize()
                .unwrap_or_else(|_| cur_dir.to_path_buf());
            if canon.starts_with(&canon_cur) {
                if let Some(name) = canon.file_name().and_then(|n| n.to_str()) {
                    let lower = name.to_ascii_lowercase();
                    if lower.starts_with("networkhelper") || lower.starts_with("nhctl") {
                        return true;
                    }
                }
            }
        }
    }
    false
}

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
    use super::{
        is_networkhelper_owned_path, is_trusted_peer_executable, validate_allowed_client_sid,
        PeerProcessInfo,
    };
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::path::{Path, PathBuf};
    use std::ptr::{null, null_mut};
    use std::time::{SystemTime, UNIX_EPOCH};
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, LocalFree, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
        ERROR_SUCCESS, HANDLE, HLOCAL, INVALID_HANDLE_VALUE, LUID,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        ConvertStringSidToSidW, GetSecurityInfo, SetSecurityInfo, SDDL_REVISION_1, SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        AclSizeInformation, AdjustTokenPrivileges, GetAce, GetAclInformation,
        GetSecurityDescriptorControl, GetSecurityDescriptorDacl, LookupPrivilegeValueW,
        ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
        LUID_AND_ATTRIBUTES, OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION,
        PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, SE_DACL_PROTECTED, SE_PRIVILEGE_ENABLED,
        TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileAttributesW, GetFileInformationByHandle, MoveFileExW,
        BY_HANDLE_FILE_INFORMATION, FILE_APPEND_DATA, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_DELETE_CHILD, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
        FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA,
        INVALID_FILE_ATTRIBUTES, MOVEFILE_DELAY_UNTIL_REBOOT, MOVEFILE_REPLACE_EXISTING,
        MOVEFILE_WRITE_THROUGH, OPEN_EXISTING, READ_CONTROL, WRITE_DAC, WRITE_OWNER,
    };
    use windows_sys::Win32::System::Pipes::GetNamedPipeClientProcessId;
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
        PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const ACCESS_ALLOWED_ACE_TYPE: u32 = 0;
    const ACCESS_ALLOWED_COMPOUND_ACE_TYPE: u32 = 4;
    const ACCESS_ALLOWED_OBJECT_ACE_TYPE: u32 = 5;
    const ACCESS_ALLOWED_CALLBACK_ACE_TYPE: u32 = 9;
    const ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE: u32 = 11;
    const INHERIT_ONLY_ACE: u8 = 0x08;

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

    /// Rights on a shared OS ancestor directory (such as `C:\ProgramData`) that would allow
    /// an unprivileged user to rename, delete, or alter ACLs on an existing admin-owned child.
    const ANCESTOR_HIJACK_MASK: u32 = FILE_DELETE_CHILD
        | 0x0001_0000 // DELETE
        | 0x0004_0000 // WRITE_DAC
        | 0x0008_0000 // WRITE_OWNER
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
        networkhelper_service_protocol::win_hardening::is_process_elevated()
    }

    pub fn current_user_sid_string() -> Option<String> {
        networkhelper_service_protocol::win_hardening::current_user_sid_string()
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

    /// Queries the PID and executable image path of a connected Windows Named Pipe client.
    pub fn query_named_pipe_client_info(
        pipe: &tokio::net::windows::named_pipe::NamedPipeServer,
    ) -> Option<PeerProcessInfo> {
        let handle = pipe.as_raw_handle() as HANDLE;
        let mut pid: u32 = 0;
        let ok = unsafe { GetNamedPipeClientProcessId(handle, &mut pid) };
        if ok == 0 || pid == 0 {
            return None;
        }
        let executable_path = query_process_image_path(pid);
        let trusted_install_location = executable_path
            .as_deref()
            .map(is_trusted_peer_executable)
            .unwrap_or(false);
        Some(PeerProcessInfo {
            pid,
            executable_path,
            trusted_install_location,
        })
    }

    fn query_process_image_path(pid: u32) -> Option<PathBuf> {
        unsafe {
            let proc_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if proc_handle == 0 || proc_handle == INVALID_HANDLE_VALUE {
                return None;
            }
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            let ok = QueryFullProcessImageNameW(proc_handle, 0, buf.as_mut_ptr(), &mut len);
            CloseHandle(proc_handle);
            if ok == 0 || len == 0 {
                return None;
            }
            let s = String::from_utf16_lossy(&buf[..len as usize]);
            if s.is_empty() {
                None
            } else {
                Some(PathBuf::from(s))
            }
        }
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

    const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

    struct OwnedHandle(HANDLE);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if self.0 != 0 && self.0 != INVALID_HANDLE_VALUE {
                unsafe {
                    CloseHandle(self.0);
                }
            }
        }
    }

    pub enum ReadonlyOpenError {
        Io(std::io::Error),
        Integrity(String),
    }

    pub(crate) fn is_missing_path_error(code: u32) -> bool {
        code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND
    }

    /// Opens an existing file or directory handle WITHOUT following reparse points, validates
    /// non-reparse attributes via `GetFileInformationByHandle`, and rejects NTFS hardlinks
    /// (`nNumberOfLinks > 1`) on regular files.
    fn open_verified_handle(
        path: &Path,
        desired_access: u32,
        share_mode: u32,
        allow_dir: bool,
    ) -> Result<(OwnedHandle, BY_HANDLE_FILE_INFORMATION), String> {
        let wide = to_wide_null(path.as_os_str());
        let flags = if allow_dir {
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS
        } else {
            FILE_FLAG_OPEN_REPARSE_POINT
        };
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                desired_access,
                share_mode,
                null(),
                OPEN_EXISTING,
                flags,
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
        let guard = OwnedHandle(raw);
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(guard.0, &mut info) } == 0 {
            return Err(format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(format!("refusing reparse point {}", path.display()));
        }
        let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if !allow_dir && is_dir {
            return Err(format!(
                "refusing directory where regular file expected: {}",
                path.display()
            ));
        }
        if !is_dir && info.nNumberOfLinks > 1 {
            return Err(format!(
                "refusing hardlinked file {} (links={})",
                path.display(),
                info.nNumberOfLinks
            ));
        }
        Ok((guard, info))
    }

    /// Verifies via a non-reparse handle that `path` is neither a reparse point nor a hardlinked
    /// regular file, returning `true` if `path` is a directory.
    pub fn verify_non_reparse_no_hardlink(path: &Path) -> Result<bool, String> {
        let (_handle, info) = open_verified_handle(path, FILE_READ_ATTRIBUTES, SHARE_ALL, true)?;
        Ok((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
    }

    /// Opens a regular file strictly read-only (`FILE_SHARE_READ` only) using
    /// `FILE_FLAG_OPEN_REPARSE_POINT` and verifies via `GetFileInformationByHandle` on the
    /// opened handle that it is a regular non-reparse, non-hardlinked file (eliminating TOCTOU).
    pub fn open_verified_readonly_file(path: &Path) -> Result<std::fs::File, ReadonlyOpenError> {
        verify_no_reparse_ancestors(path).map_err(ReadonlyOpenError::Integrity)?;
        let wide = to_wide_null(path.as_os_str());
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_GENERIC_READ,
                FILE_SHARE_READ,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                0,
            )
        };
        if raw == 0 || raw == INVALID_HANDLE_VALUE {
            return Err(ReadonlyOpenError::Io(std::io::Error::last_os_error()));
        }
        let file = unsafe { std::fs::File::from_raw_handle(raw as *mut std::ffi::c_void) };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
            return Err(ReadonlyOpenError::Io(std::io::Error::last_os_error()));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(ReadonlyOpenError::Integrity(format!(
                "refusing reparse point {}",
                path.display()
            )));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0 {
            return Err(ReadonlyOpenError::Integrity(format!(
                "refusing directory where regular file expected: {}",
                path.display()
            )));
        }
        if info.nNumberOfLinks > 1 {
            return Err(ReadonlyOpenError::Integrity(format!(
                "refusing hardlinked file {} (links={})",
                path.display(),
                info.nNumberOfLinks
            )));
        }
        Ok(file)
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
    /// is a Windows reparse point (junction or directory symlink). Fails closed on any
    /// `INVALID_FILE_ATTRIBUTES` error other than `ERROR_FILE_NOT_FOUND` / `ERROR_PATH_NOT_FOUND`.
    pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
        for anc in path.ancestors() {
            // Stop at drive root (`C:\`) or prefix root.
            if anc.parent().is_none() {
                break;
            }
            let wide = to_wide_null(anc.as_os_str());
            let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
            if attrs == INVALID_FILE_ATTRIBUTES {
                let err = unsafe { GetLastError() };
                if is_missing_path_error(err) {
                    continue;
                }
                return Err(format!(
                    "GetFileAttributesW({}) failed with Win32 error {} (fail-closed)",
                    anc.display(),
                    err
                ));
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

    /// Explicit Windows Named Pipe client access mask for the authorized installing user SID:
    /// `FILE_GENERIC_READ | FILE_WRITE_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES` (`0x0012019b`).
    /// Strictly OMITS `FILE_CREATE_PIPE_INSTANCE` (`0x00000004`, which `GENERIC_WRITE`/`GRGW`
    /// would grant!) so an authorized Medium-IL user can NEVER create competing pipe instances to
    /// intercept/spoof IPC requests, while retaining `READ_CONTROL` (`0x00020000`) so clients can
    /// verify the pipe server's privileged owner SID via `GetSecurityInfo`.
    pub const SERVICE_PIPE_CLIENT_ACCESS_MASK: u32 = 0x0012_019b;
    #[cfg(test)]
    pub const FILE_CREATE_PIPE_INSTANCE_BIT: u32 = 0x0000_0004;

    /// Builds the SDDL string for the `networkhelper-service` Named Pipe:
    /// - Protected DACL (`D:P`) blocking inherited permissions
    /// - Full access to SYSTEM (`SY`) and Built-in Administrators (`BA`)
    /// - Non-instance-creating read/write access (`0x0012019b`, explicitly omitting
    ///   `FILE_CREATE_PIPE_INSTANCE`) strictly to the validated installing user SID; if absent or
    ///   invalid, fails closed to `SY`/`BA`-only (NEVER broadens to Interactive Users `IU` or Everyone `WD`)
    /// - Mandatory Integrity Label `S:(ML;;NWNR;;;ME)` blocking Low-Integrity & AppContainer reads/writes!
    pub fn build_service_pipe_sddl(allowed_client_sid: Option<&str>) -> String {
        match allowed_client_sid.and_then(|raw| validate_allowed_client_sid(raw).ok()) {
            Some(valid) => format!(
                "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x{:08x};;;{})S:(ML;;NWNR;;;ME)",
                SERVICE_PIPE_CLIENT_ACCESS_MASK, valid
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
    /// from an SDDL string onto an existing non-reparse, non-hardlinked file or directory via
    /// handle-based `SetSecurityInfo` (eliminating path-based TOCTOU).
    /// Falls back to two-step handle-verified ownership-reclaim + DACL-replace if a squatted
    /// object denies `WRITE_DAC`.
    fn apply_protected_sddl_typed(
        path: &Path,
        dir_sddl: &str,
        file_sddl: &str,
    ) -> Result<(), String> {
        verify_no_reparse_ancestors(path)?;

        try_enable_privilege("SeTakeOwnershipPrivilege");
        try_enable_privilege("SeRestorePrivilege");
        try_enable_privilege("SeBackupPrivilege");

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

        let res = (|| -> Result<(), String> {
            // Try opening a single non-reparse handle with WRITE_OWNER | WRITE_DAC | FILE_READ_ATTRIBUTES.
            match open_verified_handle(
                path,
                READ_CONTROL | WRITE_OWNER | WRITE_DAC | FILE_READ_ATTRIBUTES,
                SHARE_ALL,
                true,
            ) {
                Ok((handle, info)) => {
                    let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                    let sddl = if is_dir { dir_sddl } else { file_sddl };
                    let (sd, dacl) = parse_sddl_dacl(path, sddl)?;
                    let rc = unsafe {
                        SetSecurityInfo(
                            handle.0,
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
                    unsafe { LocalFree(sd as HLOCAL) };
                    if rc == ERROR_SUCCESS {
                        return Ok(());
                    }
                    // Fall through to two-step ownership reclaim if combined write was rejected.
                }
                Err(open_err) => {
                    // Fail immediately if the target itself is a reparse point or hardlink.
                    if open_err.starts_with("refusing ") {
                        return Err(open_err);
                    }
                }
            }

            // Two-step reclaim when an unprivileged squatter stripped WRITE_DAC:
            // 1. Open non-reparse handle with WRITE_OWNER, record NTFS file ID, reclaim owner.
            let (owner_handle, info1) =
                open_verified_handle(path, WRITE_OWNER | FILE_READ_ATTRIBUTES, SHARE_ALL, true)?;
            let rc_owner = unsafe {
                SetSecurityInfo(
                    owner_handle.0,
                    SE_FILE_OBJECT,
                    OWNER_SECURITY_INFORMATION,
                    owner_psid,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                )
            };
            drop(owner_handle);
            if rc_owner != ERROR_SUCCESS {
                return Err(format!(
                    "SetSecurityInfo(OWNER, {}) failed with Win32 error {}",
                    path.display(),
                    rc_owner
                ));
            }

            // 2. Reopen non-reparse handle with WRITE_DAC (implicitly granted to the new owner),
            // verify the exact same NTFS volume + file index, then apply the protected DACL.
            let (dacl_handle, info2) = open_verified_handle(
                path,
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
                SHARE_ALL,
                true,
            )?;
            if info2.dwVolumeSerialNumber != info1.dwVolumeSerialNumber
                || info2.nFileIndexHigh != info1.nFileIndexHigh
                || info2.nFileIndexLow != info1.nFileIndexLow
            {
                return Err(format!(
                    "object identity changed during ACL hardening of {} (TOCTOU detected)",
                    path.display()
                ));
            }
            let is_dir = (info2.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            let sddl = if is_dir { dir_sddl } else { file_sddl };
            let (sd, dacl) = parse_sddl_dacl(path, sddl)?;
            let rc_dacl = unsafe {
                SetSecurityInfo(
                    dacl_handle.0,
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    dacl,
                    null_mut(),
                )
            };
            unsafe { LocalFree(sd as HLOCAL) };
            if rc_dacl != ERROR_SUCCESS {
                return Err(format!(
                    "SetSecurityInfo(DACL, {}) failed with Win32 error {}",
                    path.display(),
                    rc_dacl
                ));
            }
            Ok(())
        })();

        unsafe { LocalFree(owner_psid as HLOCAL) };
        res
    }

    fn parse_sddl_dacl(
        path: &Path,
        sddl: &str,
    ) -> Result<(PSECURITY_DESCRIPTOR, *mut ACL), String> {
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
        Ok((sd, dacl))
    }

    #[cfg(test)]
    pub(crate) fn apply_protected_sddl(path: &Path, sddl: &str) -> Result<(), String> {
        apply_protected_sddl_typed(path, sddl, sddl)
    }

    /// Locks down install dir & pinned binaries: SYSTEM & Administrators full control, Authenticated Users read/execute only.
    pub fn apply_install_readonly_acl(path: &Path) -> Result<(), String> {
        apply_protected_sddl_typed(
            path,
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FRFX;;;AU)",
            "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;AU)",
        )
    }

    /// Locks down service state dir, manifest, and system data dir strictly to SYSTEM & Administrators.
    pub fn apply_admin_private_acl(path: &Path) -> Result<(), String> {
        apply_protected_sddl_typed(
            path,
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
            "D:P(A;;FA;;;SY)(A;;FA;;;BA)",
        )
    }

    /// Applies privileged owner + protected `SY`/`BA` DACL directly onto an already-open verified handle.
    pub fn apply_admin_private_acl_on_handle(handle: HANDLE, is_dir: bool) -> Result<(), String> {
        networkhelper_service_protocol::win_hardening::apply_admin_private_acl_on_handle(
            handle, is_dir,
        )
    }

    /// Returns true if `path` exists and carries `FILE_ATTRIBUTE_REPARSE_POINT` (without following symlinks).
    pub fn is_reparse_point_if_exists(path: &Path) -> Result<bool, String> {
        networkhelper_service_protocol::win_hardening::is_reparse_point_if_exists(path)
    }

    unsafe fn verify_security_descriptor_acl(
        sd: PSECURITY_DESCRIPTOR,
        owner_sid: *mut std::ffi::c_void,
        dacl: *mut ACL,
        path: &Path,
        require_strict_protected_write_block: bool,
    ) -> Result<(), String> {
        if require_strict_protected_write_block {
            let mut ctrl = 0u16;
            let mut rev = 0u32;
            if GetSecurityDescriptorControl(sd, &mut ctrl, &mut rev) == 0 {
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
        }
        let owner = sid_to_string(owner_sid)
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
        if GetAclInformation(
            dacl,
            &mut size_info as *mut _ as *mut _,
            std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        ) == 0
        {
            return Err(format!("GetAclInformation({}) failed", path.display()));
        }
        let blocked_mask = if require_strict_protected_write_block {
            WRITE_MASK
        } else {
            ANCESTOR_HIJACK_MASK
        };
        for i in 0..size_info.AceCount {
            let mut ace_ptr = null_mut();
            if GetAce(dacl, i, &mut ace_ptr) == 0 || ace_ptr.is_null() {
                return Err(format!(
                    "GetAce({}) on {} failed (fail-closed)",
                    i,
                    path.display()
                ));
            }
            let header = &*(ace_ptr as *const ACE_HEADER);
            // On shared OS ancestor directories (e.g., C:\ProgramData), INHERIT_ONLY_ACE templates
            // (such as CREATOR OWNER) do not grant access on the ancestor directory itself.
            if !require_strict_protected_write_block && (header.AceFlags & INHERIT_ONLY_ACE) != 0 {
                continue;
            }
            let ace_type = header.AceType as u32;
            match ace_type {
                ACCESS_ALLOWED_ACE_TYPE | ACCESS_ALLOWED_CALLBACK_ACE_TYPE => {
                    if (header.AceSize as usize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>() {
                        return Err(format!("malformed short ACE {} on {}", i, path.display()));
                    }
                    let ace = &*(ace_ptr as *const ACCESS_ALLOWED_ACE);
                    if (ace.Mask & blocked_mask) != 0 {
                        let sid_ptr = &ace.SidStart as *const u32 as *mut std::ffi::c_void;
                        let sid_str = sid_to_string(sid_ptr).ok_or_else(|| {
                            format!("unable to decode ACE {} SID on {}", i, path.display())
                        })?;
                        // Once `owner` has been verified privileged above, OWNER RIGHTS (`S-1-3-4`)
                        // strictly scopes rights to that privileged owner (e.g. Core's
                        // `core-endpoint.json` SDDL `D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)`).
                        if !is_privileged_sid(&sid_str) && sid_str != "S-1-3-4" {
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
    }

    fn verify_single_path_acl(
        path: &Path,
        require_strict_protected_write_block: bool,
    ) -> Result<(), String> {
        let (handle, _info) =
            open_verified_handle(path, READ_CONTROL | FILE_READ_ATTRIBUTES, SHARE_ALL, true)?;
        let mut owner_sid = null_mut();
        let mut dacl: *mut ACL = null_mut();
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let rc = unsafe {
            GetSecurityInfo(
                handle.0,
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
                "GetSecurityInfo({}) failed with Win32 error {}",
                path.display(),
                rc
            ));
        }

        let res = unsafe {
            verify_security_descriptor_acl(
                sd,
                owner_sid,
                dacl,
                path,
                require_strict_protected_write_block,
            )
        };
        unsafe { LocalFree(sd as HLOCAL) };
        res
    }

    /// Verifies that a file or directory AND its full ancestor chain have no reparse points,
    /// are not hardlinked regular files, are NOT writable/deletable/hijackable by any
    /// non-SYSTEM / non-Administrator principal, and are owned by SYSTEM, Administrators,
    /// or TrustedInstaller when elevated.
    pub fn verify_admin_write_protected(
        path: &Path,
        enforce_when_unprivileged: bool,
    ) -> Result<(), String> {
        verify_no_reparse_ancestors(path)?;
        let _ = verify_non_reparse_no_hardlink(path)?;
        if !enforce_when_unprivileged && !is_process_elevated() {
            return Ok(());
        }
        verify_single_path_acl(path, true)?;

        // Walk strict ancestors (above `path`, stopping before drive root `C:\`) to prevent
        // parent-directory squatting/rename hijacking (e.g., `C:\ProgramData\NetworkHelper`).
        for anc in path.ancestors().skip(1) {
            if anc.parent().is_none() {
                break;
            }
            let strict_owned = is_networkhelper_owned_path(anc);
            verify_single_path_acl(anc, strict_owned)?;
        }
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn verify_sddl_string_for_test(
        sddl: &str,
        require_strict: bool,
    ) -> Result<(), String> {
        use windows_sys::Win32::Security::GetSecurityDescriptorOwner;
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
                "parse test SDDL failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let res = unsafe {
            let mut owner_sid = null_mut();
            let mut owner_defaulted = 0i32;
            if GetSecurityDescriptorOwner(sd, &mut owner_sid, &mut owner_defaulted) == 0 {
                return Err("GetSecurityDescriptorOwner failed".into());
            }
            let mut dacl_present = 0i32;
            let mut dacl: *mut ACL = null_mut();
            let mut dacl_defaulted = 0i32;
            if GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted) == 0
            {
                return Err("GetSecurityDescriptorDacl failed".into());
            }
            let dacl_ptr = if dacl_present != 0 { dacl } else { null_mut() };
            verify_security_descriptor_acl(
                sd,
                owner_sid,
                dacl_ptr,
                Path::new(r"C:\ProgramData\NetworkHelper\core\core-endpoint.json"),
                require_strict,
            )
        };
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

    /// Schedules deletion of a locked file on next system reboot.
    pub fn schedule_delete_on_reboot(path: &Path) {
        let wide = to_wide_null(path.as_os_str());
        unsafe {
            MoveFileExW(wide.as_ptr(), null(), MOVEFILE_DELAY_UNTIL_REBOOT);
        }
    }

    /// Renames a locked Windows binary (e.g., running `networkhelper-service.exe`) to a unique
    /// sibling `.del.<pid>.<nanos>` path so the canonical filename is freed immediately.
    pub fn rename_for_delayed_delete(path: &Path) -> Result<PathBuf, std::io::Error> {
        let parent = path.parent().ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "cannot rename path without parent directory",
            )
        })?;
        let base = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("networkhelper-service.exe");
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let pid = std::process::id();

        for attempt in 0..8u32 {
            let candidate = parent.join(format!("{}.del.{}.{}.{}", base, pid, nanos, attempt));
            if candidate.exists() {
                continue;
            }
            let src_w = to_wide_null(path.as_os_str());
            let dst_w = to_wide_null(candidate.as_os_str());
            let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), MOVEFILE_WRITE_THROUGH) };
            if ok != 0 {
                return Ok(candidate);
            }
            let err = std::io::Error::last_os_error();
            if err.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(err);
            }
        }
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "failed to allocate unique delayed-delete rename target",
        ))
    }

    /// Renames a locked binary to a unique `.del.<pid>.<nanos>.<attempt>` sibling and queues
    /// ONLY the unique renamed path for `MOVEFILE_DELAY_UNTIL_REBOOT` deletion.
    /// Never schedules the canonical installed binary path itself so an upgrade or reinstall
    /// before reboot is never deleted on next boot.
    pub fn rename_and_schedule_delete_on_reboot(path: &Path) -> Result<PathBuf, std::io::Error> {
        let renamed = rename_for_delayed_delete(path)?;
        schedule_delete_on_reboot(&renamed);
        Ok(renamed)
    }
}

#[cfg(unix)]
pub mod unix_sec {
    use super::{apply_unix_metadata_if_drifted, is_trusted_peer_executable, PeerProcessInfo};
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};
    use std::os::unix::io::RawFd;
    use std::path::{Path, PathBuf};

    struct OwnedFd(RawFd);

    impl Drop for OwnedFd {
        fn drop(&mut self) {
            if self.0 >= 0 {
                unsafe {
                    libc::close(self.0);
                }
            }
        }
    }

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

    /// Resolves peer executable image path for a local Unix IPC client PID where supported.
    pub fn query_peer_process_info(pid: u32) -> PeerProcessInfo {
        let executable_path = query_unix_pid_exe(pid);
        let trusted_install_location = executable_path
            .as_deref()
            .map(is_trusted_peer_executable)
            .unwrap_or(false);
        PeerProcessInfo {
            pid,
            executable_path,
            trusted_install_location,
        }
    }

    #[cfg(target_os = "linux")]
    fn query_unix_pid_exe(pid: u32) -> Option<PathBuf> {
        std::fs::read_link(format!("/proc/{}/exe", pid)).ok()
    }

    #[cfg(target_os = "macos")]
    fn query_unix_pid_exe(pid: u32) -> Option<PathBuf> {
        extern "C" {
            fn proc_pidpath(
                pid: libc::c_int,
                buffer: *mut libc::c_void,
                buffersize: u32,
            ) -> libc::c_int;
        }
        let mut buf = vec![0u8; 4096];
        let ret = unsafe {
            proc_pidpath(
                pid as libc::c_int,
                buf.as_mut_ptr() as *mut libc::c_void,
                buf.len() as u32,
            )
        };
        if ret <= 0 {
            return None;
        }
        let s = String::from_utf8_lossy(&buf[..ret as usize]).to_string();
        if s.is_empty() {
            None
        } else {
            Some(PathBuf::from(s))
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    fn query_unix_pid_exe(_pid: u32) -> Option<PathBuf> {
        None
    }

    #[inline]
    fn mode_to_u32(mode: libc::mode_t) -> u32 {
        #[allow(clippy::unnecessary_cast)]
        {
            mode as u32
        }
    }

    fn open_nofollow_verified(
        path: &Path,
        expect_dir: Option<bool>,
    ) -> Result<(OwnedFd, libc::stat), String> {
        let cstr = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| format!("invalid path with NUL: {}", path.display()))?;
        let mut flags = libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        if expect_dir == Some(true) {
            flags |= libc::O_DIRECTORY;
        } else {
            flags |= libc::O_NONBLOCK;
        }
        let fd = unsafe { libc::open(cstr.as_ptr(), flags) };
        if fd < 0 {
            return Err(format!(
                "open(O_NOFOLLOW, {}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let owned = OwnedFd(fd);
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(owned.0, &mut st) } != 0 {
            return Err(format!(
                "fstat({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let kind = st.st_mode & libc::S_IFMT;
        if kind == libc::S_IFDIR {
            if expect_dir == Some(false) {
                return Err(format!(
                    "refusing directory where regular file expected: {}",
                    path.display()
                ));
            }
        } else if kind == libc::S_IFREG {
            if expect_dir == Some(true) {
                return Err(format!(
                    "refusing regular file where directory expected: {}",
                    path.display()
                ));
            }
            if st.st_nlink > 1 {
                return Err(format!(
                    "refusing hardlinked file {} (links={})",
                    path.display(),
                    st.st_nlink
                ));
            }
        } else {
            return Err(format!(
                "refusing non-regular/symlink filesystem entry {}",
                path.display()
            ));
        }
        Ok((owned, st))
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

    /// Applies mode strictly via an `O_NOFOLLOW`-verified file descriptor (never follows symlinks
    /// and rejects hardlinked regular files).
    #[allow(dead_code)]
    pub fn chmod_path(path: &Path, mode: u32) -> Result<(), String> {
        let (fd, _st) = open_nofollow_verified(path, None)?;
        fchmod_fd(fd.0, mode)
    }

    /// Hardens a regular file or directory via a single `O_NOFOLLOW`-verified descriptor, running
    /// `fchown` FIRST (when `target_owner` is specified and drifted) and `fchmod` SECOND.
    pub fn harden_path_fd(
        path: &Path,
        expect_dir: Option<bool>,
        target_mode: u32,
        target_owner: Option<(u32, u32)>,
    ) -> Result<(), String> {
        let (fd, st) = open_nofollow_verified(path, expect_dir)?;
        if let Some((uid, gid)) = target_owner {
            if st.st_uid != uid || st.st_gid != gid {
                fchown_fd(fd.0, uid, gid)?;
            }
        }
        if (mode_to_u32(st.st_mode) & 0o777) != target_mode {
            fchmod_fd(fd.0, target_mode)?;
        }
        Ok(())
    }

    /// Hardens a directory via an `O_NOFOLLOW | O_DIRECTORY` descriptor only when owner/mode
    /// drifted (preserving read-only `ProtectSystem=strict` compliant ancestors), running
    /// `fchown(0, 0)` strictly before `fchmod(target_mode)`.
    pub fn harden_dir_fd_if_drifted(
        path: &Path,
        target_mode: u32,
        is_root: bool,
    ) -> Result<(), String> {
        let (fd, st) = open_nofollow_verified(path, Some(true))?;
        apply_unix_metadata_if_drifted(
            mode_to_u32(st.st_mode),
            target_mode,
            st.st_uid,
            st.st_gid,
            is_root,
            |m| fchmod_fd(fd.0, m),
            |u, g| fchown_fd(fd.0, u, g),
        )
    }

    /// Hardens a regular non-hardlinked file via an `O_NOFOLLOW` descriptor only when owner/mode
    /// drifted, running `fchown(0, 0)` strictly before `fchmod(file_mode)`.
    pub fn harden_file_fd_if_drifted(
        path: &Path,
        admin_private: bool,
        is_root: bool,
    ) -> Result<(), String> {
        let (fd, st) = open_nofollow_verified(path, Some(false))?;
        let current_mode = mode_to_u32(st.st_mode);
        let file_mode = if admin_private {
            0o600
        } else if (current_mode & 0o100) != 0 {
            0o755
        } else {
            0o644
        };
        apply_unix_metadata_if_drifted(
            current_mode,
            file_mode,
            st.st_uid,
            st.st_gid,
            is_root,
            |m| fchmod_fd(fd.0, m),
            |u, g| fchown_fd(fd.0, u, g),
        )
    }

    /// Hardens a bound Unix domain socket inside an already-locked parent directory (POSIX forbids
    /// `open(2)` on `S_IFSOCK`): verifies `symlink_metadata` is a real socket, runs `lchown` FIRST,
    /// then applies permissions.
    pub fn harden_unix_socket_path(
        sock_path: &Path,
        target_owner: Option<(u32, u32)>,
        mode: u32,
    ) -> Result<(), String> {
        let meta = std::fs::symlink_metadata(sock_path)
            .map_err(|e| format!("stat socket {}: {}", sock_path.display(), e))?;
        if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
            return Err(format!(
                "refusing symlink or non-socket at {}",
                sock_path.display()
            ));
        }
        if let Some((uid, gid)) = target_owner {
            chown_path(sock_path, uid, gid)?;
        }
        std::fs::set_permissions(sock_path, std::fs::Permissions::from_mode(mode))
            .map_err(|e| format!("chmod({:o}, {}): {}", mode, sock_path.display(), e))
    }

    pub fn fchmod_fd(fd: RawFd, mode: u32) -> Result<(), String> {
        let rc = unsafe { libc::fchmod(fd, mode as libc::mode_t) };
        if rc != 0 {
            return Err(format!(
                "fchmod(fd={}, {:o}) failed: {}",
                fd,
                mode,
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    pub fn fchown_fd(fd: RawFd, uid: u32, gid: u32) -> Result<(), String> {
        let rc = unsafe { libc::fchown(fd, uid as libc::uid_t, gid as libc::gid_t) };
        if rc != 0 {
            return Err(format!(
                "fchown(fd={}, {}:{}) failed: {}",
                fd,
                uid,
                gid,
                std::io::Error::last_os_error()
            ));
        }
        Ok(())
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

#[cfg(any(unix, test))]
fn unix_harden_needed(
    current_mode: u32,
    target_mode: u32,
    current_uid: u32,
    current_gid: u32,
    is_root: bool,
) -> (bool, bool) {
    let needs_chmod = (current_mode & 0o777) != target_mode;
    let needs_chown = is_root && (current_uid != 0 || current_gid != 0);
    (needs_chmod, needs_chown)
}

#[cfg(any(unix, test))]
fn apply_unix_metadata_if_drifted<FChmod, FChown>(
    current_mode: u32,
    target_mode: u32,
    current_uid: u32,
    current_gid: u32,
    is_root: bool,
    chmod_fn: FChmod,
    chown_fn: FChown,
) -> Result<(), String>
where
    FChmod: FnOnce(u32) -> Result<(), String>,
    FChown: FnOnce(u32, u32) -> Result<(), String>,
{
    let (needs_chmod, needs_chown) =
        unix_harden_needed(current_mode, target_mode, current_uid, current_gid, is_root);
    // Reclaim ownership FIRST so a non-root previous owner cannot mutate permissions before chmod.
    if needs_chown {
        chown_fn(0, 0)?;
    }
    if needs_chmod {
        chmod_fn(target_mode)?;
    }
    Ok(())
}

/// Rejects symlinks/reparse points across the ancestor chain, creates missing segments safely,
/// and enforces hardened ownership + protected ACLs/permissions on EVERY owned segment in the
/// `NetworkHelper` directory tree IMMEDIATELY parent-before-child inside the component walk loop
/// (e.g., `C:\ProgramData\NetworkHelper` BEFORE creating or traversing `\core`,
/// `C:\Program Files\NetworkHelper` BEFORE creating or traversing `\bin`).
pub fn ensure_secure_dir(path: &Path, admin_private: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        networkhelper_service_protocol::win_hardening::validate_local_disk_path(path)?;
        win::verify_no_reparse_ancestors(path)?;
    }

    #[cfg(target_os = "windows")]
    let win_elevated = win::is_process_elevated();
    #[cfg(target_os = "windows")]
    let (win_dir_sddl, win_file_sddl) = if admin_private {
        (
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
            "D:P(A;;FA;;;SY)(A;;FA;;;BA)",
        )
    } else {
        (
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FRFX;;;AU)",
            "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRFX;;;AU)",
        )
    };
    #[cfg(unix)]
    let unix_mode = if admin_private { 0o700 } else { 0o755 };
    #[cfg(unix)]
    let unix_is_root = unix_sec::current_euid() == 0;

    // Create/verify component-by-component and lock down each owned/created parent IMMEDIATELY
    // before creating or entering any child segment (closing parent-before-child TOCTOU).
    // On elevated Windows, owned segments are atomically created with SECURITY_ATTRIBUTES and
    // unprivileged squatted directories are checked for exclusive handles & quarantined aside.
    let mut current = PathBuf::new();
    let mut inside_owned_tree = false;
    for comp in path.components() {
        current.push(comp);
        if current.parent().is_none() {
            continue;
        }
        if let Component::Normal(name) = comp {
            if is_networkhelper_owned_component(name) {
                inside_owned_tree = true;
            }
        }
        let is_leaf = current == path;

        #[cfg(target_os = "windows")]
        if win_elevated && (inside_owned_tree || is_leaf) {
            networkhelper_service_protocol::win_hardening::ensure_owned_dir_component_elevated(
                &current,
                win_dir_sddl,
                win_file_sddl,
                if admin_private {
                    "service admin-private"
                } else {
                    "service install-readonly"
                },
            )?;
            continue;
        }

        let mut created_now = false;
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    #[cfg(target_os = "macos")]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if meta.uid() == 0
                            && current != path
                            && std::fs::metadata(&current)
                                .map(|m| m.is_dir())
                                .unwrap_or(false)
                        {
                            continue;
                        }
                    }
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
                created_now = true;
            }
            Err(e) => {
                return Err(format!("stat dir {}: {}", current.display(), e));
            }
        }

        if inside_owned_tree || created_now || is_leaf {
            #[cfg(target_os = "windows")]
            if win_elevated {
                if admin_private {
                    win::apply_admin_private_acl(&current)?;
                } else {
                    win::apply_install_readonly_acl(&current)?;
                }
            }
            #[cfg(unix)]
            {
                unix_sec::harden_dir_fd_if_drifted(&current, unix_mode, unix_is_root)?;
            }
        }
    }

    if is_networkhelper_owned_path(path) {
        harden_owned_subtree_recursive(path, admin_private)?;
    }
    #[cfg(target_os = "windows")]
    networkhelper_service_protocol::win_hardening::verify_admin_write_protected(
        path,
        win_elevated,
    )?;
    Ok(())
}

/// Recursively hardens pre-existing subdirectories and regular files inside an owned
/// `NetworkHelper` subtree so pre-created `SE_DACL_PROTECTED` or user-writable child files
/// cannot remain modifiable after directory lockdown, rejecting any symlinks, reparse points,
/// or NTFS/Unix hardlinks (`nNumberOfLinks > 1` / `nlink > 1`).
fn harden_owned_subtree_recursive(root: &Path, admin_private: bool) -> Result<(), String> {
    const MAX_DEPTH: usize = 32;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    #[cfg(target_os = "windows")]
    let win_elevated = win::is_process_elevated();
    #[cfg(unix)]
    let unix_is_root = unix_sec::current_euid() == 0;

    while let Some((dir, depth)) = stack.pop() {
        if depth > MAX_DEPTH {
            return Err(format!(
                "refusing overly deep directory hierarchy under {}",
                root.display()
            ));
        }
        let entries =
            std::fs::read_dir(&dir).map_err(|e| format!("read dir {}: {}", dir.display(), e))?;
        for entry_res in entries {
            let entry = entry_res.map_err(|e| format!("iterate dir {}: {}", dir.display(), e))?;
            let child = entry.path();
            let meta = std::fs::symlink_metadata(&child)
                .map_err(|e| format!("stat child {}: {}", child.display(), e))?;
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "refusing symlink inside secured directory {}",
                    child.display()
                ));
            }
            #[cfg(target_os = "windows")]
            {
                let is_dir = win::verify_non_reparse_no_hardlink(&child)?;
                if win_elevated {
                    if admin_private {
                        win::apply_admin_private_acl(&child)?;
                    } else {
                        win::apply_install_readonly_acl(&child)?;
                    }
                }
                if is_dir {
                    stack.push((child, depth + 1));
                }
            }
            #[cfg(unix)]
            {
                if meta.is_dir() {
                    let dir_mode = if admin_private { 0o700 } else { 0o755 };
                    unix_sec::harden_dir_fd_if_drifted(&child, dir_mode, unix_is_root)?;
                    stack.push((child, depth + 1));
                } else if meta.is_file() {
                    unix_sec::harden_file_fd_if_drifted(&child, admin_private, unix_is_root)?;
                } else {
                    return Err(format!(
                        "refusing non-regular file inside secured directory {}",
                        child.display()
                    ));
                }
            }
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

    #[test]
    fn owned_hardening_segments_includes_networkhelper_parent_and_children() {
        #[cfg(target_os = "windows")]
        {
            let target = Path::new(r"C:\ProgramData\NetworkHelper\core");
            let segs = owned_hardening_segments(target, &[]);
            assert_eq!(
                segs,
                vec![
                    PathBuf::from(r"C:\ProgramData\NetworkHelper"),
                    PathBuf::from(r"C:\ProgramData\NetworkHelper\core"),
                ]
            );

            let bin = Path::new(r"C:\Program Files\NetworkHelper\bin");
            let bin_segs = owned_hardening_segments(bin, &[]);
            assert_eq!(
                bin_segs,
                vec![
                    PathBuf::from(r"C:\Program Files\NetworkHelper"),
                    PathBuf::from(r"C:\Program Files\NetworkHelper\bin"),
                ]
            );
        }
        #[cfg(unix)]
        {
            let target = Path::new("/Library/Application Support/NetworkHelper/core");
            let segs = owned_hardening_segments(target, &[]);
            assert_eq!(
                segs,
                vec![
                    PathBuf::from("/Library/Application Support/NetworkHelper"),
                    PathBuf::from("/Library/Application Support/NetworkHelper/core"),
                ]
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn builds_sddl_with_mandatory_medium_integrity_and_omits_create_pipe_instance() {
        // Explicit client mask 0x0012019b MUST NOT grant FILE_CREATE_PIPE_INSTANCE (0x4),
        // while keeping READ_CONTROL (0x20000) so Medium-IL clients can verify the server owner.
        assert_eq!(
            win::SERVICE_PIPE_CLIENT_ACCESS_MASK & win::FILE_CREATE_PIPE_INSTANCE_BIT,
            0
        );
        assert_ne!(win::SERVICE_PIPE_CLIENT_ACCESS_MASK & 0x0002_0000, 0);

        let sid = "S-1-5-21-3623811015-3361044348-30300820-1001";
        let sddl = win::build_service_pipe_sddl(Some(sid));
        assert_eq!(
            sddl,
            format!(
                "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x0012019b;;;{})S:(ML;;NWNR;;;ME)",
                sid
            )
        );
        assert!(!sddl.contains("GRGW"));
        assert!(!sddl.contains("WD"));

        // Verify the SDDL parses cleanly via Win32 ConvertStringSecurityDescriptorToSecurityDescriptorW.
        {
            use std::os::windows::ffi::OsStrExt;
            use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
            use windows_sys::Win32::Security::Authorization::{
                ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
            };
            use windows_sys::Win32::Security::PSECURITY_DESCRIPTOR;

            let wide: Vec<u16> = std::ffi::OsStr::new(&sddl)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            let mut sd: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            let ok = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    wide.as_ptr(),
                    SDDL_REVISION_1,
                    &mut sd,
                    std::ptr::null_mut(),
                )
            };
            assert_ne!(ok, 0, "service pipe SDDL must parse via Win32");
            assert!(!sd.is_null());
            unsafe { LocalFree(sd as HLOCAL) };
        }

        // Invalid or missing client SID must fail closed to SY/BA only (NEVER IU!)
        let fallback_bad = win::build_service_pipe_sddl(Some("S-1-1-0"));
        assert_eq!(fallback_bad, "D:P(A;;GA;;;SY)(A;;GA;;;BA)S:(ML;;NWNR;;;ME)");
        let fallback_none = win::build_service_pipe_sddl(None);
        assert_eq!(
            fallback_none,
            "D:P(A;;GA;;;SY)(A;;GA;;;BA)S:(ML;;NWNR;;;ME)"
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn ensure_secure_dir_rejects_unc_and_device_prefixes() {
        assert!(
            ensure_secure_dir(Path::new(r"\\attacker\share\NetworkHelper\core"), true).is_err()
        );
        assert!(
            ensure_secure_dir(Path::new(r"\\?\UNC\attacker\share\NetworkHelper"), true).is_err()
        );
        assert!(ensure_secure_dir(Path::new(r"\\.\C:\ProgramData\NetworkHelper"), true).is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn rename_for_delayed_delete_frees_original_path() {
        let dir = std::env::temp_dir().join(format!("nh-del-rename-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let target = dir.join("networkhelper-service.exe");
        std::fs::write(&target, b"dummy").unwrap();

        let renamed = win::rename_for_delayed_delete(&target).unwrap();
        assert!(!target.exists(), "canonical binary path must be freed");
        assert!(renamed.exists(), "renamed temp file must exist");
        assert!(renamed
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("networkhelper-service.exe.del."));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn allows_owner_rights_s_1_3_4_when_owner_is_privileged_and_rejects_unprivileged() {
        // Core writes core-endpoint.json with D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW) under LocalSystem.
        assert!(
            win::verify_sddl_string_for_test("O:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)", true)
                .is_ok(),
            "LocalSystem-owned file with OWNER RIGHTS (S-1-3-4) must pass strict verification"
        );
        assert!(
            win::verify_sddl_string_for_test("O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)", true)
                .is_ok(),
            "Administrators-owned file with OWNER RIGHTS (S-1-3-4) must pass strict verification"
        );
        // Non-privileged owner MUST still be rejected even with OW ACE.
        assert!(win::verify_sddl_string_for_test(
            "O:S-1-5-21-3623811015-3361044348-30300820-1001D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)",
            true
        )
        .is_err());
        // Everyone write access MUST still be rejected even when owner is SYSTEM.
        assert!(win::verify_sddl_string_for_test(
            "O:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;WD)",
            true
        )
        .is_err());
        // Missing SE_DACL_PROTECTED (`P`) MUST be rejected in strict mode.
        assert!(win::verify_sddl_string_for_test(
            "O:SYD:(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)",
            true
        )
        .is_err());

        // When elevated (e.g. CI runners), also verify end-to-end NTFS ACL check via verify_admin_write_protected.
        if win::is_process_elevated() {
            let root = std::env::var_os("ProgramData")
                .map(PathBuf::from)
                .unwrap_or_else(std::env::temp_dir)
                .join(format!("NetworkHelper-OwAclTest-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            let core_dir = root.join("core");
            ensure_secure_dir(&core_dir, true).unwrap();
            let ep_file = core_dir.join("core-endpoint.json");
            std::fs::write(&ep_file, b"{\"httpUrl\":\"http://127.0.0.1:35566\"}").unwrap();
            win::apply_protected_sddl(&ep_file, "D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW)").unwrap();
            assert!(
                win::verify_admin_write_protected(&ep_file, true).is_ok(),
                "real NTFS file with D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;OW) must pass verify_admin_write_protected"
            );
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn reparse_ancestor_missing_error_classification_fails_closed_on_access_denied() {
        use windows_sys::Win32::Foundation::{
            ERROR_ACCESS_DENIED, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
        };
        assert!(win::is_missing_path_error(ERROR_FILE_NOT_FOUND));
        assert!(win::is_missing_path_error(ERROR_PATH_NOT_FOUND));
        assert!(!win::is_missing_path_error(ERROR_ACCESS_DENIED));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn rejects_ntfs_hardlinked_regular_files_in_readonly_open_and_secure_dir() {
        let root =
            std::env::temp_dir().join(format!("NetworkHelper-HardlinkTest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let core_dir = root.join("core");
        std::fs::create_dir_all(&core_dir).unwrap();

        let original = root.join("external-source.txt");
        let hardlink = core_dir.join("config.yaml");
        std::fs::write(&original, b"squatted").unwrap();
        std::fs::hard_link(&original, &hardlink).unwrap();

        assert!(
            win::open_verified_readonly_file(&hardlink).is_err(),
            "open_verified_readonly_file must reject NTFS hardlinked files"
        );
        assert!(
            win::verify_admin_write_protected(&hardlink, false).is_err(),
            "verify_admin_write_protected must reject NTFS hardlinked files"
        );
        assert!(
            ensure_secure_dir(&core_dir, true).is_err(),
            "ensure_secure_dir must reject pre-existing hardlinked files inside owned NetworkHelper subtrees"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn unix_harden_skips_chmod_and_chown_on_compliant_readonly_ancestors() {
        // Compliant 0o700 root:root ancestor under read-only ProtectSystem=strict must NOT invoke chmod/chown.
        let mut chmod_called = false;
        let mut chown_called = false;
        let ok_res = apply_unix_metadata_if_drifted(
            0o40700,
            0o700,
            0,
            0,
            true,
            |_| {
                chmod_called = true;
                Err("EROFS".into())
            },
            |_, _| {
                chown_called = true;
                Err("EROFS".into())
            },
        );
        assert!(
            ok_res.is_ok(),
            "compliant ancestor must succeed without EROFS"
        );
        assert!(!chmod_called);
        assert!(!chown_called);

        // Drifted mode MUST attempt chmod and fail closed on EROFS.
        let mode_drift = apply_unix_metadata_if_drifted(
            0o40755,
            0o700,
            0,
            0,
            true,
            |_| Err("EROFS".into()),
            |_, _| Ok(()),
        );
        assert!(mode_drift.is_err());

        // Drifted owner (uid != 0 or gid != 0) when root MUST attempt chown and fail closed on EROFS.
        let uid_drift = apply_unix_metadata_if_drifted(
            0o40700,
            0o700,
            1000,
            0,
            true,
            |_| Ok(()),
            |_, _| Err("EROFS".into()),
        );
        assert!(uid_drift.is_err());

        let gid_drift = apply_unix_metadata_if_drifted(
            0o40700,
            0o700,
            0,
            1000,
            true,
            |_| Ok(()),
            |_, _| Err("EROFS".into()),
        );
        assert!(gid_drift.is_err());

        // Non-root compliant mode must skip both chmod and chown even when uid != 0.
        let non_root_ok = apply_unix_metadata_if_drifted(
            0o40700,
            0o700,
            1000,
            1000,
            false,
            |_| Err("EROFS".into()),
            |_, _| Err("EROFS".into()),
        );
        assert!(non_root_ok.is_ok());
    }

    #[test]
    fn unix_harden_runs_chown_strictly_before_chmod_when_both_drifted() {
        let order = std::cell::RefCell::new(Vec::<&'static str>::new());
        let res = apply_unix_metadata_if_drifted(
            0o40777,
            0o700,
            1000,
            1000,
            true,
            |mode| {
                assert_eq!(mode, 0o700);
                order.borrow_mut().push("chmod");
                Ok(())
            },
            |uid, gid| {
                assert_eq!((uid, gid), (0, 0));
                order.borrow_mut().push("chown");
                Ok(())
            },
        );
        assert!(res.is_ok());
        assert_eq!(*order.borrow(), vec!["chown", "chmod"]);
    }
}
