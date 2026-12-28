use crate::logging::{
    desktop_app_local_data_dir, desktop_logs_dir, ensure_private_dir,
    ensure_safe_dir_no_acl_change, is_unprivileged_desktop_process, normalize_log_level,
    reject_unsafe_path_prefix,
};
#[cfg(unix)]
use crate::logging::{resolve_abs_env_dir, unix_passwd_home_dir};
use networkhelper_service_protocol::fs_util::{
    harden_owner_only_path, is_reparse_point_if_exists, strip_verbatim_prefix,
    verify_existing_safe_regular_file, verify_no_reparse_ancestors,
};
use serde::{Deserialize, Serialize};
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};

pub const PREFS_FILE_NAME: &str = "desktop-prefs.json";
// Explicit rule selections can be substantially larger than legacy group presets.
const MAX_PREFS_FILE_BYTES: u64 = 4 * 1024 * 1024;
pub const MAX_EXPORT_TEXT_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_CUSTOM_PRESETS: usize = 16;
pub const MAX_CUSTOM_PRESET_NAME_CHARS: usize = 48;
const MAX_CUSTOM_PRESET_ID_LEN: usize = 48;

#[cfg(target_os = "windows")]
const WINDOWS_RUN_SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
#[cfg(target_os = "windows")]
const WINDOWS_RUN_VALUE_NAME: &str = "NetworkHelperDesktop";

#[cfg(any(target_os = "macos", test))]
const MACOS_LAUNCH_AGENT_LABEL: &str = "org.networkhelper.desktop";

fn default_true() -> bool {
    true
}

fn default_log_level() -> String {
    "info".to_string()
}

/// Whole groups and individually selected rules in partially enabled groups.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CustomScenarioPreset {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub groups: Vec<String>,
    #[serde(default)]
    pub rule_ids: Vec<String>,
}

/// Accepts both legacy group presets and selections composed solely of rule IDs.
pub fn sanitize_custom_presets(raw: &[CustomScenarioPreset]) -> Vec<CustomScenarioPreset> {
    let mut out = Vec::with_capacity(raw.len().min(MAX_CUSTOM_PRESETS));
    let mut seen_ids = std::collections::HashSet::new();

    for (idx, item) in raw.iter().enumerate() {
        if out.len() >= MAX_CUSTOM_PRESETS {
            break;
        }
        let clean_name: String = item
            .name
            .chars()
            .filter(|c| !c.is_control())
            .collect::<String>()
            .trim()
            .chars()
            .take(MAX_CUSTOM_PRESET_NAME_CHARS)
            .collect();
        if clean_name.is_empty() {
            continue;
        }

        // Never truncate identifiers or selections. A shorter group name can
        // resolve to another group, and partial selections disable unrelated rules.
        if item
            .groups
            .iter()
            .chain(&item.rule_ids)
            .any(|id| id.trim().chars().any(char::is_control))
        {
            continue;
        }
        let clean_values = |items: &[String]| {
            let mut seen = std::collections::HashSet::new();
            items
                .iter()
                .map(|id| id.trim())
                .filter(|id| !id.is_empty() && seen.insert(*id))
                .map(str::to_owned)
                .collect::<Vec<_>>()
        };
        let clean_groups = clean_values(&item.groups);
        let rule_ids = clean_values(&item.rule_ids);
        if clean_groups.is_empty() && rule_ids.is_empty() {
            continue;
        }

        let base_id: String = item
            .id
            .trim()
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(MAX_CUSTOM_PRESET_ID_LEN)
            .collect();
        let mut clean_id = if base_id.is_empty() {
            format!("preset-{}", idx + 1)
        } else {
            base_id
        };
        if !seen_ids.insert(clean_id.clone()) {
            let mut suffix = 2usize;
            loop {
                let candidate = format!(
                    "{}-{}",
                    clean_id
                        .chars()
                        .take(MAX_CUSTOM_PRESET_ID_LEN.saturating_sub(4))
                        .collect::<String>(),
                    suffix
                );
                if seen_ids.insert(candidate.clone()) {
                    clean_id = candidate;
                    break;
                }
                suffix += 1;
            }
        }

        out.push(CustomScenarioPreset {
            id: clean_id,
            name: clean_name,
            groups: clean_groups,
            rule_ids,
        });
    }
    out
}

/// Persistent desktop shell preferences stored in `desktop-prefs.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopPreferences {
    #[serde(default)]
    pub autostart: bool,
    #[serde(default)]
    pub start_minimized: bool,
    #[serde(default = "default_true")]
    pub close_to_tray: bool,
    #[serde(default = "default_true")]
    pub auto_check_updates: bool,
    #[serde(default)]
    pub persist_core: bool,
    #[serde(default = "default_log_level")]
    pub log_level: String,
    #[serde(default)]
    pub onboarding_completed: bool,
    #[serde(default = "default_true")]
    pub desktop_notifications: bool,
    #[serde(default)]
    pub custom_presets: Vec<CustomScenarioPreset>,
}

impl Default for DesktopPreferences {
    fn default() -> Self {
        Self {
            autostart: false,
            start_minimized: false,
            close_to_tray: true,
            auto_check_updates: true,
            persist_core: false,
            log_level: default_log_level(),
            onboarding_completed: false,
            desktop_notifications: true,
            custom_presets: Vec::new(),
        }
    }
}

