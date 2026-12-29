use crate::{is_networkhelper_owned_component, is_networkhelper_owned_path};
use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf, Prefix};
use std::ptr::{null, null_mut};
use windows_sys::Win32::Foundation::{
    CloseHandle, GetLastError, LocalFree, ERROR_ACCESS_DENIED, ERROR_ALREADY_EXISTS,
    ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, ERROR_SHARING_VIOLATION, ERROR_SUCCESS, HANDLE,
    HLOCAL, INVALID_HANDLE_VALUE, LUID,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo,
    SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    AclSizeInformation, AdjustTokenPrivileges, GetAce, GetAclInformation,
    GetSecurityDescriptorControl, GetSecurityDescriptorDacl, GetSecurityDescriptorSacl,
    GetTokenInformation, LookupPrivilegeValueW, SetKernelObjectSecurity, TokenElevation, TokenUser,
    ACCESS_ALLOWED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION,
    LABEL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES, OWNER_SECURITY_INFORMATION,
    PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, SE_DACL_PROTECTED, SE_PRIVILEGE_ENABLED,
    SYSTEM_MANDATORY_LABEL_ACE, TOKEN_ADJUST_PRIVILEGES, TOKEN_ELEVATION, TOKEN_PRIVILEGES,
    TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateDirectoryW, CreateFileW, GetFileAttributesW, GetFileInformationByHandle, MoveFileExW,
    BY_HANDLE_FILE_INFORMATION, DELETE, FILE_ADD_FILE, FILE_APPEND_DATA, FILE_ATTRIBUTE_DIRECTORY,
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_DELETE_CHILD, FILE_FLAG_BACKUP_SEMANTICS,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_LIST_DIRECTORY, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES, FILE_WRITE_DATA, FILE_WRITE_EA,
    INVALID_FILE_ATTRIBUTES, OPEN_EXISTING, READ_CONTROL, WRITE_DAC, WRITE_OWNER,
};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

const ACCESS_ALLOWED_ACE_TYPE: u32 = 0;
const ACCESS_ALLOWED_COMPOUND_ACE_TYPE: u32 = 4;
const ACCESS_ALLOWED_OBJECT_ACE_TYPE: u32 = 5;
const ACCESS_ALLOWED_CALLBACK_ACE_TYPE: u32 = 9;
const ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE: u32 = 11;
const SYSTEM_MANDATORY_LABEL_ACE_TYPE: u32 = 0x11;
const SYSTEM_MANDATORY_LABEL_NO_WRITE_UP: u32 = 0x1;
const SECURITY_MANDATORY_MEDIUM_RID: u32 = 0x2000;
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
/// Non-inheritable top-level quarantine SDDL (no `OICI`) so locking a squatted directory never
/// triggers inheritance propagation into unvalidated children before renaming it aside.
const ADMIN_PRIVATE_QUARANTINE_DIR_SDDL: &str = "D:P(A;;FA;;;SY)(A;;FA;;;BA)";
const ADMIN_PRIVATE_FILE_SDDL: &str = "D:P(A;;FA;;;SY)(A;;FA;;;BA)";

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
    if crate::has_unsafe_windows_path_segments(&raw) {
        return Err(format!(
            "refusing unsafe Windows path segment (traversal, trailing dot/space, or ADS): {}",
            path.display()
        ));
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
        if (len as usize) < std::mem::size_of::<TOKEN_USER>() {
            CloseHandle(token);
            return None;
        }
        // Use a pointer-aligned usize buffer (avoiding unaligned reference UB on TOKEN_USER).
        let word_count = (len as usize).div_ceil(std::mem::size_of::<usize>());
        let mut buf = vec![0usize; word_count];
        let mut ret_len = 0u32;
        let ok = GetTokenInformation(
            token,
            TokenUser,
            buf.as_mut_ptr() as *mut _,
            len,
            &mut ret_len,
        );
        CloseHandle(token);
        if ok == 0 || (ret_len as usize) < std::mem::size_of::<TOKEN_USER>() {
            return None;
        }
        let user = std::ptr::read_unaligned(buf.as_ptr() as *const TOKEN_USER);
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

/// Parses an SDDL string into `(PSECURITY_DESCRIPTOR, dacl, optional_sacl)`.
/// The caller MUST free `PSECURITY_DESCRIPTOR` with `LocalFree`.
fn parse_sddl_security_descriptor(
    path_label: &str,
    sddl: &str,
) -> Result<(PSECURITY_DESCRIPTOR, *mut ACL, *mut ACL), String> {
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
    let mut sacl_present = 0i32;
    let mut sacl: *mut ACL = null_mut();
    let mut sacl_defaulted = 0i32;
    let got_sacl =
        unsafe { GetSecurityDescriptorSacl(sd, &mut sacl_present, &mut sacl, &mut sacl_defaulted) };
    let sacl_ptr = if got_sacl != 0 && sacl_present != 0 && !sacl.is_null() {
        sacl
    } else {
        null_mut()
    };
    Ok((sd, dacl, sacl_ptr))
}

/// Atomically creates a missing directory via Win32 `CreateDirectoryW` with a `SECURITY_ATTRIBUTES`
/// carrying the target protected SDDL (zero pre-ACL creation window).
/// Returns `Ok(true)` if newly created, or `Ok(false)` if the path already existed (`ERROR_ALREADY_EXISTS`).
pub fn create_dir_with_sddl(path: &Path, sddl: &str) -> Result<bool, String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;

    let wide_sddl = to_wide_null(OsStr::new(sddl));
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let ok_sd = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide_sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        )
    };
    if ok_sd == 0 || sd.is_null() {
        return Err(format!(
            "parse SDDL for CreateDirectoryW({}): {}",
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd,
        bInheritHandle: 0,
    };
    let wide_path = to_wide_null(path.as_os_str());
    let created = unsafe { CreateDirectoryW(wide_path.as_ptr(), &sa) };
    let last_err = if created == 0 {
        unsafe { GetLastError() }
    } else {
        0
    };
    unsafe { LocalFree(sd as HLOCAL) };
    if created != 0 {
        return Ok(true);
    }
    if last_err == ERROR_ALREADY_EXISTS {
        return Ok(false);
    }
    Err(format!(
        "CreateDirectoryW({}) failed: {}",
        path.display(),
        std::io::Error::from_raw_os_error(last_err as i32)
    ))
}

fn get_path_owner_sid(path: &Path) -> Result<String, String> {
    let (handle, _info) =
        open_verified_handle(path, READ_CONTROL | FILE_READ_ATTRIBUTES, SHARE_ALL, true)?;
    let mut owner_sid = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let rc = unsafe {
        GetSecurityInfo(
            handle.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner_sid,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut sd,
        )
    };
    if rc != ERROR_SUCCESS || sd.is_null() {
        return Err(format!(
            "GetSecurityInfo(OWNER, {}) failed with Win32 error {}",
            path.display(),
            rc
        ));
    }
    let out = unsafe { sid_to_string(owner_sid) };
    unsafe { LocalFree(sd as HLOCAL) };
    out.ok_or_else(|| format!("unable to decode owner SID on {}", path.display()))
}

/// Opens an existing non-reparse directory with `dwShareMode = 0` (strictly exclusive), proving
/// no other process in the OS holds a conflicting read/write/delete handle to the directory.
fn open_exclusive_dir_handle(
    path: &Path,
    desired_access: u32,
) -> Result<(OwnedHandle, BY_HANDLE_FILE_INFORMATION), (u32, String)> {
    let wide = to_wide_null(path.as_os_str());
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            desired_access,
            0, // dwShareMode = 0: strictly exclusive!
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            null_mut(),
        )
    };
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        let code = unsafe { GetLastError() };
        return Err((
            code,
            format!(
                "exclusive open of {} failed with Win32 error {}",
                path.display(),
                code
            ),
        ));
    }
    let guard = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(guard.as_raw_handle(), &mut info) } == 0 {
        let code = unsafe { GetLastError() };
        return Err((
            code,
            format!(
                "GetFileInformationByHandle({}) failed with Win32 error {}",
                path.display(),
                code
            ),
        ));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err((0, format!("refusing reparse point {}", path.display())));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0 {
        return Err((0, format!("expected directory at {}", path.display())));
    }
    Ok((guard, info))
}

