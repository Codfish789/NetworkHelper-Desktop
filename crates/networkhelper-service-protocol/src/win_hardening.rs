use crate::{is_networkhelper_owned_component, is_networkhelper_owned_path};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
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
    GetSecurityDescriptorControl, GetSecurityDescriptorDacl, GetTokenInformation,
    LookupPrivilegeValueW, TokenElevation, TokenUser, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
    ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
    SE_DACL_PROTECTED, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES, TOKEN_ELEVATION,
    TOKEN_PRIVILEGES, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, GetFileAttributesW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
    FILE_APPEND_DATA, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DELETE_CHILD,
    FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
    FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA,
    FILE_WRITE_EA, INVALID_FILE_ATTRIBUTES, OPEN_EXISTING, READ_CONTROL, WRITE_DAC, WRITE_OWNER,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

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

const ANCESTOR_HIJACK_MASK: u32 = FILE_DELETE_CHILD
    | 0x0001_0000 // DELETE
    | 0x0004_0000 // WRITE_DAC
    | 0x0008_0000 // WRITE_OWNER
    | 0x1000_0000; // GENERIC_ALL

const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

const ADMIN_PRIVATE_DIR_SDDL: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)";
const ADMIN_PRIVATE_FILE_SDDL: &str = "D:P(A;;FA;;;SY)(A;;FA;;;BA)";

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

fn to_wide_null(s: &OsStr) -> Vec<u16> {
    s.encode_wide().chain(std::iter::once(0)).collect()
}

fn is_missing_path_error(code: u32) -> bool {
    code == ERROR_FILE_NOT_FOUND || code == ERROR_PATH_NOT_FOUND
}

fn is_privileged_sid(sid: &str) -> bool {
    // S-1-5-18 = LocalSystem, S-1-5-32-544 = Built-in Administrators, S-1-5-80-956008885-... = TrustedInstaller
    sid == "S-1-5-18"
        || sid == "S-1-5-32-544"
        || sid == "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"
}

/// Validates that a Windows path uses strictly a local drive letter prefix (`Disk` or `VerbatimDisk`)
/// with no `..` traversal or control characters (blocking UNC / SMB / device prefixes before any FS syscall).
pub fn validate_local_disk_path(path: &Path) -> Result<(), String> {
    let raw = path.to_string_lossy();
    if raw.trim().is_empty() || raw.chars().any(|c| c.is_control()) {
        return Err("path is empty or contains control characters".into());
    }
    if !path.is_absolute() {
        return Err(format!("refusing non-absolute path: {}", path.display()));
    }
    let mut saw_disk_prefix = false;
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => match p.kind() {
                Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {
                    saw_disk_prefix = true;
                }
                _ => {
                    return Err(format!(
                        "refusing UNC or non-disk Windows path prefix: {}",
                        path.display()
                    ));
                }
            },
            Component::ParentDir => {
                return Err(format!("refusing traversal in path: {}", path.display()));
            }
            _ => {}
        }
    }
    if !saw_disk_prefix {
        return Err(format!(
            "refusing path without explicit local drive letter: {}",
            path.display()
        ));
    }
    Ok(())
}

/// Returns true when the current Windows process token is elevated (Administrator / High IL).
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
        let ok = GetTokenInformation(token, TokenUser, buf.as_mut_ptr() as *mut _, len, &mut len);
        CloseHandle(token);
        if ok == 0 {
            return None;
        }
        let user = &*(buf.as_ptr() as *const TOKEN_USER);
        sid_to_string(user.User.Sid)
    }
}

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

fn parse_sddl_dacl(
    path_label: &str,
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
            path_label,
            std::io::Error::last_os_error()
        ));
    }
    let mut dacl_present = 0i32;
    let mut dacl: *mut ACL = null_mut();
    let mut dacl_defaulted = 0i32;
    let got =
        unsafe { GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted) };
    if got == 0 || dacl_present == 0 || dacl.is_null() {
        unsafe { LocalFree(sd as HLOCAL) };
        return Err(format!("extract DACL for {}", path_label));
    }
    Ok((sd, dacl))
}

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