/// Returns true when `--minimized` was passed in the given process argument list.
pub fn has_minimized_flag<I, S>(args: I) -> bool
where
    I: IntoIterator<Item = S>,
    S: AsRef<std::ffi::OsStr>,
{
    args.into_iter()
        .skip(1)
        .any(|a| a.as_ref() == "--minimized")
}

/// Resolves the directory storing `desktop-prefs.json`, confining privileged runs
/// (elevated Windows or Unix root) to admin/root-owned system paths.
pub fn desktop_prefs_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    if !is_unprivileged_desktop_process() {
        return networkhelper_service_protocol::default_elevated_desktop_config_dir();
    }
    #[cfg(unix)]
    if !is_unprivileged_desktop_process() {
        #[cfg(target_os = "macos")]
        {
            return PathBuf::from("/Library/Application Support/NetworkHelper/desktop");
        }
        #[cfg(not(target_os = "macos"))]
        {
            return PathBuf::from("/var/lib/networkhelper-desktop");
        }
    }
    desktop_app_local_data_dir()
}

fn ensure_prefs_dir(dir: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    if !is_unprivileged_desktop_process()
        && dir == networkhelper_service_protocol::default_elevated_desktop_config_dir()
    {
        return networkhelper_service_protocol::win_hardening::ensure_admin_private_dir(dir, true);
    }
    ensure_private_dir(dir)
}

enum OpenNewError {
    AlreadyExists,
    Other(String),
}

fn open_new_regular_file(path: &Path) -> Result<File, OpenNewError> {
    verify_no_reparse_ancestors(path).map_err(OpenNewError::Other)?;
    if is_reparse_point_if_exists(path).map_err(OpenNewError::Other)? {
        return Err(OpenNewError::Other(format!(
            "refusing reparse point / symlink at {}",
            path.display()
        )));
    }

    #[cfg(target_os = "windows")]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Foundation::HANDLE;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DIRECTORY,
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        };

        let f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    OpenNewError::AlreadyExists
                } else {
                    OpenNewError::Other(format!("create {}: {}", path.display(), e))
                }
            })?;
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(f.as_raw_handle() as HANDLE, &mut info) } == 0 {
            return Err(OpenNewError::Other(format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            )));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
            || info.nNumberOfLinks != 1
        {
            return Err(OpenNewError::Other(format!(
                "refusing unsafe file target {}",
                path.display()
            )));
        }
        f
    };

    #[cfg(unix)]
    let file = {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    OpenNewError::AlreadyExists
                } else {
                    OpenNewError::Other(format!("create {}: {}", path.display(), e))
                }
            })?;
        let meta = f
            .metadata()
            .map_err(|e| OpenNewError::Other(format!("fstat {}: {}", path.display(), e)))?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(OpenNewError::Other(format!(
                "refusing unsafe file target {}",
                path.display()
            )));
        }
        f
    };

    #[cfg(not(any(target_os = "windows", unix)))]
    let file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                OpenNewError::AlreadyExists
            } else {
                OpenNewError::Other(format!("create {}: {}", path.display(), e))
            }
        })?;

    Ok(file)
}

fn read_bounded_regular_file(path: &Path, max_bytes: u64) -> Option<String> {
    if verify_no_reparse_ancestors(path).is_err() {
        return None;
    }
    if !matches!(verify_existing_safe_regular_file(path), Ok(true)) {
        return None;
    }
    let file = {
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
            OpenOptions::new()
                .read(true)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                .open(path)
                .ok()?
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
                .open(path)
                .ok()?
        }
        #[cfg(not(any(target_os = "windows", unix)))]
        {
            File::open(path).ok()?
        }
    };
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    let mut buf = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max_bytes {
        return None;
    }
    String::from_utf8(buf).ok()
}

fn write_file_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("missing parent directory for {}", path.display()))?;
    verify_no_reparse_ancestors(path)?;
    let _ = verify_existing_safe_regular_file(path)?;
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("invalid filename for {}", path.display()))?;
    let tmp_path = parent.join(format!("{}.tmp.{}", file_name, std::process::id()));
    if verify_existing_safe_regular_file(&tmp_path)? {
        let _ = std::fs::remove_file(&tmp_path);
    }
    let mut file = open_new_regular_file(&tmp_path).map_err(|e| match e {
        OpenNewError::AlreadyExists => format!("temp file already exists: {}", tmp_path.display()),
        OpenNewError::Other(msg) => msg,
    })?;
    let write_res = file.write_all(bytes).and_then(|_| file.sync_all());
    drop(file);
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("write {}: {}", tmp_path.display(), err));
    }
    harden_owner_only_path(&tmp_path, false);
    if let Err(err) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!(
            "replace {} -> {}: {}",
            tmp_path.display(),
            path.display(),
            err
        ));
    }
    Ok(())
}

// An existing Git SChannel setting can belong to nhctl or the user. Record
// ownership only when Desktop actually enabled a previously unset backend.
const SCHANNEL_MARKER: &str = "desktop-git-schannel";