/// Renames an untrusted squatted directory aside to a randomized sibling `.quarantine.<pid>.<nanos>`
/// path without `MOVEFILE_REPLACE_EXISTING`. Fails closed if any external process holds an open
/// handle to the directory or any nested child.
fn rename_dir_to_quarantine(path: &Path) -> Result<PathBuf, String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("cannot quarantine root path {}", path.display()))?;
    let base = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("cannot determine directory name for {}", path.display()))?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let pid = std::process::id();

    let src_w = to_wide_null(path.as_os_str());
    for attempt in 0..8u32 {
        let tag = (nanos as u64)
            .wrapping_mul(0x9e37_79b9_7f4a_7c15)
            .wrapping_add(attempt as u64);
        let dst = parent.join(format!("{}.quarantine.{}.{:016x}", base, pid, tag));
        if dst.exists() {
            continue;
        }
        let dst_w = to_wide_null(dst.as_os_str());
        // Flags = 0 (strictly omit MOVEFILE_REPLACE_EXISTING) so we never clobber an existing path.
        let ok = unsafe { MoveFileExW(src_w.as_ptr(), dst_w.as_ptr(), 0) };
        if ok != 0 {
            return Ok(dst);
        }
        let err = unsafe { GetLastError() };
        if err == ERROR_ALREADY_EXISTS {
            continue;
        }
        return Err(format!(
            "refusing squatted directory {}: quarantine rename failed with Win32 error {} (open handle or active tamper)",
            path.display(),
            err
        ));
    }
    Err(format!(
        "failed to allocate unique quarantine target for squatted directory {}",
        path.display()
    ))
}

fn privileged_owner_sddl_alias() -> &'static str {
    if current_user_sid_string().as_deref() == Some("S-1-5-18") {
        "SY"
    } else {
        "BA"
    }
}

fn set_owner_on_handle(
    handle: BorrowedHandle<'_>,
    owner_alias: &str,
    label: &str,
) -> Result<(), String> {
    let owner_sddl = format!("O:{}", owner_alias);
    let wide = to_wide_null(OsStr::new(&owner_sddl));
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let ok_sd = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        )
    };
    if ok_sd == 0 || sd.is_null() {
        return Err(format!(
            "parse owner SDDL {} for {}: {}",
            owner_alias,
            label,
            std::io::Error::last_os_error()
        ));
    }
    let ok =
        unsafe { SetKernelObjectSecurity(handle.as_raw_handle(), OWNER_SECURITY_INFORMATION, sd) };
    let err = if ok == 0 {
        unsafe { GetLastError() }
    } else {
        0
    };
    unsafe { LocalFree(sd as HLOCAL) };
    if ok == 0 {
        return Err(format!(
            "SetKernelObjectSecurity({} OWNER) failed with Win32 error {}",
            label, err
        ));
    }
    Ok(())
}