/// Returns true if `path` exists and carries `FILE_ATTRIBUTE_REPARSE_POINT`.
pub fn is_reparse_point_if_exists(path: &Path) -> Result<bool, String> {
    let wide = to_wide_null(path.as_os_str());
    let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
    if attrs == INVALID_FILE_ATTRIBUTES {
        let err = unsafe { GetLastError() };
        if is_missing_path_error(err) {
            return Ok(false);
        }
        return Err(format!(
            "GetFileAttributesW({}) failed with Win32 error {} (fail-closed)",
            path.display(),
            err
        ));
    }
    Ok((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
}

/// Verifies that neither `path` nor any existing ancestor directory above the drive root
/// is a Windows reparse point (junction or directory symlink). Fails closed on unexpected errors.
pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
    for anc in path.ancestors() {
        if anc.parent().is_none() {
            break;
        }
        if is_reparse_point_if_exists(anc)? {
            return Err(format!(
                "refusing reparse point / junction in path chain: {}",
                anc.display()
            ));
        }
    }
    Ok(())
}

/// Verifies via a non-reparse handle that `path` is neither a reparse point nor a hardlinked
/// regular file (`nNumberOfLinks > 1`), returning `true` if `path` is a directory.
pub fn verify_non_reparse_no_hardlink(path: &Path) -> Result<bool, String> {
    let (_handle, info) = open_verified_handle(path, FILE_READ_ATTRIBUTES, SHARE_ALL, true)?;
    Ok((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0)
}

/// Applies privileged owner (`SY` or `BA`) + protected `SY`/`BA`-only DACL directly to an already-open
/// verified file or directory handle (zero path TOCTOU).
pub fn apply_admin_private_acl_on_handle(handle: HANDLE, is_dir: bool) -> Result<(), String> {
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

    let sddl = if is_dir {
        ADMIN_PRIVATE_DIR_SDDL
    } else {
        ADMIN_PRIVATE_FILE_SDDL
    };
    let res = (|| -> Result<(), String> {
        let (sd, dacl) = parse_sddl_dacl("<handle>", sddl)?;
        let rc = unsafe {
            SetSecurityInfo(
                handle,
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
        if rc != ERROR_SUCCESS {
            return Err(format!(
                "SetSecurityInfo(handle) failed with Win32 error {}",
                rc
            ));
        }
        Ok(())
    })();

    unsafe { LocalFree(owner_psid as HLOCAL) };
    res
}

/// Applies privileged owner (`SY` or `BA`) + protected `SY`/`BA`-only DACL onto an existing
/// non-reparse, non-hardlinked path using handle-based `SetSecurityInfo`, falling back to
/// two-step ownership reclaim + NTFS file-ID verified DACL replacement if squatted.
pub fn apply_admin_private_acl(path: &Path) -> Result<(), String> {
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
        match open_verified_handle(
            path,
            READ_CONTROL | WRITE_OWNER | WRITE_DAC | FILE_READ_ATTRIBUTES,
            SHARE_ALL,
            true,
        ) {
            Ok((handle, info)) => {
                let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                let sddl = if is_dir {
                    ADMIN_PRIVATE_DIR_SDDL
                } else {
                    ADMIN_PRIVATE_FILE_SDDL
                };
                let (sd, dacl) = parse_sddl_dacl(&path.display().to_string(), sddl)?;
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
            }
            Err(open_err) => {
                if open_err.starts_with("refusing ") {
                    return Err(open_err);
                }
            }
        }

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
        let sddl = if is_dir {
            ADMIN_PRIVATE_DIR_SDDL
        } else {
            ADMIN_PRIVATE_FILE_SDDL
        };
        let (sd, dacl) = parse_sddl_dacl(&path.display().to_string(), sddl)?;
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
            _ => {}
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

/// Verifies that `path` and its ancestor chain have no reparse points, `path` is not a hardlink,
/// and (when elevated or `enforce_when_unprivileged`) `path` and its NetworkHelper-owned ancestors
/// are owned by SYSTEM/Administrators/TrustedInstaller with `SE_DACL_PROTECTED` and zero
/// non-privileged write/delete ACEs.
pub fn verify_admin_write_protected(
    path: &Path,
    enforce_when_unprivileged: bool,
) -> Result<(), String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;
    let _ = verify_non_reparse_no_hardlink(path)?;
    if !enforce_when_unprivileged && !is_process_elevated() {
        return Ok(());
    }
    verify_single_path_acl(path, true)?;
    for anc in path.ancestors().skip(1) {
        if anc.parent().is_none() {
            break;
        }
        let strict_owned = is_networkhelper_owned_path(anc);
        verify_single_path_acl(anc, strict_owned)?;
    }
    Ok(())
}

fn harden_subtree_recursive(root: &Path, apply_acl: bool) -> Result<(), String> {
    const MAX_DEPTH: usize = 32;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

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
                    "refusing symlink inside admin-private directory {}",
                    child.display()
                ));
            }
            let is_dir = verify_non_reparse_no_hardlink(&child)?;
            if apply_acl {
                apply_admin_private_acl(&child)?;
            }
            if is_dir {
                stack.push((child, depth + 1));
            }
        }
    }
    Ok(())
}