pub(crate) fn owns_git_schannel(dir: &Path) -> bool {
    read_bounded_regular_file(&dir.join(SCHANNEL_MARKER), 32).as_deref() == Some("schannel\n")
}

pub(crate) fn record_git_schannel(dir: &Path, owned: bool) -> Result<(), String> {
    let path = dir.join(SCHANNEL_MARKER);
    if owned {
        ensure_prefs_dir(dir)?;
        write_file_atomic(&path, b"schannel\n")
    } else if owns_git_schannel(dir) {
        std::fs::remove_file(&path).map_err(|err| format!("remove {}: {err}", path.display()))
    } else {
        Ok(())
    }
}

/// Loads `desktop-prefs.json` from `dir`, falling back to defaults if absent or invalid.
pub fn load_preferences_from(dir: &Path) -> DesktopPreferences {
    let path = dir.join(PREFS_FILE_NAME);
    let Some(raw) = read_bounded_regular_file(&path, MAX_PREFS_FILE_BYTES) else {
        return DesktopPreferences::default();
    };
    let mut prefs: DesktopPreferences = serde_json::from_str(&raw).unwrap_or_default();
    prefs.log_level = normalize_log_level(&prefs.log_level)
        .unwrap_or("info")
        .to_string();
    prefs.custom_presets = sanitize_custom_presets(&prefs.custom_presets);
    prefs
}

/// Loads preferences from the default directory and reconciles `autostart` with live OS state.
pub fn load_preferences() -> DesktopPreferences {
    let mut prefs = load_preferences_from(&desktop_prefs_dir());
    prefs.autostart = is_native_autostart_enabled();
    prefs
}

/// Validates and persists `prefs` into `dir/desktop-prefs.json`.
pub fn save_preferences_to(
    dir: &Path,
    prefs: &DesktopPreferences,
) -> Result<DesktopPreferences, String> {
    let mut normalized = prefs.clone();
    normalized.log_level = normalize_log_level(&prefs.log_level)?.to_string();
    if prefs.custom_presets.len() > MAX_CUSTOM_PRESETS
        || prefs.custom_presets.iter().any(|preset| {
            preset
                .groups
                .iter()
                .chain(&preset.rule_ids)
                .any(|item| item.trim().chars().any(char::is_control))
        })
    {
        return Err("Too many presets or an invalid group/rule identifier.".into());
    }
    normalized.custom_presets = sanitize_custom_presets(&prefs.custom_presets);
    ensure_prefs_dir(dir)?;
    let path = dir.join(PREFS_FILE_NAME);
    let json = serde_json::to_string_pretty(&normalized)
        .map_err(|e| format!("serialize desktop preferences: {}", e))?;
    if json.len() as u64 + 1 > MAX_PREFS_FILE_BYTES {
        return Err(
            "Desktop preferences are too large to reload. Reduce the saved selections.".into(),
        );
    }
    write_file_atomic(&path, format!("{}\n", json).as_bytes())?;
    Ok(normalized)
}

/// Persists `prefs` to the default desktop preferences directory.
pub fn save_preferences(prefs: &DesktopPreferences) -> Result<DesktopPreferences, String> {
    save_preferences_to(&desktop_prefs_dir(), prefs)
}

// --- Native Autostart (Windows Registry Run, Linux XDG autostart, macOS LaunchAgent) ---

fn validate_exe_path_for_autostart(exe: &Path, is_windows: bool) -> Result<String, String> {
    let clean = strip_verbatim_prefix(exe);
    let raw = clean.to_string_lossy().to_string();
    if raw.trim().is_empty()
        || raw.contains('"')
        || raw.chars().any(|c| c.is_control() || c == '\0')
    {
        return Err("refusing unsafe executable path for autostart entry".into());
    }
    let has_parent = clean
        .components()
        .any(|c| matches!(c, Component::ParentDir))
        || raw.split(['\\', '/']).any(|seg| seg == "..");
    let is_abs = if is_windows {
        raw.len() >= 3
            && raw.as_bytes()[0].is_ascii_alphabetic()
            && raw.as_bytes()[1] == b':'
            && matches!(raw.as_bytes()[2], b'\\' | b'/')
    } else {
        raw.starts_with('/') && !raw.starts_with("//")
    };
    if !is_abs || has_parent {
        return Err("autostart executable path must be absolute without traversal".into());
    }
    Ok(raw)
}

#[cfg(any(target_os = "windows", test))]
pub(crate) fn format_windows_run_value(
    exe: &Path,
    start_minimized: bool,
) -> Result<String, String> {
    let exe_str = validate_exe_path_for_autostart(exe, true)?;
    if start_minimized {
        Ok(format!("\"{}\" --minimized", exe_str))
    } else {
        Ok(format!("\"{}\"", exe_str))
    }
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn render_linux_desktop_entry(
    exe: &Path,
    start_minimized: bool,
) -> Result<String, String> {
    let exe_str = validate_exe_path_for_autostart(exe, false)?;
    let escaped = exe_str
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('`', "\\`")
        .replace('$', "\\$")
        .replace('%', "%%");
    let exec_line = if start_minimized {
        format!("\"{}\" --minimized", escaped)
    } else {
        format!("\"{}\"", escaped)
    };
    Ok(format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Version=1.0\n\
         Name=NetworkHelper Desktop\n\
         Comment=Cross-platform desktop workbench for NetworkHelper-Core\n\
         Exec={}\n\
         Terminal=false\n\
         X-GNOME-Autostart-enabled=true\n",
        exec_line
    ))
}