/// Applies a protected SDDL (DACL, optional Mandatory Integrity Label SACL, and optional
/// privileged `SY`/`BA` owner) strictly onto a single already-open verified kernel handle via
/// `SetKernelObjectSecurity` (`NtSetSecurityObject`).
///
/// Unlike `SetSecurityInfo`, `SetKernelObjectSecurity` performs ZERO `ntmarta` child enumeration
/// or `OICI` inheritance propagation — avoiding unvalidated child traversal and local Win32
/// `ERROR_ACCESS_DENIED` (5) DoS when a squatted child denies `WRITE_DAC`. Callers handle safe
/// non-reparse/non-hardlink recursion explicitly.
pub fn apply_sddl_on_handle(
    handle: BorrowedHandle<'_>,
    sddl: &str,
    set_owner: bool,
    label: &str,
) -> Result<(), String> {
    let full_sddl = if set_owner && !sddl.starts_with("O:") {
        format!("O:{}{}", privileged_owner_sddl_alias(), sddl)
    } else {
        sddl.to_string()
    };
    let (sd, _dacl, sacl) = parse_sddl_security_descriptor(label, &full_sddl)?;
    let mut info_flags = DACL_SECURITY_INFORMATION;
    if set_owner {
        info_flags |= OWNER_SECURITY_INFORMATION;
    }
    if !sacl.is_null() {
        info_flags |= LABEL_SECURITY_INFORMATION;
    }
    let ok = unsafe { SetKernelObjectSecurity(handle.as_raw_handle(), info_flags, sd) };
    let err = if ok == 0 {
        unsafe { GetLastError() }
    } else {
        0
    };
    unsafe { LocalFree(sd as HLOCAL) };
    if ok == 0 {
        return Err(format!(
            "SetKernelObjectSecurity({}) failed with Win32 error {}",
            label, err
        ));
    }
    Ok(())
}

/// Quarantines a pre-created directory owned by a non-privileged SID:
/// 1. Acquires a strictly exclusive `dwShareMode = 0` handle (requesting `DELETE | FILE_LIST_DIRECTORY | FILE_ADD_FILE`
///    so NT kernel `IoCheckShareAccess` ALWAYS detects any attacker-held open handle -> fail closed on
///    `ERROR_SHARING_VIOLATION`!).
/// 2. Locks strictly the top-level squatted directory handle using a non-inheritable protected SDDL
///    (`D:P(A;;FA;;;SY)(A;;FA;;;BA)`, no `OICI`) via `SetKernelObjectSecurity` so `ntmarta` performs
///    zero child enumeration or propagation before renaming.
/// 3. Renames the squatted directory aside to a randomized `.quarantine.*` sibling so the caller can
///    atomically create a brand-new NTFS directory object with `CreateDirectoryW` + protected SDDL.
fn quarantine_squatted_dir(path: &Path) -> Result<PathBuf, String> {
    quarantine_squatted_dir_with_sddl(path, ADMIN_PRIVATE_QUARANTINE_DIR_SDDL, true)
}

fn quarantine_squatted_dir_with_sddl(
    path: &Path,
    dir_sddl: &str,
    set_owner: bool,
) -> Result<PathBuf, String> {
    verify_no_reparse_ancestors(path)?;
    if set_owner {
        try_enable_privilege("SeTakeOwnershipPrivilege");
        try_enable_privilege("SeRestorePrivilege");
        try_enable_privilege("SeBackupPrivilege");
    }

    let mut excl_access = DELETE
        | FILE_LIST_DIRECTORY
        | FILE_ADD_FILE
        | READ_CONTROL
        | WRITE_DAC
        | FILE_READ_ATTRIBUTES;
    if set_owner {
        excl_access |= WRITE_OWNER;
    }

    let excl_handle = match open_exclusive_dir_handle(path, excl_access) {
        Ok((handle, _info)) => {
            apply_sddl_on_handle(handle.as_handle(), dir_sddl, set_owner, "quarantine")?;
            handle
        }
        Err((code, msg)) if code == ERROR_SHARING_VIOLATION => {
            return Err(format!(
                "refusing squatted directory {} held open by another process ({})",
                path.display(),
                msg
            ));
        }
        Err((code, msg)) if code == ERROR_ACCESS_DENIED && set_owner => {
            // Squatter stripped Administrators rights from the DACL: reclaim ownership and lock the
            // top-level directory strictly with non-inheritable SY/BA-only SDDL via
            // SetKernelObjectSecurity first, then run the exclusive `dwShareMode = 0` check.
            apply_custom_protected_sddl(path, dir_sddl, ADMIN_PRIVATE_FILE_SDDL, "quarantine")?;
            match open_exclusive_dir_handle(
                path,
                DELETE | FILE_LIST_DIRECTORY | FILE_ADD_FILE | READ_CONTROL | FILE_READ_ATTRIBUTES,
            ) {
                Ok((handle, _info)) => handle,
                Err((excl_code, excl_msg)) if excl_code == ERROR_SHARING_VIOLATION => {
                    return Err(format!(
                        "refusing squatted directory {} held open by another process ({})",
                        path.display(),
                        excl_msg
                    ));
                }
                Err((_excl_code, excl_msg)) => {
                    return Err(format!(
                        "refusing squatted directory {} (exclusive verification failed: {}; initial: {})",
                        path.display(),
                        excl_msg,
                        msg
                    ));
                }
            }
        }
        Err((_code, msg)) => return Err(msg),
    };

    // Release our exclusive handle immediately after locking the directory, then
    // rename the squatted directory aside so no pre-planted children or Low-IL SACLs remain.
    drop(excl_handle);
    rename_dir_to_quarantine(path)
}