/// Ensures `path` exists as an admin-private directory (`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`)
/// owned by `SY`/`BA`, rejecting reparse points on every ancestor and target, and rejecting
/// NTFS hardlinks (`nNumberOfLinks > 1`) on existing files inside the directory.
///
/// When `always_harden_subtree` is `false` (used for live WebView2 profile directories that may
/// hold exclusive browser locks across single-instance relaunches), if `path` ALREADY passes
/// strict `verify_admin_write_protected` (proving no standard user could have written inside),
/// recursive child re-ACLing is skipped; otherwise (first creation or squatted directory), the
/// entire pre-existing subtree is validated and hardened before verification.
pub fn ensure_admin_private_dir(path: &Path, always_harden_subtree: bool) -> Result<(), String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;

    let elevated = is_process_elevated();

    // Fast path when directory already exists and is strictly admin-private verified.
    // Still run a fast non-mutating subtree validation against symlinks/reparse points.
    if !always_harden_subtree && elevated {
        if let Ok(is_dir) = verify_non_reparse_no_hardlink(path) {
            if is_dir && verify_admin_write_protected(path, true).is_ok() {
                validate_subtree_no_reparse_readonly(path)?;
                return Ok(());
            }
        }
    }

    // Create/verify component-by-component and reclaim ownership + apply protected ACL on every
    // owned or newly created parent segment IMMEDIATELY before creating or traversing any child
    // (closing parent-before-child directory creation TOCTOU windows).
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
        let mut created_now = false;
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || is_reparse_point_if_exists(&current)? {
                    return Err(format!(
                        "refusing symlink/reparse directory component {}",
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
            Err(e) => return Err(format!("stat dir {}: {}", current.display(), e)),
        }
        let is_leaf = current == path;
        if elevated && (inside_owned_tree || created_now || is_leaf) {
            apply_admin_private_acl(&current)?;
        }
    }

    let is_dir = verify_non_reparse_no_hardlink(path)?;
    if !is_dir {
        return Err(format!("expected directory at {}", path.display()));
    }

    if is_networkhelper_owned_path(path) {
        harden_subtree_recursive(path, elevated)?;
    }

    if elevated {
        verify_admin_write_protected(path, true)?;
    }
    Ok(())
}

const WEBVIEW_MODIFY_NO_ACL_HEX: &str = "0x001301ff";
const WEBVIEW_PARENT_DIR_SDDL: &str =
    "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;FX;;;AC)(A;;FX;;;S-1-15-2-2)";
const WEBVIEW_FORBIDDEN_NONPRIV_MASK: u32 = 0x0004_0000 // WRITE_DAC
    | 0x0008_0000 // WRITE_OWNER
    | 0x1000_0000; // GENERIC_ALL

fn is_allowed_webview_nonpriv_sid(sid: &str) -> bool {
    // Strictly permit sandboxed Edge WebView2 AppContainer SIDs only (`AC` / `S-1-15-2-2`).
    // Elevated desktop processes hold `BA` (`S-1-5-32-544`) or `SY` (`S-1-5-18`) in their token,
    // so granting `{user_sid}` is unnecessary and would expose the elevated profile to Medium-IL
    // same-user tampering.
    sid == "S-1-15-2-1" || sid == "S-1-15-2-2"
}