#[cfg(any(target_os = "macos", test))]
fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg(any(target_os = "macos", test))]
pub(crate) fn render_macos_launch_agent_plist(
    exe: &Path,
    start_minimized: bool,
) -> Result<String, String> {
    let exe_str = validate_exe_path_for_autostart(exe, false)?;
    let mut args_xml = format!("    <string>{}</string>\n", escape_xml(&exe_str));
    if start_minimized {
        args_xml.push_str("    <string>--minimized</string>\n");
    }
    Ok(format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
           <key>Label</key>\n\
           <string>{label}</string>\n\
           <key>ProgramArguments</key>\n\
           <array>\n\
         {args}\
           </array>\n\
           <key>RunAtLoad</key>\n\
           <true/>\n\
           <key>ProcessType</key>\n\
           <string>Interactive</string>\n\
         </dict>\n\
         </plist>\n",
        label = MACOS_LAUNCH_AGENT_LABEL,
        args = args_xml
    ))
}

fn resolve_autostart_executable() -> Result<PathBuf, String> {
    #[cfg(target_os = "linux")]
    if let Some(raw_appimage) = std::env::var_os("APPIMAGE") {
        let s = raw_appimage.to_string_lossy();
        let trimmed = s.trim();
        if !trimmed.is_empty() && !trimmed.chars().any(|c| c.is_control()) {
            let p = PathBuf::from(trimmed);
            if p.is_absolute()
                && !p.components().any(|c| matches!(c, Component::ParentDir))
                && p.is_file()
            {
                return Ok(p);
            }
        }
    }
    std::env::current_exe().map_err(|e| format!("resolve current executable path: {}", e))
}

#[cfg(target_os = "linux")]
fn linux_autostart_file_path() -> Result<PathBuf, String> {
    let config_base = resolve_abs_env_dir("XDG_CONFIG_HOME")
        .or_else(|| {
            resolve_abs_env_dir("HOME")
                .or_else(unix_passwd_home_dir)
                .map(|h| h.join(".config"))
        })
        .ok_or_else(|| "unable to resolve user config directory for autostart".to_string())?;
    Ok(config_base
        .join("autostart")
        .join("networkhelper-desktop.desktop"))
}

#[cfg(target_os = "macos")]
fn macos_launch_agent_file_path() -> Result<PathBuf, String> {
    let home = resolve_abs_env_dir("HOME")
        .or_else(unix_passwd_home_dir)
        .ok_or_else(|| "unable to resolve user home directory for LaunchAgents".to_string())?;
    Ok(home
        .join("Library")
        .join("LaunchAgents")
        .join(format!("{}.plist", MACOS_LAUNCH_AGENT_LABEL)))
}

#[cfg(target_os = "windows")]
fn to_wide_null(s: &str) -> Vec<u16> {
    std::ffi::OsStr::new(s)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(target_os = "windows")]
use std::os::windows::ffi::OsStrExt;