/// Ensures a `NetworkHelper*` owned directory component exists securely when running elevated:
/// - If missing: creates it atomically via `CreateDirectoryW` with `dir_sddl` (zero pre-ACL window).
/// - If existing and already owned by a privileged SID (`SY`/`BA`/`TrustedInstaller`): preserves
///   existing legitimate user data and upgrades the ACL/label in-place to `dir_sddl`.
/// - If existing and owned by a NON-privileged SID (or unreadable DACL, i.e., squatted): proves
///   exclusivity via `dwShareMode = 0` (failing closed if an attacker holds an open handle!),
///   quarantines/renames the squatted directory aside, and atomically creates a fresh directory
///   with `CreateDirectoryW` + `dir_sddl`.
pub fn ensure_owned_dir_component_elevated(
    path: &Path,
    dir_sddl: &str,
    file_sddl: &str,
    label: &str,
) -> Result<(), String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;

    if create_dir_with_sddl(path, dir_sddl)? {
        return Ok(());
    }

    let meta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("stat dir {}: {}", path.display(), e))?;
    if meta.file_type().is_symlink() || is_reparse_point_if_exists(path)? {
        return Err(format!(
            "refusing symlink/reparse directory component {}",
            path.display()
        ));
    }
    if !meta.is_dir() {
        return Err(format!("expected directory at {}", path.display()));
    }

    let owner_is_privileged = get_path_owner_sid(path)
        .map(|sid| is_privileged_sid(&sid))
        .unwrap_or(false);
    if owner_is_privileged {
        // Legitimate SYSTEM/Administrator-owned install directory: preserve contents and enforce
        // the target protected DACL (+ Mandatory Integrity Label SACL if specified).
        apply_custom_protected_sddl(path, dir_sddl, file_sddl, label)?;
        return Ok(());
    }

    // Existing owned directory is owned by a non-privileged SID (squatted): verify zero open
    // handles, quarantine aside, and atomically create a fresh directory with protected SDDL.
    let _quarantined = quarantine_squatted_dir(path)?;
    if !create_dir_with_sddl(path, dir_sddl)? {
        return Err(format!(
            "concurrent directory squatting detected while recreating {}",
            path.display()
        ));
    }
    Ok(())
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
            null_mut(),
        )
    };
    if raw.is_null() || raw == INVALID_HANDLE_VALUE {
        return Err(format!(
            "CreateFileW({}) failed: {}",
            path.display(),
            std::io::Error::last_os_error()
        ));
    }
    let guard = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(guard.as_raw_handle(), &mut info) } == 0 {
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
/// verified file or directory handle via `SetKernelObjectSecurity` (zero path TOCTOU, zero child walk).
pub fn apply_admin_private_acl_on_handle(
    handle: BorrowedHandle<'_>,
    is_dir: bool,
) -> Result<(), String> {
    try_enable_privilege("SeTakeOwnershipPrivilege");
    try_enable_privilege("SeRestorePrivilege");
    try_enable_privilege("SeBackupPrivilege");

    let sddl = if is_dir {
        ADMIN_PRIVATE_DIR_SDDL
    } else {
        ADMIN_PRIVATE_FILE_SDDL
    };
    apply_sddl_on_handle(handle, sddl, true, "<handle>")
}

/// Applies privileged owner (`SY` or `BA`) + protected `SY`/`BA`-only DACL onto an existing
/// non-reparse, non-hardlinked path using handle-based `SetSecurityInfo`, falling back to
/// two-step ownership reclaim + NTFS file-ID verified DACL replacement if squatted.
pub fn apply_admin_private_acl(path: &Path) -> Result<(), String> {
    apply_custom_protected_sddl(
        path,
        ADMIN_PRIVATE_DIR_SDDL,
        ADMIN_PRIVATE_FILE_SDDL,
        "admin-private",
    )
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
            handle.as_raw_handle(),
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

    // Create/verify component-by-component and lock down every owned or newly created parent
    // segment IMMEDIATELY before creating or traversing any child (atomically with SECURITY_ATTRIBUTES
    // when missing, and quarantining unprivileged squatted directories after exclusive-handle checks).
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
        if elevated && (inside_owned_tree || is_leaf) {
            ensure_owned_dir_component_elevated(
                &current,
                ADMIN_PRIVATE_DIR_SDDL,
                ADMIN_PRIVATE_FILE_SDDL,
                "admin-private",
            )?;
            continue;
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
        if elevated && created_now {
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

const WEBVIEW_PARENT_DIR_SDDL: &str =
    "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;FX;;;AC)(A;;FX;;;S-1-15-2-2)S:(ML;OICI;NW;;;ME)";
const WEBVIEW_PROFILE_DIR_SDDL: &str = "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NW;;;ME)";
const WEBVIEW_PROFILE_FILE_SDDL: &str = "D:P(A;;FA;;;SY)(A;;FA;;;BA)S:(ML;;NW;;;ME)";

unsafe fn verify_mandatory_integrity_label_sacl(sacl: *mut ACL, path: &Path) -> Result<(), String> {
    if sacl.is_null() {
        return Err(format!(
            "{} is missing Mandatory Integrity Label SACL (Medium+ NO_WRITE_UP required)",
            path.display()
        ));
    }
    let mut size_info = ACL_SIZE_INFORMATION {
        AceCount: 0,
        AclBytesInUse: 0,
        AclBytesFree: 0,
    };
    if GetAclInformation(
        sacl,
        &mut size_info as *mut _ as *mut _,
        std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
        AclSizeInformation,
    ) == 0
    {
        return Err(format!(
            "GetAclInformation(SACL, {}) failed",
            path.display()
        ));
    }
    let mut found_effective_label = false;
    for i in 0..size_info.AceCount {
        let mut ace_ptr = null_mut();
        if GetAce(sacl, i, &mut ace_ptr) == 0 || ace_ptr.is_null() {
            return Err(format!(
                "GetAce(SACL, {}) on {} failed (fail-closed)",
                i,
                path.display()
            ));
        }
        let header = &*(ace_ptr as *const ACE_HEADER);
        if header.AceType as u32 != SYSTEM_MANDATORY_LABEL_ACE_TYPE {
            continue;
        }
        if (header.AceSize as usize) < std::mem::size_of::<SYSTEM_MANDATORY_LABEL_ACE>() {
            return Err(format!(
                "malformed short Mandatory Label ACE {} on {}",
                i,
                path.display()
            ));
        }
        let ace = &*(ace_ptr as *const SYSTEM_MANDATORY_LABEL_ACE);
        let sid_ptr = &ace.SidStart as *const u32 as *mut std::ffi::c_void;
        let sid_str = sid_to_string(sid_ptr).ok_or_else(|| {
            format!(
                "unable to decode Mandatory Label SID {} on {}",
                i,
                path.display()
            )
        })?;
        let rid = sid_str
            .strip_prefix("S-1-16-")
            .and_then(|s| s.parse::<u32>().ok())
            .ok_or_else(|| {
                format!(
                    "{} has unexpected Mandatory Label SID {}",
                    path.display(),
                    sid_str
                )
            })?;
        if rid < SECURITY_MANDATORY_MEDIUM_RID {
            return Err(format!(
                "{} has weak Mandatory Integrity Label {} (RID 0x{:x} < Medium 0x{:x})",
                path.display(),
                sid_str,
                rid,
                SECURITY_MANDATORY_MEDIUM_RID
            ));
        }
        if (ace.Mask & SYSTEM_MANDATORY_LABEL_NO_WRITE_UP) == 0 {
            return Err(format!(
                "{} Mandatory Integrity Label {} is missing NO_WRITE_UP (mask 0x{:x})",
                path.display(),
                sid_str,
                ace.Mask
            ));
        }
        if (header.AceFlags & INHERIT_ONLY_ACE) == 0 {
            found_effective_label = true;
        }
    }
    if !found_effective_label {
        return Err(format!(
            "{} has no effective Medium+ NO_WRITE_UP Mandatory Integrity Label",
            path.display()
        ));
    }
    Ok(())
}

unsafe fn verify_elevated_webview_security_descriptor(
    sd: PSECURITY_DESCRIPTOR,
    owner_sid: *mut std::ffi::c_void,
    dacl: *mut ACL,
    sacl: *mut ACL,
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
                if !is_privileged_sid(&sid_str) {
                    return Err(format!(
                        "{} grants WebView2 profile access to non-privileged SID {} (mask 0x{:x})",
                        path.display(),
                        sid_str,
                        ace.Mask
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
    verify_mandatory_integrity_label_sacl(sacl, path)?;
    Ok(())
}

/// Verifies that an elevated WebView2 profile directory is owned by `SY`/`BA`, has
/// `SE_DACL_PROTECTED`, grants DACL access strictly to privileged `SY`/`BA` SIDs (rejecting
/// wildcard AppContainer `AC`/`S-1-15-2-2` and user SIDs), carries an effective Medium+
/// `NO_WRITE_UP` Mandatory Integrity Label (`LABEL_SECURITY_INFORMATION`), and sits under strictly
/// write-protected `NetworkHelper*` owned ancestors and non-hijackable OS ancestors.
pub fn verify_elevated_webview_acl(path: &Path) -> Result<(), String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;
    let _ = verify_non_reparse_no_hardlink(path)?;

    let (handle, _info) =
        open_verified_handle(path, READ_CONTROL | FILE_READ_ATTRIBUTES, SHARE_ALL, true)?;
    let mut owner_sid = null_mut();
    let mut dacl: *mut ACL = null_mut();
    let mut sacl: *mut ACL = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let rc = unsafe {
        GetSecurityInfo(
            handle.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION | LABEL_SECURITY_INFORMATION,
            &mut owner_sid,
            null_mut(),
            &mut dacl,
            &mut sacl,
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
    let res =
        unsafe { verify_elevated_webview_security_descriptor(sd, owner_sid, dacl, sacl, path) };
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
///   control, non-inheriting AppContainer traverse (`FX`) only, and Medium-IL `NO_WRITE_UP` SACL.
/// - Hardens the per-user profile dir with `FA` strictly for `SYSTEM`/`Administrators` plus an
///   explicit Medium-IL `NO_WRITE_UP` Mandatory Integrity Label (`S:(ML;OICI;NW;;;ME)`), omitting
///   wildcard AppContainer (`AC` / `S-1-15-2-2`) and Medium-IL `{user_sid}` completely.
/// - Atomically creates missing owned segments via `CreateDirectoryW` + protected `SECURITY_ATTRIBUTES`
///   and quarantines non-privileged squatted directories after verifying exclusive `dwShareMode = 0`.
/// - ALWAYS validates the profile subtree against symlinks, NTFS reparse points / junctions, and
///   hardlinks — even on the fast path when root ACL verification already passes on relaunch!
pub fn ensure_elevated_webview_dir(path: &Path) -> Result<(), String> {
    validate_local_disk_path(path)?;
    verify_no_reparse_ancestors(path)?;

    let elevated = is_process_elevated();

    // Fast path when directory already exists and passes strict WebView2 ACL + label verification:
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
        let is_leaf = current == path;
        if elevated {
            if is_leaf {
                ensure_owned_dir_component_elevated(
                    &current,
                    WEBVIEW_PROFILE_DIR_SDDL,
                    WEBVIEW_PROFILE_FILE_SDDL,
                    "WebView2",
                )?;
                continue;
            } else if inside_owned_tree {
                ensure_owned_dir_component_elevated(
                    &current,
                    WEBVIEW_PARENT_DIR_SDDL,
                    ADMIN_PRIVATE_FILE_SDDL,
                    "WebView2 parent",
                )?;
                continue;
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
        if elevated && created_now {
            apply_webview_parent_acl(&current)?;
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
    if is_dir {
        WEBVIEW_PROFILE_DIR_SDDL.to_string()
    } else {
        WEBVIEW_PROFILE_FILE_SDDL.to_string()
    }
}

/// Applies privileged owner (`SY` or `BA`) + protected DACL (+ optional Mandatory Integrity Label
/// SACL) strictly onto the single verified handle for `path` via `SetKernelObjectSecurity` (no
/// `ntmarta` tree propagation), falling back to two-step ownership reclaim + NTFS file-ID verified
/// DACL replacement if a squatted object denies `WRITE_DAC`.
pub fn apply_custom_protected_sddl(
    path: &Path,
    dir_sddl: &str,
    file_sddl: &str,
    label: &str,
) -> Result<(), String> {
    verify_no_reparse_ancestors(path)?;
    try_enable_privilege("SeTakeOwnershipPrivilege");
    try_enable_privilege("SeRestorePrivilege");
    try_enable_privilege("SeBackupPrivilege");

    let owner_alias = privileged_owner_sddl_alias();
    let path_label = format!("{}, {}", label, path.display());

    match open_verified_handle(
        path,
        READ_CONTROL | WRITE_OWNER | WRITE_DAC | FILE_READ_ATTRIBUTES,
        SHARE_ALL,
        true,
    ) {
        Ok((handle, info)) => {
            let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
            let sddl = if is_dir { dir_sddl } else { file_sddl };
            if apply_sddl_on_handle(handle.as_handle(), sddl, true, &path_label).is_ok() {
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
    // NTFS volume + file ID on reopen before applying the protected DACL (+ label SACL).
    let (owner_handle, info1) =
        open_verified_handle(path, WRITE_OWNER | FILE_READ_ATTRIBUTES, SHARE_ALL, true)?;
    set_owner_on_handle(owner_handle.as_handle(), owner_alias, &path_label)?;
    drop(owner_handle);

    let (dacl_handle, info2) = open_verified_handle(
        path,
        READ_CONTROL | WRITE_DAC | WRITE_OWNER | FILE_READ_ATTRIBUTES,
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
    apply_sddl_on_handle(dacl_handle.as_handle(), sddl, false, &path_label)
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
        assert!(validate_local_disk_path(Path::new(r"C:\ProgramData\NetworkHelper.")).is_err());
        assert!(validate_local_disk_path(Path::new(r"C:\ProgramData\NetworkHelper ")).is_err());
        assert!(
            validate_local_disk_path(Path::new(r"C:\ProgramData\NetworkHelper \core")).is_err()
        );
        assert!(validate_local_disk_path(Path::new(r"C:\ProgramData\NetworkHelper:ads")).is_err());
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
            apply_sddl_on_handle(
                handle.as_handle(),
                sddl,
                false,
                &target.display().to_string(),
            )
            .expect("SetKernelObjectSecurity(DACL) must succeed on verified handle");

            let mut out_sd: PSECURITY_DESCRIPTOR = null_mut();
            let qrc = unsafe {
                GetSecurityInfo(
                    handle.as_raw_handle(),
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
                "SE_DACL_PROTECTED must be preserved on {}",
                target.display()
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn kernel_object_security_sets_protected_oici_and_quarantines_without_traversing_locked_child()
    {
        use windows_sys::Win32::Security::Authorization::ConvertSecurityDescriptorToStringSecurityDescriptorW;

        let sid = current_user_sid_string().expect("current user SID");
        let root = temp_dir("no-ntmarta-walk");
        let parent = root.join("NetworkHelper-Squat");
        let locked_child = parent.join("locked-child");
        std::fs::create_dir_all(&locked_child).unwrap();

        let read_sddl = |p: &Path| -> (u16, String) {
            let (h, _) =
                open_verified_handle(p, READ_CONTROL | FILE_READ_ATTRIBUTES, SHARE_ALL, true)
                    .expect("open for READ_CONTROL");
            let mut sd: PSECURITY_DESCRIPTOR = null_mut();
            let rc = unsafe {
                GetSecurityInfo(
                    h.as_raw_handle(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    &mut sd,
                )
            };
            assert_eq!(rc, ERROR_SUCCESS);
            let mut ctrl = 0u16;
            let mut rev = 0u32;
            assert_ne!(
                unsafe { GetSecurityDescriptorControl(sd, &mut ctrl, &mut rev) },
                0
            );
            let mut s_ptr: *mut u16 = null_mut();
            let mut s_len = 0u32;
            assert_ne!(
                unsafe {
                    ConvertSecurityDescriptorToStringSecurityDescriptorW(
                        sd,
                        SDDL_REVISION_1,
                        DACL_SECURITY_INFORMATION,
                        &mut s_ptr,
                        &mut s_len,
                    )
                },
                0
            );
            let text = unsafe {
                let mut len = 0usize;
                while *s_ptr.add(len) != 0 {
                    len += 1;
                }
                let out = String::from_utf16_lossy(std::slice::from_raw_parts(s_ptr, len));
                LocalFree(s_ptr as HLOCAL);
                LocalFree(sd as HLOCAL);
                out
            };
            (ctrl, text)
        };

        // 1. Place a restricted DACL on the child denying WRITE_DAC (0x00040000) to current user
        //    (and NOT protected from inheritance so ntmarta's SetSecurityInfo propagation would try
        //    to open & rewrite the child's DACL!).
        let deny_child_sddl = format!(
            "D:(D;;0x00040000;;;{})(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x001301bf;;;{})",
            sid, sid
        );
        {
            let (ch, _) = open_verified_handle(
                &locked_child,
                READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
                SHARE_ALL,
                true,
            )
            .expect("open child for WRITE_DAC");
            apply_sddl_on_handle(ch.as_handle(), &deny_child_sddl, false, "lock child").unwrap();
        }
        let (_child_ctrl_before, child_sddl_before) = read_sddl(&locked_child);

        // 2. Apply protected OICI DACL (+ Medium-IL SACL) onto `parent` via `apply_sddl_on_handle`.
        //    Must succeed without Win32 Error 5, preserve SE_DACL_PROTECTED + OICI ACEs on parent,
        //    AND leave `locked_child`'s DACL completely untouched (zero ntmarta child walk).
        let parent_oici_sddl = format!(
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{})S:(ML;OICI;NW;;;ME)",
            sid
        );
        {
            let (ph, _) = open_verified_handle(
                &parent,
                READ_CONTROL | WRITE_DAC | WRITE_OWNER | FILE_READ_ATTRIBUTES,
                SHARE_ALL,
                true,
            )
            .expect("open parent");
            apply_sddl_on_handle(ph.as_handle(), &parent_oici_sddl, false, "parent oici")
                .expect("apply_sddl_on_handle must succeed even with locked child");
        }
        let (parent_ctrl, parent_sddl_after) = read_sddl(&parent);
        assert_ne!(
            parent_ctrl & SE_DACL_PROTECTED,
            0,
            "SE_DACL_PROTECTED must be set"
        );
        assert!(
            parent_sddl_after.contains("OICI"),
            "parent DACL must retain OICI inheritance flags for future children: {}",
            parent_sddl_after
        );
        let (_child_ctrl_after, child_sddl_after) = read_sddl(&locked_child);
        assert_eq!(
            child_sddl_after, child_sddl_before,
            "SetKernelObjectSecurity must NOT traverse or mutate existing child DACL"
        );

        // 3. Quarantine the squatted directory with non-inheritable SDDL while locked child exists.
        assert!(!ADMIN_PRIVATE_QUARANTINE_DIR_SDDL.contains("OICI"));
        let quarantine_test_sddl = format!("D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FA;;;{})", sid);
        let quarantined = quarantine_squatted_dir_with_sddl(&parent, &quarantine_test_sddl, false)
            .expect("quarantine_squatted_dir must succeed even with locked child");
        assert!(!parent.exists());
        assert!(quarantined.is_dir());

        // Restore child DACL before removing temp directory.
        let restore_sddl = format!("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{})", sid);
        let q_child = quarantined.join("locked-child");
        if let Ok((ch, _)) =
            open_verified_handle(&q_child, WRITE_DAC | FILE_READ_ATTRIBUTES, SHARE_ALL, true)
        {
            let _ = apply_sddl_on_handle(ch.as_handle(), &restore_sddl, false, "restore child");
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
            let mut sacl_present = 0i32;
            let mut sacl: *mut ACL = null_mut();
            let got_sacl =
                GetSecurityDescriptorSacl(sd, &mut sacl_present, &mut sacl, &mut defaulted);
            verify_elevated_webview_security_descriptor(
                sd,
                owner_sid,
                if present != 0 { dacl } else { null_mut() },
                if got_sacl != 0 && sacl_present != 0 {
                    sacl
                } else {
                    null_mut()
                },
                Path::new(r"C:\ProgramData\NetworkHelper-WebView\S-1-5-21-1-2-3-1001"),
            )
        };
        unsafe { LocalFree(sd as HLOCAL) };
        res
    }

    #[test]
    fn elevated_webview_sddl_restricts_profile_to_privileged_sids_and_enforces_medium_integrity_label(
    ) {
        let user_sid = "S-1-5-21-3623811015-3361044348-30300820-1001";
        let dir_sddl = build_elevated_webview_sddl(true);
        assert_eq!(dir_sddl, WEBVIEW_PROFILE_DIR_SDDL);
        assert!(dir_sddl.starts_with("D:P"));
        assert!(dir_sddl.contains("(A;OICI;FA;;;SY)"));
        assert!(dir_sddl.contains("(A;OICI;FA;;;BA)"));
        assert!(dir_sddl.ends_with("S:(ML;OICI;NW;;;ME)"));
        assert!(!dir_sddl.contains(";;;AC)"));
        assert!(!dir_sddl.contains("S-1-15-2-2"));
        assert!(!dir_sddl.contains("0x001301ff"));
        assert!(!dir_sddl.contains("S-1-5-21-"));

        let file_sddl = build_elevated_webview_sddl(false);
        assert_eq!(file_sddl, WEBVIEW_PROFILE_FILE_SDDL);
        assert!(file_sddl.contains("(A;;FA;;;SY)"));
        assert!(file_sddl.contains("(A;;FA;;;BA)"));
        assert!(file_sddl.ends_with("S:(ML;;NW;;;ME)"));
        assert!(!file_sddl.contains(";;;AC)"));
        assert!(!file_sddl.contains("S-1-15-2-2"));

        // Verify leaf and parent SDDLs parse cleanly via Win32 with both DACL and SACL.
        let (sd, dacl, sacl) =
            parse_sddl_security_descriptor("<test>", &dir_sddl).expect("valid WebView2 dir SDDL");
        assert!(!dacl.is_null());
        assert!(!sacl.is_null());
        unsafe { LocalFree(sd as HLOCAL) };
        let (fsd, fdacl, fsacl) =
            parse_sddl_security_descriptor("<test>", &file_sddl).expect("valid WebView2 file SDDL");
        assert!(!fdacl.is_null());
        assert!(!fsacl.is_null());
        unsafe { LocalFree(fsd as HLOCAL) };
        let (psd, pdacl, psacl) = parse_sddl_security_descriptor("<test>", WEBVIEW_PARENT_DIR_SDDL)
            .expect("valid WebView2 parent SDDL");
        assert!(!pdacl.is_null());
        assert!(!psacl.is_null());
        unsafe { LocalFree(psd as HLOCAL) };

        assert!(verify_webview_sddl(&format!("O:BA{}", dir_sddl)).is_ok());
        assert!(verify_webview_sddl(&format!("O:SY{}", file_sddl)).is_ok());
        // High-IL and System-IL NO_WRITE_UP labels also satisfy >= Medium.
        assert!(
            verify_webview_sddl("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NW;;;HI)")
                .is_ok()
        );
        assert!(
            verify_webview_sddl("O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NW;;;SI)")
                .is_ok()
        );
        // Parent SDDL must pass strict write-protection verification (zero non-priv write/delete bits).
        assert!(verify_sddl(&format!("O:BA{}", WEBVIEW_PARENT_DIR_SDDL), true).is_ok());

        // Reject wildcard AppContainer AC / S-1-15-2-2 ACEs on the profile root!
        assert!(verify_webview_sddl(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001301ff;;;AC)S:(ML;OICI;NW;;;ME)"
        )
        .is_err());
        assert!(verify_webview_sddl(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001301ff;;;S-1-15-2-2)S:(ML;OICI;NW;;;ME)"
        )
        .is_err());
        // Reject missing Mandatory Integrity Label SACL!
        assert!(verify_webview_sddl("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)").is_err());
        // Reject Low-IL Mandatory Integrity Label (pre-planted Low-IL SACL)!
        assert!(
            verify_webview_sddl("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NW;;;LW)")
                .is_err()
        );
        // Reject Medium-IL label missing NO_WRITE_UP (`NR` only)!
        assert!(
            verify_webview_sddl("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NR;;;ME)")
                .is_err()
        );
        // Reject inherit-only label that doesn't protect the directory itself!
        assert!(
            verify_webview_sddl("O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;IO;NW;;;ME)")
                .is_err()
        );
        // Reject Medium-IL user SID, missing SE_DACL_PROTECTED, non-privileged owner, or WD!
        assert!(verify_webview_sddl(&format!(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x001301ff;;;{})S:(ML;OICI;NW;;;ME)",
            user_sid
        ))
        .is_err());
        assert!(
            verify_webview_sddl("O:BAD:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NW;;;ME)")
                .is_err()
        );
        assert!(
            verify_webview_sddl("O:BUD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)S:(ML;OICI;NW;;;ME)")
                .is_err()
        );
        assert!(verify_webview_sddl(
            "O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FR;;;WD)S:(ML;OICI;NW;;;ME)"
        )
        .is_err());
    }

    #[test]
    fn create_dir_with_sddl_and_exclusive_open_defeat_directory_squatting_open_handles() {
        let sid = current_user_sid_string().expect("current user SID");
        let root = temp_dir("anti-squat");

        // 1. Atomic CreateDirectoryW with protected DACL + Medium-IL SACL creates cleanly and
        //    returns Ok(false) when the directory already exists.
        let atomic_dir = root.join("NetworkHelper-Atomic");
        let user_sddl = format!(
            "D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{})S:(ML;OICI;NW;;;ME)",
            sid
        );
        assert!(create_dir_with_sddl(&atomic_dir, &user_sddl).unwrap());
        assert!(!create_dir_with_sddl(&atomic_dir, &user_sddl).unwrap());

        // Verify the created directory actually received the Medium-IL NO_WRITE_UP label.
        let (handle, _info) = open_verified_handle(
            &atomic_dir,
            READ_CONTROL | FILE_READ_ATTRIBUTES,
            SHARE_ALL,
            true,
        )
        .expect("open atomic dir");
        let mut sacl: *mut ACL = null_mut();
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        let rc = unsafe {
            GetSecurityInfo(
                handle.as_raw_handle(),
                SE_FILE_OBJECT,
                LABEL_SECURITY_INFORMATION,
                null_mut(),
                null_mut(),
                null_mut(),
                &mut sacl,
                &mut sd,
            )
        };
        assert_eq!(rc, ERROR_SUCCESS);
        let label_res = unsafe { verify_mandatory_integrity_label_sacl(sacl, &atomic_dir) };
        unsafe { LocalFree(sd as HLOCAL) };
        assert!(
            label_res.is_ok(),
            "CreateDirectoryW must apply Medium-IL NO_WRITE_UP SACL atomically: {:?}",
            label_res
        );
        drop(handle);

        // 2. Active open write handle on a squatted directory MUST fail exclusive open with
        //    ERROR_SHARING_VIOLATION (fail-closed) and succeed once closed, allowing quarantine rename.
        let squatted = root.join("NetworkHelper-Squatted");
        std::fs::create_dir(&squatted).unwrap();
        let wide_sq = to_wide_null(squatted.as_os_str());
        let attacker_raw = unsafe {
            CreateFileW(
                wide_sq.as_ptr(),
                FILE_ADD_FILE | FILE_LIST_DIRECTORY,
                SHARE_ALL,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS,
                null_mut(),
            )
        };
        assert_ne!(attacker_raw, INVALID_HANDLE_VALUE);
        assert!(!attacker_raw.is_null());
        let attacker_handle = unsafe { OwnedHandle::from_raw_handle(attacker_raw) };

        let excl_err = open_exclusive_dir_handle(
            &squatted,
            DELETE | FILE_LIST_DIRECTORY | FILE_ADD_FILE | READ_CONTROL | FILE_READ_ATTRIBUTES,
        )
        .err()
        .expect("exclusive open must fail while attacker holds open dir handle");
        assert_eq!(
            excl_err.0, ERROR_SHARING_VIOLATION,
            "expected ERROR_SHARING_VIOLATION (32), got {:?}",
            excl_err
        );

        drop(attacker_handle);

        let (excl, _info) = open_exclusive_dir_handle(
            &squatted,
            DELETE | FILE_LIST_DIRECTORY | FILE_ADD_FILE | READ_CONTROL | FILE_READ_ATTRIBUTES,
        )
        .expect("exclusive open succeeds once competing handle closes");
        drop(excl);

        let quarantined = rename_dir_to_quarantine(&squatted).expect("quarantine rename succeeds");
        assert!(!squatted.exists());
        assert!(quarantined.is_dir());

        let _ = std::fs::remove_dir_all(&root);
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