unsafe fn verify_elevated_webview_security_descriptor(
    sd: PSECURITY_DESCRIPTOR,
    owner_sid: *mut std::ffi::c_void,
    dacl: *mut ACL,
    path: &Path,
) -> Result<(), String> {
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
        let ace_type = header.AceType as u32;
        match ace_type {
            ACCESS_ALLOWED_ACE_TYPE | ACCESS_ALLOWED_CALLBACK_ACE_TYPE => {
                if (header.AceSize as usize) < std::mem::size_of::<ACCESS_ALLOWED_ACE>() {
                    return Err(format!("malformed short ACE {} on {}", i, path.display()));
                }
                let ace = &*(ace_ptr as *const ACCESS_ALLOWED_ACE);
                let sid_ptr = &ace.SidStart as *const u32 as *mut std::ffi::c_void;
                let sid_str = sid_to_string(sid_ptr).ok_or_else(|| {
                    format!("unable to decode ACE {} SID on {}", i, path.display())
                })?;
                if is_privileged_sid(&sid_str) {
                    continue;
                }
                if !is_allowed_webview_nonpriv_sid(&sid_str) {
                    return Err(format!(
                        "{} grants WebView2 access to unauthorized SID {}",
                        path.display(),
                        sid_str
                    ));
                }
                if (ace.Mask & WEBVIEW_FORBIDDEN_NONPRIV_MASK) != 0 {
                    return Err(format!(
                        "{} grants forbidden ACL-control mask 0x{:x} to non-privileged SID {}",
                        path.display(),
                        ace.Mask,
                        sid_str
                    ));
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
            _ => {}
        }
    }
    Ok(())
}

/// Verifies that an elevated WebView2 profile directory is owned by `SY`/`BA`, has
/// `SE_DACL_PROTECTED`, grants zero `WRITE_DAC`/`WRITE_OWNER`/`GENERIC_ALL` rights to
/// non-privileged entries, contains zero unauthorized SIDs (only `SY`/`BA` + AppContainer
/// `AC`/`S-1-15-2-2`), and sits under strictly write-protected `NetworkHelper*` owned ancestors
/// and non-hijackable OS ancestors.
pub fn verify_elevated_webview_acl(path: &Path) -> Result<(), String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;
    let _ = verify_non_reparse_no_hardlink(path)?;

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
    let res = unsafe { verify_elevated_webview_security_descriptor(sd, owner_sid, dacl, path) };
    unsafe { LocalFree(sd as HLOCAL) };
    res?;

    for anc in path.ancestors().skip(1) {
        if anc.parent().is_none() {
            break;
        }
        let strict_owned = is_networkhelper_owned_path(anc);
        verify_single_path_acl(anc, strict_owned)?;
    }
    Ok(())
}

/// Fast non-mutating directory walk rejecting symlinks, NTFS reparse points / junctions, and
/// hardlinks inside `root` without attempting to rewrite ACLs on actively locked browser files.
pub fn validate_subtree_no_reparse_readonly(root: &Path) -> Result<(), String> {
    const MAX_DEPTH: usize = 32;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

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
            let meta = match std::fs::symlink_metadata(&child) {
                Ok(m) => m,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("stat child {}: {}", child.display(), e)),
            };
            if meta.file_type().is_symlink() || is_reparse_point_if_exists(&child)? {
                return Err(format!(
                    "refusing symlink/reparse entry inside hardened directory {}",
                    child.display()
                ));
            }
            if meta.is_dir() {
                stack.push((child, depth + 1));
            } else if meta.is_file() {
                if let Err(err) = verify_non_reparse_no_hardlink(&child) {
                    if err.starts_with("refusing ") {
                        return Err(err);
                    }
                }
            }
        }
    }
    Ok(())
}

fn harden_webview_subtree_recursive(root: &Path, apply_acl: bool) -> Result<(), String> {
    const MAX_DEPTH: usize = 32;
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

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
                    "refusing symlink inside elevated WebView2 directory {}",
                    child.display()
                ));
            }
            let is_dir = verify_non_reparse_no_hardlink(&child)?;
            if apply_acl {
                apply_elevated_webview_acl(&child)?;
            }
            if is_dir {
                stack.push((child, depth + 1));
            }
        }
    }
    Ok(())
}