/// Returns whether native login autostart is currently registered for the current user.
pub fn is_native_autostart_enabled() -> bool {
    #[cfg(target_os = "windows")]
    {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegOpenKeyExW, RegQueryValueExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE,
            REG_SZ,
        };
        let subkey = to_wide_null(WINDOWS_RUN_SUBKEY);
        let value_name = to_wide_null(WINDOWS_RUN_VALUE_NAME);
        let mut hkey: HKEY = 0;
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_QUERY_VALUE,
                &mut hkey,
            )
        };
        if rc != ERROR_SUCCESS || hkey == 0 {
            return false;
        }
        let mut reg_type: u32 = 0;
        let mut data_len: u32 = 0;
        let qrc = unsafe {
            RegQueryValueExW(
                hkey,
                value_name.as_ptr(),
                null(),
                &mut reg_type,
                null_mut(),
                &mut data_len,
            )
        };
        unsafe { RegCloseKey(hkey) };
        qrc == ERROR_SUCCESS && reg_type == REG_SZ && data_len >= 2
    }
    #[cfg(target_os = "linux")]
    {
        linux_autostart_file_path()
            .map(|p| matches!(verify_existing_safe_regular_file(&p), Ok(true)))
            .unwrap_or(false)
    }
    #[cfg(target_os = "macos")]
    {
        macos_launch_agent_file_path()
            .map(|p| matches!(verify_existing_safe_regular_file(&p), Ok(true)))
            .unwrap_or(false)
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

/// Enables or disables native per-user login autostart (with optional `--minimized` argument).
pub fn set_native_autostart(enabled: bool, start_minimized: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegCreateKeyExW, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
            HKEY_CURRENT_USER, KEY_SET_VALUE, REG_OPTION_NON_VOLATILE, REG_SZ,
        };
        let subkey = to_wide_null(WINDOWS_RUN_SUBKEY);
        let value_name = to_wide_null(WINDOWS_RUN_VALUE_NAME);
        if enabled {
            let exe = resolve_autostart_executable()?;
            let cmd = format_windows_run_value(&exe, start_minimized)?;
            let wide_cmd = to_wide_null(&cmd);
            let byte_len = u32::try_from(wide_cmd.len() * std::mem::size_of::<u16>())
                .map_err(|_| "autostart registry value too large".to_string())?;
            let mut hkey: HKEY = 0;
            let rc = unsafe {
                RegCreateKeyExW(
                    HKEY_CURRENT_USER,
                    subkey.as_ptr(),
                    0,
                    null(),
                    REG_OPTION_NON_VOLATILE,
                    KEY_SET_VALUE,
                    null(),
                    &mut hkey,
                    null_mut(),
                )
            };
            if rc != ERROR_SUCCESS || hkey == 0 {
                return Err(format!(
                    "failed to open HKCU Run registry key (Win32 error {})",
                    rc
                ));
            }
            let set_rc = unsafe {
                RegSetValueExW(
                    hkey,
                    value_name.as_ptr(),
                    0,
                    REG_SZ,
                    wide_cmd.as_ptr() as *const u8,
                    byte_len,
                )
            };
            unsafe { RegCloseKey(hkey) };
            if set_rc != ERROR_SUCCESS {
                return Err(format!(
                    "failed to write HKCU Run autostart entry (Win32 error {})",
                    set_rc
                ));
            }
            Ok(())
        } else {
            let mut hkey: HKEY = 0;
            let rc = unsafe {
                RegOpenKeyExW(
                    HKEY_CURRENT_USER,
                    subkey.as_ptr(),
                    0,
                    KEY_SET_VALUE,
                    &mut hkey,
                )
            };
            if rc == ERROR_FILE_NOT_FOUND {
                return Ok(());
            }
            if rc != ERROR_SUCCESS || hkey == 0 {
                return Err(format!(
                    "failed to open HKCU Run registry key (Win32 error {})",
                    rc
                ));
            }
            let del_rc = unsafe { RegDeleteValueW(hkey, value_name.as_ptr()) };
            unsafe { RegCloseKey(hkey) };
            if del_rc == ERROR_SUCCESS || del_rc == ERROR_FILE_NOT_FOUND {
                Ok(())
            } else {
                Err(format!(
                    "failed to remove HKCU Run autostart entry (Win32 error {})",
                    del_rc
                ))
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        let path = linux_autostart_file_path()?;
        if enabled {
            let exe = resolve_autostart_executable()?;
            let content = render_linux_desktop_entry(&exe, start_minimized)?;
            if let Some(parent) = path.parent() {
                ensure_safe_dir_no_acl_change(parent)?;
            }
            write_file_atomic(&path, content.as_bytes())
        } else {
            if verify_existing_safe_regular_file(&path)? {
                std::fs::remove_file(&path)
                    .map_err(|e| format!("remove {}: {}", path.display(), e))?;
            }
            Ok(())
        }
    }
    #[cfg(target_os = "macos")]
    {
        let path = macos_launch_agent_file_path()?;
        if enabled {
            let exe = resolve_autostart_executable()?;
            let content = render_macos_launch_agent_plist(&exe, start_minimized)?;
            if let Some(parent) = path.parent() {
                ensure_safe_dir_no_acl_change(parent)?;
            }
            write_file_atomic(&path, content.as_bytes())
        } else {
            if verify_existing_safe_regular_file(&path)? {
                std::fs::remove_file(&path)
                    .map_err(|e| format!("remove {}: {}", path.display(), e))?;
            }
            Ok(())
        }
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        let _ = (enabled, start_minimized);
        Err("autostart is not supported on this platform".into())
    }
}

// --- Safe text file export to user's Downloads directory ---

fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn has_allowed_text_export_extension(lower_name: &str) -> bool {
    const ALLOWED_EXTS: &[&str] = &[
        ".txt", ".log", ".json", ".yaml", ".yml", ".pem", ".crt", ".cer", ".csv", ".md", ".conf",
        ".cfg", ".ini", ".hosts",
    ];
    if ALLOWED_EXTS.iter().any(|ext| lower_name.ends_with(ext)) {
        return true;
    }
    // Allow rotated log filenames such as `core.log.1` .. `core.log.20`.
    if let Some((before, suffix)) = lower_name.rsplit_once('.') {
        if before.ends_with(".log")
            && (1..=2).contains(&suffix.len())
            && suffix.bytes().all(|b| b.is_ascii_digit())
        {
            return true;
        }
    }
    false
}

/// Validates and sanitizes a suggested export filename to a single safe ASCII basename
/// with an allowlisted text/certificate extension (rejecting traversal, separators,
/// control chars, dotfiles, Windows reserved device names, and executable extensions).
pub fn sanitize_export_filename(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 160 {
        return Err("suggestedName must be 1..160 characters".into());
    }
    if trimmed == "."
        || trimmed == ".."
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_control() || c == '\0')
    {
        return Err(format!(
            "refusing unsafe export filename '{}' (must be a plain basename without separators or traversal)",
            trimmed
        ));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    {
        return Err(format!(
            "export filename '{}' contains disallowed characters",
            trimmed
        ));
    }
    if is_windows_reserved_device_name(trimmed) {
        return Err(format!("refusing reserved device filename '{}'", trimmed));
    }
    let lower = trimmed.to_ascii_lowercase();
    if !has_allowed_text_export_extension(&lower) {
        return Err(format!(
            "refusing unsupported export file extension in '{}'",
            trimmed
        ));
    }
    Ok(trimmed.to_string())
}

fn split_filename_for_suffix(name: &str) -> (&str, &str) {
    let lower = name.to_ascii_lowercase();
    if let Some((before, suffix)) = lower.rsplit_once('.') {
        if before.ends_with(".log")
            && (1..=2).contains(&suffix.len())
            && suffix.bytes().all(|b| b.is_ascii_digit())
        {
            let cut = before.len() - 4;
            return (&name[..cut], &name[cut..]);
        }
    }
    if let Some(dot) = name.rfind('.') {
        if dot > 0 {
            return (&name[..dot], &name[dot..]);
        }
    }
    (name, "")
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_xdg_download_dir(content: &str, home: &Path) -> Option<PathBuf> {
    for line in content.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some(rest) = trimmed.strip_prefix("XDG_DOWNLOAD_DIR=") else {
            continue;
        };
        let unquoted = rest.trim().trim_matches('"').trim();
        if unquoted.is_empty() || unquoted.chars().any(|c| c.is_control()) {
            return None;
        }
        let candidate = if let Some(rel) = unquoted.strip_prefix("$HOME/") {
            home.join(rel)
        } else if unquoted == "$HOME" {
            home.to_path_buf()
        } else {
            PathBuf::from(unquoted)
        };
        let cand_str = candidate.to_string_lossy();
        let is_posix_abs = cand_str.starts_with('/') && !cand_str.starts_with("//");
        let has_parent = candidate
            .components()
            .any(|c| matches!(c, Component::ParentDir))
            || cand_str.split(['/', '\\']).any(|seg| seg == "..");
        if is_posix_abs && !has_parent {
            return Some(candidate);
        }
    }
    None
}

/// Resolves the user's `Downloads` directory (falling back to `<desktop_logs_dir>/exports`
/// when `Downloads` cannot be determined or when running privileged without a safe profile).
pub fn resolve_user_downloads_dir() -> PathBuf {
    #[cfg(unix)]
    if !is_unprivileged_desktop_process() {
        return desktop_logs_dir().join("exports");
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(dl) = networkhelper_service_protocol::windows_downloads_dir() {
            return dl;
        }
        if let Some(profile) = crate::logging::resolve_abs_env_dir("USERPROFILE") {
            return profile.join("Downloads");
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = resolve_abs_env_dir("HOME").or_else(unix_passwd_home_dir) {
            return home.join("Downloads");
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = resolve_abs_env_dir("HOME").or_else(unix_passwd_home_dir) {
            let cfg_home =
                resolve_abs_env_dir("XDG_CONFIG_HOME").unwrap_or_else(|| home.join(".config"));
            let user_dirs = cfg_home.join("user-dirs.dirs");
            if let Some(content) = read_bounded_regular_file(&user_dirs, 32 * 1024) {
                if let Some(dl) = parse_xdg_download_dir(&content, &home) {
                    return dl;
                }
            }
            return home.join("Downloads");
        }
    }
    desktop_logs_dir().join("exports")
}

/// Writes `content` to a new unique file inside `dir` (appending `-1`..`-999` on collision),
/// rejecting reparse points, symlinks, hardlinks, and unsafe filenames.
pub fn save_text_file_in_dir(
    dir: &Path,
    suggested_name: &str,
    content: &str,
) -> Result<PathBuf, String> {
    if content.len() > MAX_EXPORT_TEXT_BYTES {
        return Err(format!(
            "export content exceeds {} MiB limit",
            MAX_EXPORT_TEXT_BYTES / (1024 * 1024)
        ));
    }
    let safe_name = sanitize_export_filename(suggested_name)?;
    reject_unsafe_path_prefix(dir)?;
    ensure_safe_dir_no_acl_change(dir)?;

    let (stem, ext) = split_filename_for_suffix(&safe_name);
    let mut created: Option<(PathBuf, File)> = None;
    for idx in 0..1000u32 {
        let candidate_name = if idx == 0 {
            safe_name.clone()
        } else {
            format!("{}-{}{}", stem, idx, ext)
        };
        let candidate = dir.join(candidate_name);
        match open_new_regular_file(&candidate) {
            Ok(f) => {
                created = Some((candidate, f));
                break;
            }
            Err(OpenNewError::AlreadyExists) => continue,
            Err(OpenNewError::Other(msg)) => return Err(msg),
        }
    }
    let (file_path, mut file) = created.ok_or_else(|| {
        "failed to allocate a unique filename in destination directory".to_string()
    })?;
    if let Err(err) = file
        .write_all(content.as_bytes())
        .and_then(|_| file.flush())
    {
        drop(file);
        let _ = std::fs::remove_file(&file_path);
        return Err(format!("write {}: {}", file_path.display(), err));
    }
    drop(file);
    harden_owner_only_path(&file_path, false);
    let resolved = file_path
        .canonicalize()
        .map(|p| strip_verbatim_prefix(&p))
        .unwrap_or(file_path);
    Ok(resolved)
}

/// Saves UTF-8 `content` safely into the user's `Downloads` directory and returns the written path.
pub fn save_text_file_to_downloads(suggested_name: &str, content: &str) -> Result<String, String> {
    let dir = resolve_user_downloads_dir();
    let written = save_text_file_in_dir(&dir, suggested_name, content)?;
    Ok(written.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static PREFS_TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = PREFS_TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "nh-desktop-prefs-test-{}-{}-{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn preferences_round_trip_normalizes_level_and_defaults_on_missing() {
        let dir = temp_dir("roundtrip");
        let defaults = load_preferences_from(&dir);
        assert_eq!(defaults, DesktopPreferences::default());
        assert!(!defaults.autostart);
        assert!(!defaults.start_minimized);
        assert!(defaults.close_to_tray);
        assert!(defaults.auto_check_updates);
        assert!(!defaults.persist_core);
        assert_eq!(defaults.log_level, "info");
        assert!(!defaults.onboarding_completed);
        assert!(defaults.desktop_notifications);

        let custom = DesktopPreferences {
            autostart: true,
            start_minimized: true,
            close_to_tray: false,
            auto_check_updates: false,
            persist_core: true,
            log_level: "DEBUG".into(),
            onboarding_completed: true,
            desktop_notifications: false,
            custom_presets: vec![CustomScenarioPreset {
                id: "my-work".into(),
                name: "Work Stack".into(),
                groups: vec!["Developer".into(), "AI".into()],
                rule_ids: vec!["selected".into()],
            }],
        };
        let saved = save_preferences_to(&dir, &custom).expect("save prefs");
        assert_eq!(saved.log_level, "debug");
        assert_eq!(saved.custom_presets.len(), 1);
        assert_eq!(load_preferences_from(&dir), saved);

        let invalid = DesktopPreferences {
            log_level: "nope".into(),
            ..custom
        };
        assert!(save_preferences_to(&dir, &invalid).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preset_selection_is_not_truncated_at_legacy_group_limits() {
        let sample = CustomScenarioPreset {
            id: "wide".into(),
            name: "Wide".into(),
            groups: (0..100).map(|n| format!("{}{n}", "A".repeat(80))).collect(),
            rule_ids: (0..1500).map(|n| format!("R{n}")).collect(),
        };
        let out = sanitize_custom_presets(std::slice::from_ref(&sample));
        assert_eq!(out[0], sample);
    }

    #[test]
    fn preset_selection_supports_legacy_groups_mixed_and_id_only_records() {
        let data = serde_json::json!([
            {"id":"legacy","name":"All","groups":["Work"]},
            {"id":"mixed","name":"Some","groups":["Work"],"ruleIds":["one","one"," two "]},
            {"id":"ids","name":"界".repeat(49),"ruleIds":["Only-ID"]}
        ]);
        let presets: Vec<CustomScenarioPreset> = serde_json::from_value(data).unwrap();
        let normalized = sanitize_custom_presets(&presets);
        assert_eq!(normalized.len(), 3);
        assert!(normalized[0].rule_ids.is_empty());
        assert_eq!(normalized[1].rule_ids, ["one", "two"]);
        assert_eq!(normalized[2].name.chars().count(), 48);
        assert!(normalized[2].groups.is_empty());
        assert_eq!(
            serde_json::to_value(&normalized).unwrap()[2]["ruleIds"][0],
            "Only-ID"
        );
    }

    #[test]
    fn sanitize_custom_presets_enforces_cap_name_length_id_sanitization_and_dedup() {
        let mut raw = Vec::new();
        for i in 0..20 {
            raw.push(CustomScenarioPreset {
                id: if i == 0 {
                    "../bad id!!".into()
                } else {
                    "dup-id".into()
                },
                name: if i == 0 {
                    format!("  {}  ", "A".repeat(MAX_CUSTOM_PRESET_NAME_CHARS + 1))
                } else {
                    format!("Preset\x07 {}", i)
                },
                groups: vec!["Dev".into(), "Dev".into(), "  ".into(), "AI\n".into()],
                rule_ids: Vec::new(),
            });
        }
        // Empty name and empty groups should be dropped cleanly
        let filtered = sanitize_custom_presets(&[
            CustomScenarioPreset {
                id: "empty-name".into(),
                name: "   \n\t ".into(),
                groups: vec!["Dev".into()],
                rule_ids: Vec::new(),
            },
            CustomScenarioPreset {
                id: "empty-groups".into(),
                name: "Valid".into(),
                groups: vec!["   ".into()],
                rule_ids: Vec::new(),
            },
        ]);
        assert!(filtered.is_empty());

        let cleaned = sanitize_custom_presets(&raw);
        assert_eq!(cleaned.len(), MAX_CUSTOM_PRESETS);
        assert_eq!(cleaned[0].id, "badid");
        assert_eq!(
            cleaned[0].name.chars().count(),
            MAX_CUSTOM_PRESET_NAME_CHARS
        );
        assert_eq!(cleaned[0].groups, vec!["Dev", "AI"]);
        assert_eq!(cleaned[1].id, "dup-id");
        assert_eq!(cleaned[2].id, "dup-id-2");
        assert_eq!(cleaned[1].name, "Preset 1");
    }

    #[test]
    fn has_minimized_flag_detects_exact_argument() {
        assert!(!has_minimized_flag(["app"]));
        assert!(!has_minimized_flag(["--minimized"]));
        assert!(has_minimized_flag(["app", "--minimized"]));
        assert!(has_minimized_flag(["app", "--foo", "--minimized"]));
        assert!(!has_minimized_flag(["app", "--minimized=true"]));
    }

    #[test]
    fn autostart_renderers_escape_and_append_minimized_flag() {
        let win_exe =
            Path::new(r"C:\Program Files\NetworkHelper Desktop\networkhelper-desktop.exe");
        assert_eq!(
            format_windows_run_value(win_exe, false).unwrap(),
            r#""C:\Program Files\NetworkHelper Desktop\networkhelper-desktop.exe""#
        );
        assert_eq!(
            format_windows_run_value(win_exe, true).unwrap(),
            r#""C:\Program Files\NetworkHelper Desktop\networkhelper-desktop.exe" --minimized"#
        );
        assert!(format_windows_run_value(Path::new(r#"C:\bad"quote.exe"#), false).is_err());
        assert!(format_windows_run_value(Path::new("relative.exe"), false).is_err());

        let linux_exe = Path::new("/opt/NetworkHelper/app$1%2\\bin");
        let entry = render_linux_desktop_entry(linux_exe, true).unwrap();
        assert!(entry.contains("Exec=\"/opt/NetworkHelper/app\\$1%%2\\\\bin\" --minimized\n"));
        assert!(entry.contains("X-GNOME-Autostart-enabled=true\n"));
        let entry_plain = render_linux_desktop_entry(Path::new("/usr/bin/nh"), false).unwrap();
        assert!(entry_plain.contains("Exec=\"/usr/bin/nh\"\n"));

        let mac_exe = Path::new("/Applications/NetworkHelper & Co.app/Contents/MacOS/app");
        let plist = render_macos_launch_agent_plist(mac_exe, true).unwrap();
        assert!(plist.contains("<string>org.networkhelper.desktop</string>"));
        assert!(plist.contains("NetworkHelper &amp; Co.app"));
        assert!(plist.contains("<string>--minimized</string>"));
        assert!(plist.contains("<key>RunAtLoad</key>"));
        assert!(render_macos_launch_agent_plist(Path::new("/bad\npath"), false).is_err());
    }

    #[test]
    fn sanitize_export_filename_and_unique_save_block_traversal_and_executables() {
        assert_eq!(
            sanitize_export_filename("networkhelper-ca.pem").unwrap(),
            "networkhelper-ca.pem"
        );
        assert_eq!(
            sanitize_export_filename("core.log.1").unwrap(),
            "core.log.1"
        );
        assert!(sanitize_export_filename("../evil.txt").is_err());
        assert!(sanitize_export_filename(r"..\evil.txt").is_err());
        assert!(sanitize_export_filename("sub/file.txt").is_err());
        assert!(sanitize_export_filename("C:file.txt").is_err());
        assert!(sanitize_export_filename(".hidden.txt").is_err());
        assert!(sanitize_export_filename("file.txt.").is_err());
        assert!(sanitize_export_filename("CON.txt").is_err());
        assert!(sanitize_export_filename("payload.exe").is_err());
        assert!(sanitize_export_filename("payload.sh").is_err());
        assert!(sanitize_export_filename("evil\n.txt").is_err());

        let dir = temp_dir("export");
        let p1 = save_text_file_in_dir(&dir, "core.log", "first").unwrap();
        let p2 = save_text_file_in_dir(&dir, "core.log", "second").unwrap();
        let p3 = save_text_file_in_dir(&dir, "core.log.1", "rot1").unwrap();
        let p4 = save_text_file_in_dir(&dir, "core.log.1", "rot2").unwrap();
        assert_eq!(p1.file_name().unwrap(), "core.log");
        assert_eq!(p2.file_name().unwrap(), "core-1.log");
        assert_eq!(p3.file_name().unwrap(), "core.log.1");
        assert_eq!(p4.file_name().unwrap(), "core-1.log.1");
        assert_eq!(std::fs::read_to_string(&p1).unwrap(), "first");
        assert_eq!(std::fs::read_to_string(&p2).unwrap(), "second");
        assert_eq!(std::fs::read_to_string(&p4).unwrap(), "rot2");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_xdg_download_dir_expands_home_and_rejects_traversal() {
        let home = Path::new("/home/alice");
        let cfg = "# comment\nXDG_DOWNLOAD_DIR=\"$HOME/Downloads\"\n";
        assert_eq!(
            parse_xdg_download_dir(cfg, home),
            Some(PathBuf::from("/home/alice/Downloads"))
        );
        assert_eq!(
            parse_xdg_download_dir("XDG_DOWNLOAD_DIR=\"$HOME/../etc\"\n", home),
            None
        );
        assert_eq!(
            parse_xdg_download_dir("XDG_DOWNLOAD_DIR=\"relative/dl\"\n", home),
            None
        );
    }
}