/// Ensures a dedicated per-user WebView2 data directory
/// (`C:\ProgramData\NetworkHelper-WebView\<user_sid>`) exists when Desktop is explicitly launched
/// elevated on Windows:
/// - Hardens parent `C:\ProgramData\NetworkHelper-WebView` parent-before-child with `SY`/`BA` full
///   control and non-inheriting AppContainer traverse (`FX`) only (zero write/delete for non-admins).
/// - Hardens the per-user profile dir with `FA` strictly for `SYSTEM`/`Administrators` and
///   Modify/RWXD WITHOUT `WRITE_DAC`/`WRITE_OWNER` (`0x001301ff`) strictly for WebView2's sandboxed
///   AppContainer SIDs (`AC` / `S-1-15-2-2`), omitting Medium-IL `{user_sid}` completely.
/// - ALWAYS validates the profile subtree against symlinks, NTFS reparse points / junctions, and
///   hardlinks — even on the fast path when root ACL verification already passes on relaunch!
pub fn ensure_elevated_webview_dir(path: &Path) -> Result<(), String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;

    let elevated = is_process_elevated();

    // Fast path when directory already exists and passes strict WebView2 ACL verification:
    // skip mutating ACLs on actively locked browser files, but ALWAYS run a fast non-mutating
    // subtree walk rejecting any symlinks, junctions, reparse points, or hardlinks.
    if elevated {
        if let Ok(is_dir) = verify_non_reparse_no_hardlink(path) {
            if is_dir && verify_elevated_webview_acl(path).is_ok() {
                validate_subtree_no_reparse_readonly(path)?;
                return Ok(());
            }
        }
    }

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
        let mut created_now = false;
        match std::fs::symlink_metadata(&current) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || is_reparse_point_if_exists(&current)? {
                    return Err(format!(
                        "refusing symlink/reparse directory component {}",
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
            Err(e) => return Err(format!("stat dir {}: {}", current.display(), e)),
        }
        let is_leaf = current == path;
        if elevated {
            if is_leaf {
                apply_elevated_webview_acl(&current)?;
            } else if inside_owned_tree || created_now {
                apply_webview_parent_acl(&current)?;
            }
        }
    }

    let is_dir = verify_non_reparse_no_hardlink(path)?;
    if !is_dir {
        return Err(format!("expected directory at {}", path.display()));
    }

    // First creation or failed ACL verification (e.g. squatted directory): validate and harden
    // pre-existing children, rejecting any symlinks, reparse points, or hardlinks.
    harden_webview_subtree_recursive(path, elevated)?;

    if elevated {
        verify_elevated_webview_acl(path)?;
    }
    Ok(())
}

fn build_elevated_webview_sddl(is_dir: bool) -> String {
    let flags = if is_dir { "OICI" } else { "" };
    format!(
        "D:P(A;{flags};FA;;;SY)(A;{flags};FA;;;BA)(A;{flags};{mask};;;AC)(A;{flags};{mask};;;S-1-15-2-2)",
        flags = flags,
        mask = WEBVIEW_MODIFY_NO_ACL_HEX
    )
}

fn apply_custom_protected_sddl(
    path: &Path,
    dir_sddl: &str,
    file_sddl: &str,
    label: &str,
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
        match open_verified_handle(
            path,
            READ_CONTROL | WRITE_OWNER | WRITE_DAC | FILE_READ_ATTRIBUTES,
            SHARE_ALL,
            true,
        ) {
            Ok((handle, info)) => {
                let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                let sddl = if is_dir { dir_sddl } else { file_sddl };
                let (sd, dacl) = parse_sddl_dacl(&path.display().to_string(), sddl)?;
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
            }
            Err(open_err) => {
                if open_err.starts_with("refusing ") {
                    return Err(open_err);
                }
            }
        }

        // Two-step fallback for squatted directories where an unprivileged user stripped
        // WRITE_DAC/READ_CONTROL from Administrators: reclaim ownership first, then verify
        // NTFS volume + file ID on reopen before applying the protected DACL.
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
                "SetSecurityInfo({} OWNER, {}) failed with Win32 error {}",
                label,
                path.display(),
                rc_owner
            ));
        }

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
                "object identity changed during {} ACL hardening of {} (TOCTOU detected)",
                label,
                path.display()
            ));
        }
        let is_dir = (info2.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        let sddl = if is_dir { dir_sddl } else { file_sddl };
        let (sd, dacl) = parse_sddl_dacl(&path.display().to_string(), sddl)?;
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
                "SetSecurityInfo({} DACL, {}) failed with Win32 error {}",
                label,
                path.display(),
                rc_dacl
            ));
        }
        Ok(())
    })();
    unsafe { LocalFree(owner_psid as HLOCAL) };
    res
}

fn apply_webview_parent_acl(path: &Path) -> Result<(), String> {
    apply_custom_protected_sddl(
        path,
        WEBVIEW_PARENT_DIR_SDDL,
        ADMIN_PRIVATE_FILE_SDDL,
        "WebView2 parent",
    )
}

fn apply_elevated_webview_acl(path: &Path) -> Result<(), String> {
    let dir_sddl = build_elevated_webview_sddl(true);
    let file_sddl = build_elevated_webview_sddl(false);
    apply_custom_protected_sddl(path, &dir_sddl, &file_sddl, "WebView2")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "nh-proto-win-hardening-{}-{}-{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn verify_sddl(sddl: &str, strict: bool) -> Result<(), String> {
        use windows_sys::Win32::Security::GetSecurityDescriptorOwner;
        let wide = to_wide_null(OsStr::new(sddl));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err("parse sddl failed".into());
        }
        let res = unsafe {
            let mut owner_sid = null_mut();
            let mut defaulted = 0i32;
            if GetSecurityDescriptorOwner(sd, &mut owner_sid, &mut defaulted) == 0 {
                return Err("owner failed".into());
            }
            let mut present = 0i32;
            let mut dacl: *mut ACL = null_mut();
            if GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) == 0 {
                return Err("dacl failed".into());
            }
            verify_security_descriptor_acl(
                sd,
                owner_sid,
                if present != 0 { dacl } else { null_mut() },
                Path::new(r"C:\ProgramData\NetworkHelper\core"),
                strict,
            )
        };
        unsafe { LocalFree(sd as HLOCAL) };
        res
    }

    #[test]
    fn validate_local_disk_path_blocks_unc_device_and_traversal() {
        assert!(validate_local_disk_path(Path::new(r"C:\ProgramData\NetworkHelper\core")).is_ok());
        assert!(validate_local_disk_path(Path::new(r"\\?\C:\ProgramData\NetworkHelper")).is_ok());
        assert!(validate_local_disk_path(Path::new(r"\\attacker\share\NetworkHelper")).is_err());
        assert!(validate_local_disk_path(Path::new(r"\\?\UNC\attacker\share\logs")).is_err());
        assert!(validate_local_disk_path(Path::new(r"\\.\C:\ProgramData")).is_err());
        assert!(validate_local_disk_path(Path::new(r"C:\ProgramData\..\Windows")).is_err());
        assert!(validate_local_disk_path(Path::new(r"relative\dir")).is_err());
    }

    #[test]
    fn sddl_verification_enforces_owner_protected_dacl_and_no_unprivileged_write() {
        assert!(verify_sddl("O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true).is_ok());
        assert!(verify_sddl("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true).is_ok());
        // Missing protected flag (`P`) must fail strict check
        assert!(verify_sddl("O:BAD:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true).is_err());
        // Non-privileged owner (Users `BU`) must fail
        assert!(verify_sddl("O:BUD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", true).is_err());
        // Write access granted to Users (`BU`) or Everyone (`WD`) must fail
        assert!(verify_sddl(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FW;;;BU)",
            true
        )
        .is_err());
        assert!(verify_sddl(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;GA;;;WD)",
            true
        )
        .is_err());
    }

    #[test]
    fn ensure_admin_private_dir_rejects_hardlinks_in_owned_tree() {
        let root = temp_dir("hardlink");
        let nh_core = root.join("NetworkHelper").join("core");
        std::fs::create_dir_all(&nh_core).unwrap();
        let outside = root.join("outside.yaml");
        std::fs::write(&outside, "poison").unwrap();
        let linked = nh_core.join("config.yaml");
        if std::fs::hard_link(&outside, &linked).is_ok() {
            let err = ensure_admin_private_dir(&nh_core, true).unwrap_err();
            assert!(err.contains("hardlinked"), "unexpected error: {}", err);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn set_security_info_protected_dacl_succeeds_with_read_control_on_dir_and_file() {
        let sid = current_user_sid_string().expect("current user SID");
        let root = temp_dir("read-control-dacl");
        let child_dir = root.join("sub");
        std::fs::create_dir_all(&child_dir).unwrap();
        let child_file = child_dir.join("sample.log");
        std::fs::write(&child_file, "ok").unwrap();

        let dir_sddl = format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{})", sid);
        let file_sddl = format!("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{})", sid);

        for (target, sddl) in [(&root, &dir_sddl), (&child_file, &file_sddl)] {
            let (handle, _info) = open_verified_handle(
                target,
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
                SHARE_ALL,
                true,
            )
            .expect("open handle with READ_CONTROL | WRITE_DAC");
            let (sd, dacl) = parse_sddl_dacl(&target.display().to_string(), sddl).unwrap();
            let rc = unsafe {
                SetSecurityInfo(
                    handle.0,
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    dacl,
                    null_mut(),
                )
            };
            unsafe { LocalFree(sd as HLOCAL) };
            assert_eq!(
                rc,
                ERROR_SUCCESS,
                "SetSecurityInfo(DACL|PROTECTED) must succeed on {} when handle has READ_CONTROL",
                target.display()
            );

            let mut out_sd: PSECURITY_DESCRIPTOR = null_mut();
            let qrc = unsafe {
                GetSecurityInfo(
                    handle.0,
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    &mut out_sd,
                )
            };
            assert_eq!(qrc, ERROR_SUCCESS);
            let mut ctrl = 0u16;
            let mut rev = 0u32;
            assert_ne!(
                unsafe { GetSecurityDescriptorControl(out_sd, &mut ctrl, &mut rev) },
                0
            );
            unsafe { LocalFree(out_sd as HLOCAL) };
            assert_ne!(
                ctrl & SE_DACL_PROTECTED,
                0,
                "SE_DACL_PROTECTED must be set on {}",
                target.display()
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    fn verify_webview_sddl(sddl: &str) -> Result<(), String> {
        use windows_sys::Win32::Security::GetSecurityDescriptorOwner;
        let wide = to_wide_null(OsStr::new(sddl));
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let ok = unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                wide.as_ptr(),
                SDDL_REVISION_1,
                &mut sd,
                null_mut(),
            )
        };
        if ok == 0 || sd.is_null() {
            return Err("parse sddl failed".into());
        }
        let res = unsafe {
            let mut owner_sid = null_mut();
            let mut defaulted = 0i32;
            if GetSecurityDescriptorOwner(sd, &mut owner_sid, &mut defaulted) == 0 {
                return Err("owner failed".into());
            }
            let mut present = 0i32;
            let mut dacl: *mut ACL = null_mut();
            if GetSecurityDescriptorDacl(sd, &mut present, &mut dacl, &mut defaulted) == 0 {
                return Err("dacl failed".into());
            }
            verify_elevated_webview_security_descriptor(
                sd,
                owner_sid,
                if present != 0 { dacl } else { null_mut() },
                Path::new(r"C:\ProgramData\NetworkHelper-WebView\S-1-5-21-1-2-3-1001"),
            )
        };
        unsafe { LocalFree(sd as HLOCAL) };
        res
    }

    #[test]
    fn elevated_webview_sddl_omits_user_sid_and_denies_write_dac_write_owner_to_non_privileged_sids(
    ) {
        let user_sid = "S-1-5-21-3623811015-3361044348-30300820-1001";
        let dir_sddl = build_elevated_webview_sddl(true);
        assert!(dir_sddl.starts_with("D:P"));
        assert!(dir_sddl.contains("(A;OICI;FA;;;SY)"));
        assert!(dir_sddl.contains("(A;OICI;FA;;;BA)"));
        assert!(dir_sddl.contains("(A;OICI;0x001301ff;;;AC)"));
        assert!(dir_sddl.contains("(A;OICI;0x001301ff;;;S-1-15-2-2)"));
        assert!(!dir_sddl.contains("FA;;;AC"));
        assert!(!dir_sddl.contains("FA;;;S-1-15-2-2"));
        assert!(!dir_sddl.contains("S-1-5-21-"));

        let file_sddl = build_elevated_webview_sddl(false);
        assert!(file_sddl.contains("(A;;FA;;;SY)"));
        assert!(file_sddl.contains("(A;;FA;;;BA)"));
        assert!(file_sddl.contains("(A;;0x001301ff;;;AC)"));
        assert!(file_sddl.contains("(A;;0x001301ff;;;S-1-15-2-2)"));
        assert!(!file_sddl.contains("S-1-5-21-"));

        // Verify leaf and parent SDDLs parse cleanly via Win32 and pass ACL verifiers.
        let (sd, dacl) = parse_sddl_dacl("<test>", &dir_sddl).expect("valid WebView2 dir SDDL");
        assert!(!dacl.is_null());
        unsafe { LocalFree(sd as HLOCAL) };
        let (fsd, fdacl) = parse_sddl_dacl("<test>", &file_sddl).expect("valid WebView2 file SDDL");
        assert!(!fdacl.is_null());
        unsafe { LocalFree(fsd as HLOCAL) };
        let (psd, pdacl) =
            parse_sddl_dacl("<test>", WEBVIEW_PARENT_DIR_SDDL).expect("valid WebView2 parent SDDL");
        assert!(!pdacl.is_null());
        unsafe { LocalFree(psd as HLOCAL) };

        assert!(verify_webview_sddl(&format!("O:BA{}", dir_sddl)).is_ok());
        assert!(verify_webview_sddl(&format!("O:SY{}", file_sddl)).is_ok());
        // Parent SDDL must pass strict write-protection verification (zero non-priv write/delete bits).
        assert!(verify_sddl(&format!("O:BA{}", WEBVIEW_PARENT_DIR_SDDL), true).is_ok());

        // Reject Medium-IL user SID even with Modify-only rights!
        assert!(verify_webview_sddl(&format!(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001301ff;;;AC)(A;OICI;0x001301ff;;;{})",
            user_sid
        ))
        .is_err());
        // Reject FA (includes WRITE_DAC | WRITE_OWNER) on AC or S-1-15-2-2.
        assert!(
            verify_webview_sddl("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;AC)").is_err()
        );
        // Reject explicit WRITE_DAC (0x40000) or WRITE_OWNER (0x80000) bits on AC.
        assert!(verify_webview_sddl(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001701ff;;;AC)"
        )
        .is_err());
        // Reject missing SE_DACL_PROTECTED, non-privileged owner, or unauthorized SIDs (WD/BU/other user).
        assert!(verify_webview_sddl(
            "O:BAD:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001301ff;;;AC)"
        )
        .is_err());
        assert!(verify_webview_sddl(
            "O:BUD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001301ff;;;AC)"
        )
        .is_err());
        assert!(verify_webview_sddl(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001301ff;;;WD)"
        )
        .is_err());
    }

    #[test]
    fn ensure_elevated_webview_dir_rejects_preexisting_hardlinked_children() {
        let root = temp_dir("webview-hardlink");
        let webview_dir = root
            .join("NetworkHelper-WebView")
            .join("S-1-5-21-1-2-3-1001");
        std::fs::create_dir_all(&webview_dir).unwrap();
        let outside = root.join("outside.dat");
        std::fs::write(&outside, "squat").unwrap();
        let linked = webview_dir.join("Local State");
        if std::fs::hard_link(&outside, &linked).is_ok() {
            let err = ensure_elevated_webview_dir(&webview_dir).unwrap_err();
            assert!(err.contains("hardlinked"), "unexpected err: {}", err);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_subtree_no_reparse_readonly_rejects_junctions_and_allows_locked_regular_files() {
        use std::os::windows::fs::OpenOptionsExt;
        let root = temp_dir("webview-readonly-walk");
        let profile = root
            .join("NetworkHelper-WebView")
            .join("S-1-5-21-1-2-3-1001");
        let cache = profile.join("EBWebView").join("Default");
        std::fs::create_dir_all(&cache).unwrap();

        // Exclusively locked browser file (share_mode = 0) must NOT cause false failures.
        let lockfile = cache.join("Lockfile");
        let _locked = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .share_mode(0)
            .open(&lockfile)
            .expect("open exclusive lockfile");
        assert!(
            validate_subtree_no_reparse_readonly(&profile).is_ok(),
            "readonly subtree validation must tolerate actively locked browser files"
        );

        // Planting an NTFS junction inside the subtree MUST be rejected!
        let outside = root.join("outside-target");
        std::fs::create_dir_all(&outside).unwrap();
        let junction = cache.join("Extensions");
        let created = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction.to_string_lossy(),
                &outside.to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if created {
            let err = validate_subtree_no_reparse_readonly(&profile).unwrap_err();
            assert!(
                err.contains("reparse") || err.contains("symlink"),
                "expected reparse rejection, got: {}",
                err
            );
            let _ = std::fs::remove_dir(&junction);
        }

        drop(_locked);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn ensure_admin_private_dir_rejects_intermediate_junction_before_creating_child() {
        let root = temp_dir("parent-junction");
        let outside = root.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let nh_junction = root.join("NetworkHelper");
        let created = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &nh_junction.to_string_lossy(),
                &outside.to_string_lossy(),
            ])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        if created {
            let child = nh_junction.join("updates");
            let err = ensure_admin_private_dir(&child, true).unwrap_err();
            assert!(
                err.contains("reparse") || err.contains("junction"),
                "expected reparse rejection, got: {}",
                err
            );
            assert!(
                !outside.join("updates").exists(),
                "must NEVER create child inside junction target"
            );
            let _ = std::fs::remove_dir(&nh_junction);
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}
