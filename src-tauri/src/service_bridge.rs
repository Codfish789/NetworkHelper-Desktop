use crate::core_client::{CoreClient, EndpointConfig};
use networkhelper_service_protocol::{
    default_service_data_dir, default_service_ipc_endpoint, CoreUpgradeRequest, CoreUpgradeResult,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Mutex;
use tracing::{info, warn};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureEngineReadyResult {
    pub ready: bool,
    pub mode: String,         // "service" | "sidecar" | "external" | "unavailable"
    pub action_taken: String, // "already_connected" | "connected_service" | "started_core_via_service" | "started_user_sidecar" | "service_access_denied" | "failed"
    pub service_reachable: bool,
    pub service_upgrade_needed: bool,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ServiceIpcError {
    AccessDenied(String),
    Other(String),
}

impl ServiceIpcError {
    fn into_string(self) -> String {
        match self {
            Self::AccessDenied(msg) | Self::Other(msg) => msg,
        }
    }
}

fn is_ipc_permission_denied_io_error(err: &std::io::Error) -> bool {
    if err.kind() == std::io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        const ERROR_ACCESS_DENIED: i32 = 5;
        if err.raw_os_error() == Some(ERROR_ACCESS_DENIED) {
            return true;
        }
    }
    #[cfg(unix)]
    {
        if matches!(err.raw_os_error(), Some(libc::EACCES) | Some(libc::EPERM)) {
            return true;
        }
    }
    false
}

fn format_service_access_denied_detail_for(os: &str, raw_err: &str) -> String {
    match os {
        "linux" => format!(
            "NetworkHelperService (networkhelper-service.service) is installed on this machine, but denied IPC access to the current user account. Re-install the package via sudo/pkexec as this user or run 'sudo /usr/libexec/networkhelper/networkhelper-service install --allowed-uid \"$(id -u)\"' to authorize access. ({})",
            raw_err
        ),
        "macos" => format!(
            "NetworkHelperService (org.networkhelper.service) is installed on this machine, but denied IPC access to the current user account. Run 'sudo \"/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service\" install --allowed-uid \"$(id -u)\"' to authorize access. ({})",
            raw_err
        ),
        _ => format!(
            "NetworkHelperService is installed on this machine, but denied IPC access to the current user account. Re-run the installer as this user or launch NetworkHelper Desktop as Administrator to authorize access. ({})",
            raw_err
        ),
    }
}

fn format_service_access_denied_detail(raw_err: &str) -> String {
    format_service_access_denied_detail_for(std::env::consts::OS, raw_err)
}

#[derive(Debug, Clone)]
struct CachedDigest {
    path: PathBuf,
    len: u64,
    modified: Option<SystemTime>,
    sha256: String,
}

#[cfg(target_os = "windows")]
struct WinJobGuard(windows_sys::Win32::Foundation::HANDLE);

#[cfg(target_os = "windows")]
unsafe impl Send for WinJobGuard {}

#[cfg(target_os = "windows")]
impl Drop for WinJobGuard {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

#[cfg(target_os = "windows")]
fn create_kill_on_close_job_object() -> Option<WinJobGuard> {
    use std::ptr::null;
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::JobObjects::{
        CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job == 0 {
            return None;
        }
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let ok = SetInformationJobObject(
            job,
            JobObjectExtendedLimitInformation,
            &info as *const _ as *const _,
            std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        );
        if ok == 0 {
            CloseHandle(job);
            return None;
        }
        Some(WinJobGuard(job))
    }
}

#[cfg(target_os = "windows")]
fn assign_handle_to_kill_on_close_job(raw_handle: *mut std::ffi::c_void) -> Option<WinJobGuard> {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;

    let proc_handle = raw_handle as HANDLE;
    if proc_handle == 0 {
        return None;
    }
    let job = create_kill_on_close_job_object()?;
    let assigned = unsafe { AssignProcessToJobObject(job.0, proc_handle) };
    if assigned == 0 {
        return None;
    }
    Some(job)
}

#[cfg(target_os = "macos")]
const MACOS_WATCHDOG_ARG: &str = "--internal-sidecar-watchdog";

#[cfg(target_os = "macos")]
struct MacosWatchdogGuard {
    child: Child,
    _pipe_write: std::os::unix::io::OwnedFd,
}

#[cfg(target_os = "macos")]
impl Drop for MacosWatchdogGuard {
    fn drop(&mut self) {
        // Kill and reap the watchdog BEFORE `_pipe_write` closes and before the parent reaps the
        // sidecar child so the watchdog never fires on clean shutdown or on a reused PID.
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[cfg(target_os = "macos")]
fn spawn_macos_sidecar_watchdog(child_pid: u32) -> Option<MacosWatchdogGuard> {
    use std::os::unix::io::{FromRawFd, OwnedFd};
    if child_pid <= 1 || child_pid > i32::MAX as u32 {
        return None;
    }
    let exe = std::env::current_exe().ok()?;
    let parent_pid = unsafe { libc::getpid() };
    let mut fds = [-1 as libc::c_int; 2];
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return None;
    }
    unsafe {
        libc::fcntl(fds[0], libc::F_SETFD, libc::FD_CLOEXEC);
        libc::fcntl(fds[1], libc::F_SETFD, libc::FD_CLOEXEC);
    }
    let read_fd = unsafe { OwnedFd::from_raw_fd(fds[0]) };
    let write_fd = unsafe { OwnedFd::from_raw_fd(fds[1]) };
    let child = Command::new(exe)
        .arg(MACOS_WATCHDOG_ARG)
        .arg(parent_pid.to_string())
        .arg(child_pid.to_string())
        .stdin(Stdio::from(read_fd))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    Some(MacosWatchdogGuard {
        child,
        _pipe_write: write_fd,
    })
}

/// Entry point invoked at the start of `main()` on macOS when the executable is spawned as an
/// internal parent-death watchdog (before AppKit/Tauri initialization, with no shell wrapper).
/// Uses `kqueue` (`EVFILT_PROC` `NOTE_EXIT`) and stdin pipe EOF to terminate the user sidecar
/// (`SIGTERM`, then `SIGKILL` after 1.5s) if Desktop exits unexpectedly (including `SIGKILL`).
#[cfg(target_os = "macos")]
pub fn maybe_run_macos_sidecar_watchdog() -> bool {
    let mut args = std::env::args_os();
    let _ = args.next();
    if args.next().as_deref() != Some(std::ffi::OsStr::new(MACOS_WATCHDOG_ARG)) {
        return false;
    }
    let parse_pid = |val: Option<std::ffi::OsString>| -> Option<libc::pid_t> {
        let s = val?.into_string().ok()?;
        let pid = s.parse::<i32>().ok()?;
        if pid > 1 {
            Some(pid as libc::pid_t)
        } else {
            None
        }
    };
    let (Some(parent_pid), Some(child_pid)) = (parse_pid(args.next()), parse_pid(args.next()))
    else {
        return true;
    };
    // Verify stdin is a pipe (passed by Desktop) and our parent matches (or already reparented to 1).
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(0, &mut st) } != 0 || (st.st_mode & libc::S_IFMT) != libc::S_IFIFO {
        return true;
    }
    let actual_ppid = unsafe { libc::getppid() };
    if actual_ppid != parent_pid && actual_ppid != 1 {
        return true;
    }
    let kq = unsafe { libc::kqueue() };
    if kq < 0 {
        return true;
    }
    let mk_ev = |ident: usize, filter: i16, fflags: u32| -> libc::kevent {
        let mut ev: libc::kevent = unsafe { std::mem::zeroed() };
        ev.ident = ident;
        ev.filter = filter;
        ev.flags = libc::EV_ADD | libc::EV_ONESHOT;
        ev.fflags = fflags;
        ev
    };
    let changes = [
        mk_ev(parent_pid as usize, libc::EVFILT_PROC, libc::NOTE_EXIT),
        mk_ev(child_pid as usize, libc::EVFILT_PROC, libc::NOTE_EXIT),
        mk_ev(0, libc::EVFILT_READ, 0),
    ];
    let mut out: libc::kevent = unsafe { std::mem::zeroed() };
    let mut registered = false;
    let parent_died = loop {
        if actual_ppid == 1 {
            break true;
        }
        let (chg_ptr, chg_len) = if !registered {
            registered = true;
            (changes.as_ptr(), changes.len() as libc::c_int)
        } else {
            (std::ptr::null(), 0)
        };
        let rc = unsafe { libc::kevent(kq, chg_ptr, chg_len, &mut out, 1, std::ptr::null()) };
        if rc < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::EINTR) {
                continue;
            }
            break false;
        }
        if rc == 0 {
            continue;
        }
        if out.filter == libc::EVFILT_PROC && out.ident == child_pid as usize {
            break false;
        }
        if out.filter == libc::EVFILT_PROC && out.ident == parent_pid as usize {
            break true;
        }
        if out.filter == libc::EVFILT_READ
            && out.ident == 0
            && ((out.flags & libc::EV_EOF) != 0 || out.data == 0)
        {
            break true;
        }
    };
    if parent_died {
        unsafe {
            libc::kill(child_pid, libc::SIGTERM);
        }
        let wait_child = [mk_ev(
            child_pid as usize,
            libc::EVFILT_PROC,
            libc::NOTE_EXIT,
        )];
        let timeout = libc::timespec {
            tv_sec: 1,
            tv_nsec: 500_000_000,
        };
        let mut child_out: libc::kevent = unsafe { std::mem::zeroed() };
        let rc = unsafe { libc::kevent(kq, wait_child.as_ptr(), 1, &mut child_out, 1, &timeout) };
        if rc == 0 {
            unsafe {
                libc::kill(child_pid, libc::SIGKILL);
            }
        }
    }
    unsafe {
        libc::close(kq);
    }
    true
}

#[cfg(unix)]
fn is_unix_root() -> bool {
    networkhelper_service_protocol::unix_hardening::is_root()
}

struct ManagedSidecar {
    child: Child,
    persistent: bool,
    #[cfg(target_os = "windows")]
    _job: Option<WinJobGuard>,
    #[cfg(target_os = "macos")]
    watchdog: Option<MacosWatchdogGuard>,
}

impl Drop for ManagedSidecar {
    fn drop(&mut self) {
        if self.persistent {
            // Detached persistent sidecar must survive Desktop exit/drop without being terminated.
            return;
        }
        #[cfg(target_os = "macos")]
        {
            self.watchdog.take();
        }
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

/// Manages OS-authenticated local IPC communication with `networkhelper-service`
/// (Named Pipe on Windows, Unix Domain Socket on Linux/macOS) as well as fallback User Sidecar launching.
#[derive(Clone)]
pub struct ServiceBridge {
    sidecar_child: Arc<Mutex<Option<ManagedSidecar>>>,
    engine_ready_mu: Arc<Mutex<()>>,
    core_digest_cache: Arc<std::sync::Mutex<Option<CachedDigest>>>,
}

impl ServiceBridge {
    pub fn new() -> Self {
        Self {
            sidecar_child: Arc::new(Mutex::new(None)),
            engine_ready_mu: Arc::new(Mutex::new(())),
            core_digest_cache: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    pub fn service_ipc_endpoint() -> String {
        default_service_ipc_endpoint()
    }

    pub fn bundled_version() -> String {
        env!("CARGO_PKG_VERSION").to_string()
    }

    /// Returns true on Linux when running inside an AppImage user FUSE mount (`APPIMAGE` set),
    /// where `pkexec` / root cannot traverse the mounted binary path (`EACCES`).
    #[allow(dead_code)]
    pub fn is_running_in_appimage() -> bool {
        #[cfg(target_os = "linux")]
        {
            is_appimage_env_value(std::env::var_os("APPIMAGE").as_deref())
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    async fn compute_cached_core_sha256(&self, path: &Path) -> Option<String> {
        let meta = std::fs::symlink_metadata(path).ok()?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return None;
        }
        let len = meta.len();
        let modified = meta.modified().ok();
        if let Ok(guard) = self.core_digest_cache.lock() {
            if let Some(ref cached) = *guard {
                if cached.path == path && cached.len == len && cached.modified == modified {
                    return Some(cached.sha256.clone());
                }
            }
        }
        let path_owned = path.to_path_buf();
        let digest = tokio::task::spawn_blocking(move || compute_file_sha256_hex(&path_owned))
            .await
            .ok()??;
        if let Ok(mut guard) = self.core_digest_cache.lock() {
            *guard = Some(CachedDigest {
                path: path.to_path_buf(),
                len,
                modified,
                sha256: digest.clone(),
            });
        }
        Some(digest)
    }

    /// Validates and converts the JSON body from `GET /service/v1/core/endpoint` into an
    /// `EndpointConfig`, strictly enforcing loopback-only `httpUrl` and local-only `ipcPath`
    /// so even a compromised/tampered response can never redirect Desktop to remote hosts.
    fn parse_service_core_endpoint_json(val: &Value) -> Option<EndpointConfig> {
        let raw_http = val
            .get("httpUrl")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim();
        let http_url = if raw_http.is_empty() {
            String::new()
        } else {
            match crate::core_client::validate_loopback_endpoint_url(raw_http) {
                Ok(origin) => origin,
                Err(err) => {
                    warn!(
                        error = %err,
                        "Rejecting non-loopback httpUrl returned by service IPC"
                    );
                    return None;
                }
            }
        };
        let ipc_path = match val
            .get("ipcPath")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(raw_ipc) => match crate::core_client::validate_ipc_path(raw_ipc) {
                Ok(p) => Some(p),
                Err(err) => {
                    warn!(
                        error = %err,
                        "Rejecting invalid ipcPath returned by service IPC"
                    );
                    return None;
                }
            },
            None => None,
        };
        if http_url.is_empty() && ipc_path.is_none() {
            return None;
        }
        Some(EndpointConfig {
            http_url,
            ipc_path,
            secret: val
                .get("secret")
                .and_then(|v| v.as_str())
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string()),
            mode: "service".to_string(),
        })
    }

    /// Queries the running SYSTEM service over OS-authenticated local IPC for Core's live endpoint
    /// (primary discovery path in Service Mode when `C:\ProgramData\...\core-endpoint.json` is admin-only).
    pub async fn query_service_core_endpoint() -> Option<EndpointConfig> {
        let ep_addr = Self::service_ipc_endpoint();
        let raw = tokio::time::timeout(
            Duration::from_secs(2),
            ipc_http_exchange(&ep_addr, "GET", "/service/v1/core/endpoint", &[]),
        )
        .await
        .ok()?
        .ok()?;
        if !(200..300).contains(&raw.status) {
            return None;
        }
        let val: Value = serde_json::from_str(&raw.body).ok()?;
        Self::parse_service_core_endpoint_json(&val)
    }

    /// Locates bundled companion binaries strictly relative to current_exe() in release builds.
    /// Development sibling workspace paths are enabled only under `cfg(debug_assertions)` when
    /// running unprivileged. When running as root on Unix, strictly confines search to root-owned
    /// system directories and rejects non-root or group/world-writable paths.
    pub fn locate_binary(base_name: &str) -> Option<PathBuf> {
        let exe_name = if cfg!(target_os = "windows") {
            format!("{}.exe", base_name)
        } else {
            base_name.to_string()
        };

        #[cfg(unix)]
        let unix_root = is_unix_root();
        #[cfg(not(unix))]
        let unix_root = false;

        let mut search: Vec<PathBuf> = Vec::new();
        #[cfg(unix)]
        if unix_root {
            search.push(networkhelper_service_protocol::default_install_bin_dir().join(&exe_name));
            #[cfg(target_os = "macos")]
            search.push(
                PathBuf::from("/Applications/NetworkHelper Desktop.app/Contents/MacOS")
                    .join(&exe_name),
            );
            #[cfg(not(target_os = "macos"))]
            {
                search.push(PathBuf::from("/usr/bin").join(&exe_name));
                search.push(PathBuf::from("/usr/lib/networkhelper-desktop").join(&exe_name));
            }
        }
        if let Ok(cur) = std::env::current_exe() {
            if let Some(dir) = cur.parent() {
                search.push(dir.join(&exe_name));
                search.push(dir.join("binaries").join(&exe_name));
                #[cfg(target_os = "macos")]
                {
                    // macOS .app bundle fallback: Contents/Resources/binaries/<exe>
                    search.push(
                        dir.join("..")
                            .join("Resources")
                            .join("binaries")
                            .join(&exe_name),
                    );
                }
                #[cfg(debug_assertions)]
                if !unix_root {
                    search.push(
                        dir.join("..")
                            .join("..")
                            .join("..")
                            .join("NetworkHelper-Core")
                            .join("bin")
                            .join(&exe_name),
                    );
                    search.push(dir.join("..").join("..").join(&exe_name));
                }
            }
        }
        #[cfg(debug_assertions)]
        if !unix_root {
            if let Ok(cwd) = std::env::current_dir() {
                search.push(
                    cwd.join("..")
                        .join("NetworkHelper-Core")
                        .join("bin")
                        .join(&exe_name),
                );
                search.push(cwd.join("target").join("release").join(&exe_name));
                search.push(cwd.join("target").join("debug").join(&exe_name));
            }
        }

        let _ = unix_root;
        for cand in search {
            if let Ok(meta) = std::fs::symlink_metadata(&cand) {
                if meta.file_type().is_symlink() {
                    continue;
                }
            }
            #[cfg(target_os = "windows")]
            if networkhelper_service_protocol::win_hardening::verify_no_reparse_ancestors(&cand)
                .is_err()
            {
                continue;
            }
            #[cfg(unix)]
            if unix_root
                && networkhelper_service_protocol::unix_hardening::verify_root_write_protected(
                    &cand,
                )
                .is_err()
            {
                continue;
            }
            if let Ok(canon) = cand.canonicalize() {
                #[cfg(unix)]
                if unix_root
                    && networkhelper_service_protocol::unix_hardening::verify_root_write_protected(
                        &canon,
                    )
                    .is_err()
                {
                    continue;
                }
                if canon.is_file() {
                    return Some(canon);
                }
            }
        }
        None
    }

    async fn service_request_detailed(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        timeout_secs: u64,
    ) -> Result<Value, ServiceIpcError> {
        let payload = match body {
            Some(v) => serde_json::to_vec(&v).map_err(|e| ServiceIpcError::Other(e.to_string()))?,
            None => Vec::new(),
        };
        let ep_addr = Self::service_ipc_endpoint();
        let raw_resp = tokio::time::timeout(
            Duration::from_secs(timeout_secs),
            ipc_http_exchange_detailed(&ep_addr, method, path, &[], &payload),
        )
        .await
        .map_err(|_| ServiceIpcError::Other("Service IPC request timed out".to_string()))??;

        if raw_resp.status == 401 || raw_resp.status == 403 {
            return Err(ServiceIpcError::AccessDenied(format!(
                "Service HTTP {}: {}",
                raw_resp.status, raw_resp.body
            )));
        }
        if !(200..300).contains(&raw_resp.status) {
            return Err(ServiceIpcError::Other(format!(
                "Service HTTP {}: {}",
                raw_resp.status, raw_resp.body
            )));
        }
        serde_json::from_str(&raw_resp.body).map_err(|e| ServiceIpcError::Other(e.to_string()))
    }

    async fn service_request(
        &self,
        method: &str,
        path: &str,
        body: Option<Value>,
        timeout_secs: u64,
    ) -> Result<Value, String> {
        self.service_request_detailed(method, path, body, timeout_secs)
            .await
            .map_err(ServiceIpcError::into_string)
    }

    fn is_system_service_active_or_pending() -> bool {
        #[cfg(target_os = "windows")]
        {
            const SERVICE_START_PENDING: u32 = 2;
            const SERVICE_RUNNING: u32 = 4;
            const SERVICE_CONTINUE_PENDING: u32 = 5;
            matches!(
                query_windows_service_state_scm(networkhelper_service_protocol::SERVICE_NAME),
                Some(SERVICE_START_PENDING | SERVICE_RUNNING | SERVICE_CONTINUE_PENDING)
            )
        }
        #[cfg(unix)]
        {
            if Path::new(&default_service_ipc_endpoint()).exists() {
                return true;
            }
            if let Some(core_ipc) = networkhelper_service_protocol::default_core_ipc_path() {
                if Path::new(&core_ipc).exists() {
                    return true;
                }
            }
            false
        }
        #[cfg(not(any(target_os = "windows", unix)))]
        {
            false
        }
    }

    async fn probe_service_status_with_startup_grace(&self) -> Result<Value, ServiceIpcError> {
        let first = self
            .service_request_detailed("GET", "/service/v1/status", None, 2)
            .await;
        match first {
            Ok(info) => Ok(info),
            Err(ServiceIpcError::AccessDenied(reason)) => {
                Err(ServiceIpcError::AccessDenied(reason))
            }
            Err(err) => {
                if !Self::is_system_service_active_or_pending() {
                    return Err(err);
                }
                let mut last_err = err;
                for _ in 0..16 {
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    match self
                        .service_request_detailed("GET", "/service/v1/status", None, 2)
                        .await
                    {
                        Ok(info) => return Ok(info),
                        Err(ServiceIpcError::AccessDenied(reason)) => {
                            return Err(ServiceIpcError::AccessDenied(reason));
                        }
                        Err(next_err) => {
                            last_err = next_err;
                            if !Self::is_system_service_active_or_pending() {
                                break;
                            }
                        }
                    }
                }
                Err(last_err)
            }
        }
    }

    /// Seamlessly ensures a working NetworkHelper-Core engine is connected and healthy:
    /// 1. If a manual endpoint override is active and healthy, keep using it.
    /// 2. Otherwise, prefer the built-in SYSTEM service over OS-authenticated local IPC FIRST
    ///    (connecting or starting Core via the service) so an unprivileged `%APPDATA%` Core never
    ///    shadows the privileged SYSTEM service after installation. While the system service is
    ///    reachable or starting up, never spawn a duplicate user-mode sidecar.
    /// 3. If the SYSTEM service is unavailable, reuse any already reachable user/external Core.
    /// 4. Cleanly fall back to launching the bundled sidecar (confined to `--mode service` against
    ///    non-reparse `ProgramData` / root-owned system dir if Desktop runs privileged).
    pub async fn ensure_engine_ready(
        &self,
        core_client: &CoreClient,
        persist_core: bool,
    ) -> EnsureEngineReadyResult {
        let _guard = self.engine_ready_mu.lock().await;
        let bundled_version = Self::bundled_version();
        let core_bin = Self::locate_binary("networkhelper-core");
        let bundled_core_sha256 = match core_bin.as_deref() {
            Some(p) => self.compute_cached_core_sha256(p).await,
            None => None,
        };

        let manual_override = core_client.is_manual_override().await;
        if manual_override {
            let ep = core_client.get_endpoint().await;
            if is_core_healthy(core_client, Duration::from_millis(1500)).await {
                info!(
                    desktop_version = %bundled_version,
                    mode = %ep.mode,
                    action = "already_connected",
                    persist_core,
                    manual_override = true,
                    "NetworkHelper Desktop engine ready"
                );
                return EnsureEngineReadyResult {
                    ready: true,
                    mode: ep.mode,
                    action_taken: "already_connected".to_string(),
                    service_reachable: false,
                    service_upgrade_needed: false,
                    detail: "Connected to configured NetworkHelper-Core endpoint".to_string(),
                };
            }
        }

        // 1. Prefer built-in SYSTEM service over OS-authenticated local IPC FIRST (when not manually overridden).
        let service_reachable = false;
        let service_upgrade_needed = false;
        if !manual_override {
            match self.probe_service_status_with_startup_grace().await {
                Ok(svc_info) => {
                    let service_upgrade_needed = detect_service_upgrade_needed(
                        Some(&svc_info),
                        &bundled_version,
                        bundled_core_sha256.as_deref(),
                    );
                    let core_running = svc_info
                        .get("coreRunning")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    let service_version = svc_info
                        .get("version")
                        .or_else(|| svc_info.get("serviceVersion"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown");
                    let core_version = svc_info
                        .get("coreVersion")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown");
                    if core_running {
                        self.poll_and_bind_service_core_endpoint(core_client).await;
                        if is_core_healthy(core_client, Duration::from_millis(1500)).await {
                            info!(
                                desktop_version = %bundled_version,
                                service_version = %service_version,
                                core_version = %core_version,
                                mode = "service",
                                action = "connected_service",
                                persist_core,
                                service_upgrade_needed,
                                "NetworkHelper Desktop engine ready"
                            );
                            return EnsureEngineReadyResult {
                                ready: true,
                                mode: "service".to_string(),
                                action_taken: "connected_service".to_string(),
                                service_reachable: true,
                                service_upgrade_needed,
                                detail: "Connected to built-in SYSTEM service".to_string(),
                            };
                        }
                    }

                    match self.start_core_via_service(core_client).await {
                        Ok(_) => {
                            for _ in 0..32 {
                                if is_core_healthy(core_client, Duration::from_millis(1000)).await {
                                    info!(
                                        desktop_version = %bundled_version,
                                        service_version = %service_version,
                                        core_version = %core_version,
                                        mode = "service",
                                        action = "started_core_via_service",
                                        persist_core,
                                        service_upgrade_needed,
                                        "NetworkHelper Desktop engine ready"
                                    );
                                    return EnsureEngineReadyResult {
                                        ready: true,
                                        mode: "service".to_string(),
                                        action_taken: "started_core_via_service".to_string(),
                                        service_reachable: true,
                                        service_upgrade_needed,
                                        detail:
                                            "Started NetworkHelper-Core via built-in SYSTEM service"
                                                .to_string(),
                                    };
                                }
                                if let Some(ep) = Self::query_service_core_endpoint().await {
                                    let _ = core_client.set_endpoint(ep, false).await;
                                }
                                tokio::time::sleep(Duration::from_millis(250)).await;
                            }
                            warn!(
                                "Built-in system service accepted start request, but authenticated /api/v1/info did not respond in time; skipping duplicate user sidecar"
                            );
                            return EnsureEngineReadyResult {
                                ready: false,
                                mode: "service".to_string(),
                                action_taken: "failed".to_string(),
                                service_reachable: true,
                                service_upgrade_needed,
                                detail: "NetworkHelperService started Core, but Core did not respond in time. Retry shortly or check service logs.".to_string(),
                            };
                        }
                        Err(err) => {
                            warn!(
                                error = %err,
                                "Built-in system service is reachable but could not start Core; skipping duplicate user sidecar"
                            );
                            return EnsureEngineReadyResult {
                                ready: false,
                                mode: "service".to_string(),
                                action_taken: "failed".to_string(),
                                service_reachable: true,
                                service_upgrade_needed,
                                detail: format!(
                                    "NetworkHelperService is reachable but could not start Core: {}",
                                    err
                                ),
                            };
                        }
                    }
                }
                Err(ServiceIpcError::AccessDenied(reason)) => {
                    warn!(
                        error = %reason,
                        "NetworkHelperService exists but denied IPC access to the current user; stopping bootstrap instead of falling into HTTP 401 loop"
                    );
                    return EnsureEngineReadyResult {
                        ready: false,
                        mode: "service".to_string(),
                        action_taken: "service_access_denied".to_string(),
                        service_reachable: false,
                        service_upgrade_needed: false,
                        detail: format_service_access_denied_detail(&reason),
                    };
                }
                Err(ServiceIpcError::Other(_)) => {}
            }
        }

        // 2. Fallback: check if a discovered user/external Core is already reachable.
        let ep = core_client.refresh_discovered_endpoint().await;
        if is_core_healthy(core_client, Duration::from_millis(1500)).await {
            info!(
                desktop_version = %bundled_version,
                mode = %ep.mode,
                action = "already_connected",
                persist_core,
                service_reachable,
                "NetworkHelper Desktop engine ready"
            );
            return EnsureEngineReadyResult {
                ready: true,
                mode: ep.mode,
                action_taken: "already_connected".to_string(),
                service_reachable,
                service_upgrade_needed,
                detail: "Connected to active NetworkHelper-Core engine".to_string(),
            };
        }

        // Do not spawn a duplicate user-mode sidecar if the system service is still starting up
        // or its IPC socket is actively present.
        if !manual_override && Self::is_system_service_active_or_pending() {
            warn!(
                "NetworkHelperService is active or starting up; refusing to spawn a duplicate user-mode sidecar"
            );
            return EnsureEngineReadyResult {
                ready: false,
                mode: "service".to_string(),
                action_taken: "failed".to_string(),
                service_reachable,
                service_upgrade_needed,
                detail: "NetworkHelperService is active or starting up; skipping duplicate user sidecar launch. Please retry shortly.".to_string(),
            };
        }

        // 3. Clean fallback to bundled sidecar (dev mode, AppImage, portable, macOS .app).
        match self
            .start_user_sidecar(core_client, None, persist_core)
            .await
        {
            Ok(msg) => {
                info!(
                    desktop_version = %bundled_version,
                    mode = "sidecar",
                    action = "started_user_sidecar",
                    persist_core,
                    service_reachable,
                    "NetworkHelper Desktop engine ready"
                );
                EnsureEngineReadyResult {
                    ready: true,
                    mode: "sidecar".to_string(),
                    action_taken: "started_user_sidecar".to_string(),
                    service_reachable,
                    service_upgrade_needed,
                    detail: msg,
                }
            }
            Err(err) => EnsureEngineReadyResult {
                ready: false,
                mode: "unavailable".to_string(),
                action_taken: "failed".to_string(),
                service_reachable,
                service_upgrade_needed,
                detail: err,
            },
        }
    }

    async fn poll_and_bind_service_core_endpoint(&self, core_client: &CoreClient) {
        for _ in 0..12 {
            if let Some(ep) = Self::query_service_core_endpoint().await {
                if core_client.set_endpoint(ep, false).await.is_ok() {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    /// Instructs the SYSTEM service to start its root-pinned `NetworkHelper-Core` binary and binds CoreClient.
    pub async fn start_core_via_service(&self, core_client: &CoreClient) -> Result<Value, String> {
        let info = self
            .service_request(
                "POST",
                "/service/v1/core/start",
                Some(serde_json::json!({})),
                10,
            )
            .await?;
        self.poll_and_bind_service_core_endpoint(core_client).await;
        Ok(info)
    }

    /// Queries `/service/v1/status` over OS-authenticated local IPC when running in Service Mode.
    /// Returns `None` when not in Service Mode (e.g. user/sidecar/manual mode) or when unreachable.
    pub async fn query_service_status(&self, core_client: &CoreClient) -> Option<Value> {
        if core_client.is_manual_override().await {
            return None;
        }
        let ep = core_client.get_endpoint().await;
        if !ep.mode.eq_ignore_ascii_case("service") {
            return None;
        }
        self.service_request("GET", "/service/v1/status", None, 2)
            .await
            .ok()
    }

    /// Calls `/service/v1/core/restart` in Service Mode, then re-binds `CoreClient` to the
    /// restarted Core endpoint and waits briefly for authenticated health readiness.
    pub async fn restart_core_via_service(
        &self,
        core_client: &CoreClient,
    ) -> Result<Value, String> {
        if core_client.is_manual_override().await {
            return Err("Restart Core is unavailable with a manual endpoint override".into());
        }
        let ep = core_client.get_endpoint().await;
        if !ep.mode.eq_ignore_ascii_case("service") {
            return Err("Restart Core is only available in background engine mode".into());
        }
        let _guard = self.engine_ready_mu.lock().await;
        let info = self
            .service_request(
                "POST",
                "/service/v1/core/restart",
                Some(serde_json::json!({})),
                15,
            )
            .await?;
        self.poll_and_bind_service_core_endpoint(core_client).await;
        for _ in 0..24 {
            if is_core_healthy(core_client, Duration::from_millis(1000)).await {
                break;
            }
            if let Some(next_ep) = Self::query_service_core_endpoint().await {
                let _ = core_client.set_endpoint(next_ep, false).await;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Ok(info)
    }

    /// Calls `POST /service/v1/core/upgrade` over OS-authenticated local IPC in Service Mode
    /// (passing ONLY optional `expectedVersion` — zero client-supplied URLs or binary paths!),
    /// then re-binds `CoreClient` and waits briefly for authenticated Core readiness.
    pub async fn upgrade_core_via_service(
        &self,
        core_client: &CoreClient,
        expected_version: Option<String>,
    ) -> Result<CoreUpgradeResult, String> {
        if core_client.is_manual_override().await {
            return Err(
                "One-click Core engine update is unavailable with a manual endpoint override. Update the remote Core instance directly."
                    .into(),
            );
        }
        let ep = core_client.get_endpoint().await;
        if !ep.mode.eq_ignore_ascii_case("service") {
            return Err(
                "In-place Core engine update requires the installed background engine. Please update NetworkHelper Desktop to install the latest engine."
                    .into(),
            );
        }
        let _guard = self.engine_ready_mu.lock().await;
        let payload = serde_json::to_value(CoreUpgradeRequest { expected_version })
            .map_err(|e| format!("encode core upgrade request: {}", e))?;
        let raw = self
            .service_request("POST", "/service/v1/core/upgrade", Some(payload), 180)
            .await?;
        let result: CoreUpgradeResult =
            serde_json::from_value(raw).map_err(|e| format!("parse core upgrade result: {}", e))?;

        self.poll_and_bind_service_core_endpoint(core_client).await;
        for _ in 0..24 {
            if is_core_healthy(core_client, Duration::from_millis(1000)).await {
                break;
            }
            if let Some(next_ep) = Self::query_service_core_endpoint().await {
                let _ = core_client.set_endpoint(next_ep, false).await;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        Ok(result)
    }

    /// Launches `networkhelper-core` in non-elevated User Sidecar Mode when SYSTEM service is not installed.
    /// When `persist_core` is true, spawns Core completely detached from Desktop's lifecycle (no Job Object
    /// kill-on-close, no Linux `PR_SET_PDEATHSIG`, no macOS watchdog, and `Stdio::null()` stderr to prevent
    /// `SIGPIPE` after Desktop exits or crashes) so acceleration and scheduled optimization keep running.
    /// In release builds, arbitrary WebView-supplied binary paths are strictly rejected.
    pub async fn start_user_sidecar(
        &self,
        core_client: &CoreClient,
        explicit_core_bin: Option<String>,
        persist_core: bool,
    ) -> Result<String, String> {
        #[cfg(unix)]
        if is_unix_root()
            && explicit_core_bin
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty())
        {
            return Err(
                "custom sidecar binary paths are disabled when running as root; a root-owned system binary is required"
                    .into(),
            );
        }

        // Guard against spawning a duplicate user sidecar if the system service just came online.
        if !core_client.is_manual_override().await {
            if let Some(svc_ep) = Self::query_service_core_endpoint().await {
                if core_client.set_endpoint(svc_ep, false).await.is_ok()
                    && is_core_healthy(core_client, Duration::from_millis(800)).await
                {
                    return Ok("Connected to active system service Core".into());
                }
            }
        }

        let bin = match explicit_core_bin.filter(|s| !s.trim().is_empty()) {
            Some(p) => {
                #[cfg(not(debug_assertions))]
                {
                    let _ = p;
                    return Err(
                        "custom sidecar binary paths are disabled in release builds; bundled networkhelper-core is required"
                            .into(),
                    );
                }
                #[cfg(debug_assertions)]
                {
                    let pb = PathBuf::from(p);
                    let meta = std::fs::symlink_metadata(&pb).map_err(|_| {
                        "explicit sidecar core binary must be an absolute existing file"
                    })?;
                    if !pb.is_absolute() || meta.file_type().is_symlink() || !meta.is_file() {
                        return Err(
                            "explicit sidecar core binary must be an absolute non-symlink file"
                                .into(),
                        );
                    }
                    pb
                }
            }
            None => Self::locate_binary("networkhelper-core")
                .ok_or_else(|| "networkhelper-core binary not found".to_string())?,
        };
        let already_running = {
            let mut guard = self.sidecar_child.lock().await;
            if let Some(ref mut managed) = *guard {
                if matches!(managed.child.try_wait(), Ok(None)) {
                    true
                } else {
                    *guard = None;
                    false
                }
            } else {
                false
            }
        };
        if already_running {
            core_client.refresh_discovered_endpoint().await;
            if is_core_healthy(core_client, Duration::from_millis(800)).await {
                return Ok("User sidecar already running".into());
            }
            warn!("Existing user sidecar is unresponsive to /api/v1/info; restarting it");
            let _ = self.stop_user_sidecar().await;
        }

        #[cfg(target_os = "windows")]
        let privileged = is_process_elevated();
        #[cfg(unix)]
        let privileged = is_unix_root();
        #[cfg(not(any(target_os = "windows", unix)))]
        let privileged = false;

        let sidecar_args = if privileged {
            let service_data_dir = default_service_data_dir();
            #[cfg(target_os = "windows")]
            verify_safe_elevated_data_dir(&service_data_dir)?;
            #[cfg(unix)]
            {
                networkhelper_service_protocol::unix_hardening::verify_root_write_protected(&bin)?;
                if service_data_dir.exists() {
                    networkhelper_service_protocol::unix_hardening::verify_root_write_protected(
                        &service_data_dir,
                    )?;
                }
            }
            warn!(
                data_dir = %service_data_dir.display(),
                "Desktop process is running privileged; confining fallback sidecar to --mode service against system data directory"
            );
            build_sidecar_args(true, Some(&service_data_dir))?
        } else {
            #[cfg(target_os = "windows")]
            {
                let fallback_override = detect_locked_appdata_fallback_dir();
                if let Some(ref fb) = fallback_override {
                    verify_safe_non_reparse_dir(fb)?;
                    warn!(
                        data_dir = %fb.display(),
                        "Detected unreadable Admin-locked files in %APPDATA%\\networkhelper-core; launching non-elevated user sidecar against isolated user data directory"
                    );
                    build_user_sidecar_args(Some(fb))?
                } else {
                    build_sidecar_args(false, None)?
                }
            }
            #[cfg(not(target_os = "windows"))]
            {
                build_sidecar_args(false, None)?
            }
        };

        let mut guard = self.sidecar_child.lock().await;
        #[cfg(target_os = "windows")]
        let _pinned_elevated_bin = if privileged {
            Some(verify_and_pin_elevated_sidecar_binary(&bin)?)
        } else {
            None
        };
        let mut cmd = Command::new(&bin);
        cmd.args(&sidecar_args)
            .stdin(Stdio::null())
            .stdout(Stdio::null());
        if persist_core {
            // Avoid piping stderr into Desktop so Core cannot receive SIGPIPE when Desktop closes/crashes;
            // Core writes persistent logs to its own rolling logs/core.log file.
            cmd.stderr(Stdio::null());
        } else {
            cmd.stderr(Stdio::piped());
        }
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            const DETACHED_PROCESS: u32 = 0x0000_0008;
            let flags = if persist_core {
                CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS
            } else {
                CREATE_NO_WINDOW
            };
            cmd.creation_flags(flags);
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::process::CommandExt;
            let parent_pid = unsafe { libc::getpid() };
            unsafe {
                cmd.pre_exec(move || {
                    if persist_core {
                        let _ = libc::setsid();
                    } else {
                        libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                        if libc::getppid() != parent_pid {
                            libc::_exit(1);
                        }
                    }
                    Ok(())
                });
            }
        }

        #[cfg(target_os = "macos")]
        {
            use std::os::unix::process::CommandExt;
            unsafe {
                cmd.pre_exec(move || {
                    if persist_core {
                        let _ = libc::setsid();
                    } else {
                        let _ = libc::setpgid(0, 0);
                    }
                    Ok(())
                });
            }
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn user sidecar {}: {}", bin.display(), e))?;
        #[cfg(target_os = "windows")]
        let job_guard = if persist_core {
            None
        } else {
            use std::os::windows::io::AsRawHandle;
            let guard = assign_handle_to_kill_on_close_job(child.as_raw_handle());
            if guard.is_none() {
                warn!("Failed to bind fallback sidecar to Windows KILL_ON_JOB_CLOSE Job Object");
            }
            guard
        };
        let pid = child.id();
        #[cfg(target_os = "macos")]
        let watchdog = if persist_core {
            None
        } else {
            let wd = spawn_macos_sidecar_watchdog(pid);
            if wd.is_none() {
                warn!("Failed to spawn macOS kqueue parent-death watchdog for fallback sidecar");
            }
            wd
        };
        let stderr_buf: Arc<std::sync::Mutex<String>> =
            Arc::new(std::sync::Mutex::new(String::new()));
        if let Some(mut stderr_pipe) = child.stderr.take() {
            let buf_clone = stderr_buf.clone();
            std::thread::spawn(move || {
                const MAX_STDERR_CAPTURE_BYTES: usize = 4096;
                let mut chunk = [0u8; 1024];
                loop {
                    match stderr_pipe.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if let Ok(mut b) = buf_clone.lock() {
                                if b.len() < MAX_STDERR_CAPTURE_BYTES {
                                    let remain = MAX_STDERR_CAPTURE_BYTES - b.len();
                                    let slice = &chunk[..n.min(remain)];
                                    b.push_str(&String::from_utf8_lossy(slice));
                                }
                            }
                        }
                    }
                }
            });
        }
        *guard = Some(ManagedSidecar {
            child,
            persistent: persist_core,
            #[cfg(target_os = "windows")]
            _job: job_guard,
            #[cfg(target_os = "macos")]
            watchdog,
        });
        drop(guard);

        let mut became_healthy = false;
        for _ in 0..16 {
            tokio::time::sleep(Duration::from_millis(250)).await;
            {
                let mut g = self.sidecar_child.lock().await;
                if let Some(ref mut managed) = *g {
                    if let Ok(Some(exit_status)) = managed.child.try_wait() {
                        *g = None;
                        // Give the background stderr reader thread a brief moment to flush final lines.
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        let captured = stderr_buf.lock().map(|s| s.clone()).unwrap_or_default();
                        return Err(format_sidecar_exit_detail(
                            pid,
                            &exit_status.to_string(),
                            &captured,
                        ));
                    }
                }
            }
            core_client.refresh_discovered_endpoint().await;
            if is_core_healthy(core_client, Duration::from_millis(800)).await {
                became_healthy = true;
                break;
            }
        }
        if !became_healthy {
            let _ = self.stop_user_sidecar().await;
            let captured = stderr_buf.lock().map(|s| s.clone()).unwrap_or_default();
            let detail = summarize_stderr_tail(&captured);
            if detail.is_empty() {
                return Err(format!(
                    "User sidecar (PID {}) did not pass /api/v1/info within startup timeout",
                    pid
                ));
            }
            return Err(format!(
                "User sidecar (PID {}) did not pass /api/v1/info within startup timeout: {}",
                pid, detail
            ));
        }
        info!(
            pid,
            persistent = persist_core,
            "Started NetworkHelper-Core in user sidecar mode"
        );
        if persist_core {
            Ok(format!("Started persistent user sidecar (PID {})", pid))
        } else {
            Ok(format!("Started user sidecar (PID {})", pid))
        }
    }

    /// Reconciles live sidecar lifecycle when the user toggles `persistCore` in Settings.
    /// If Desktop currently manages a non-persistent sidecar (bound to Desktop crash death via
    /// Job Object / PDEATHSIG / watchdog / stderr pipe) and the user enables `persistCore`,
    /// cleanly transitions it to a detached persistent Core process while preserving active
    /// scheduler runtime state. SYSTEM Service mode is already persistent and needs no restart.
    pub async fn reconcile_core_persistence(
        &self,
        core_client: &CoreClient,
        persist_core: bool,
    ) -> Result<(), String> {
        if !persist_core {
            return Ok(());
        }
        let needs_restart_into_detached = {
            let mut guard = self.sidecar_child.lock().await;
            match guard.as_mut() {
                Some(managed) => {
                    if matches!(managed.child.try_wait(), Ok(None)) {
                        !managed.persistent
                    } else {
                        *guard = None;
                        false
                    }
                }
                None => false,
            }
        };
        if !needs_restart_into_detached {
            return Ok(());
        }

        // Preserve manually started scheduler runtime state across the one-time detach restart.
        let sched_was_running = matches!(
            tokio::time::timeout(
                Duration::from_secs(1),
                core_client.request(reqwest::Method::GET, "/api/v1/scheduler/status", None),
            )
            .await,
            Ok(Ok(val)) if val.get("running").and_then(|v| v.as_bool()) == Some(true)
        );

        info!("Transitioning running user sidecar into detached persistent mode");
        let _ = self.stop_user_sidecar_graceful(core_client).await;
        self.start_user_sidecar(core_client, None, true).await?;

        if sched_was_running {
            let sched_running_now = matches!(
                tokio::time::timeout(
                    Duration::from_secs(1),
                    core_client.request(reqwest::Method::GET, "/api/v1/scheduler/status", None),
                )
                .await,
                Ok(Ok(val)) if val.get("running").and_then(|v| v.as_bool()) == Some(true)
            );
            if !sched_running_now {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    core_client.request(
                        reqwest::Method::POST,
                        "/api/v1/scheduler/start",
                        Some(serde_json::json!({})),
                    ),
                )
                .await;
            }
        }
        Ok(())
    }

    /// Handles Desktop exit/quit cleanly with respect to `persist_core`.
    /// - When `force_stop` is false and `persist_core` is true: detaches any tracked persistent
    ///   sidecar without terminating it so NetworkHelper-Core continues accelerating and running
    ///   scheduled optimization in the background.
    /// - Otherwise (`force_stop` for installer updates, or `persist_core == false`): gracefully
    ///   stops any owned sidecar OR any re-attached local loopback `mode == "user"` Core (never
    ///   shutting down `mode == "service"` SYSTEM services or remote manual endpoints).
    pub async fn handle_desktop_exit(
        &self,
        core_client: &CoreClient,
        persist_core: bool,
        force_stop: bool,
    ) -> Result<String, String> {
        if !force_stop && persist_core {
            let mut guard = self.sidecar_child.lock().await;
            if let Some(managed) = guard.take() {
                if managed.persistent {
                    let pid = managed.child.id();
                    drop(managed); // Drop is a no-op when persistent == true.
                    info!(
                        pid,
                        "Detached persistent NetworkHelper-Core on Desktop exit"
                    );
                    return Ok(format!(
                        "Left persistent user sidecar (PID {}) running",
                        pid
                    ));
                }
                // Restore non-persistent guard (edge case) so Drop doesn't unexpectedly kill if still needed.
                *guard = Some(managed);
            }
            return Ok("Left NetworkHelper-Core running in background".into());
        }

        let had_tracked = {
            let mut guard = self.sidecar_child.lock().await;
            if let Some(m) = guard.as_mut() {
                if matches!(m.child.try_wait(), Ok(None)) {
                    true
                } else {
                    *guard = None;
                    false
                }
            } else {
                false
            }
        };
        if had_tracked {
            return self.stop_user_sidecar_graceful(core_client).await;
        }

        // If Desktop re-attached to a previously persistent user-mode Core (not SYSTEM service and
        // not a manual remote override), shut it down gracefully when persist_core is disabled or
        // when exiting for an installer update.
        if !core_client.is_manual_override().await {
            let ep = core_client.get_endpoint().await;
            let is_local_http = ep.http_url.starts_with("http://127.0.0.1:")
                || ep.http_url.starts_with("http://[::1]:")
                || ep.http_url.starts_with("http://localhost:");
            if !ep.mode.eq_ignore_ascii_case("service")
                && (is_local_http || ep.http_url.trim().is_empty())
            {
                let is_user_mode_core = matches!(
                    tokio::time::timeout(
                        Duration::from_secs(1),
                        core_client.request(reqwest::Method::GET, "/api/v1/info", None),
                    )
                    .await,
                    Ok(Ok(info)) if info
                        .get("mode")
                        .and_then(|v| v.as_str())
                        .map(|m| m.eq_ignore_ascii_case("user"))
                        .unwrap_or(false)
                );
                if is_user_mode_core {
                    let _ = tokio::time::timeout(
                        Duration::from_secs(2),
                        core_client.request(
                            reqwest::Method::POST,
                            "/api/v1/shutdown",
                            Some(serde_json::json!({})),
                        ),
                    )
                    .await;
                    info!(
                        "Requested graceful shutdown of re-attached user-mode NetworkHelper-Core"
                    );
                    return Ok("Stopped re-attached user-mode Core".into());
                }
            }
        }
        Ok("User sidecar is not running".into())
    }

    pub async fn stop_user_sidecar(&self) -> Result<String, String> {
        let child_opt = {
            let mut guard = self.sidecar_child.lock().await;
            guard.take()
        };
        if let Some(mut managed) = child_opt {
            managed.persistent = false;
            let _ = tokio::task::spawn_blocking(move || {
                #[cfg(target_os = "macos")]
                managed.watchdog.take();
                if matches!(managed.child.try_wait(), Ok(None)) {
                    let _ = managed.child.kill();
                    let _ = managed.child.wait();
                }
                drop(managed);
            })
            .await;
            return Ok("Stopped user sidecar".into());
        }
        Ok("User sidecar is not running".into())
    }

    pub async fn stop_user_sidecar_graceful(
        &self,
        core_client: &CoreClient,
    ) -> Result<String, String> {
        let sidecar_pid = {
            let mut guard = self.sidecar_child.lock().await;
            match guard.as_mut() {
                Some(managed) => {
                    if matches!(managed.child.try_wait(), Ok(None)) {
                        Some(managed.child.id())
                    } else {
                        *guard = None;
                        None
                    }
                }
                None => None,
            }
        };
        let Some(expected_pid) = sidecar_pid else {
            return Ok("User sidecar is not running".into());
        };
        // Only send /api/v1/shutdown if core_client is targeting a loopback endpoint belonging
        // to OUR tracked sidecar PID (never shut down an unrelated SYSTEM or external Core!).
        let ep = core_client.get_endpoint().await;
        let is_local_http = ep.http_url.starts_with("http://127.0.0.1:")
            || ep.http_url.starts_with("http://[::1]:")
            || ep.http_url.starts_with("http://localhost:");
        if is_local_http || ep.http_url.trim().is_empty() {
            let pid_matches = match tokio::time::timeout(
                Duration::from_secs(1),
                core_client.request(reqwest::Method::GET, "/api/v1/info", None),
            )
            .await
            {
                Ok(Ok(info)) => {
                    info.get("pid").and_then(|v| v.as_u64()) == Some(expected_pid as u64)
                }
                _ => false,
            };
            if pid_matches {
                let _ = tokio::time::timeout(
                    Duration::from_secs(2),
                    core_client.request(
                        reqwest::Method::POST,
                        "/api/v1/shutdown",
                        Some(serde_json::json!({})),
                    ),
                )
                .await;
                // Wait up to 2s for clean exit before falling back to forced kill.
                for _ in 0..10 {
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    let mut guard = self.sidecar_child.lock().await;
                    if let Some(ref mut managed) = *guard {
                        if matches!(managed.child.try_wait(), Ok(Some(_))) {
                            *guard = None;
                            return Ok("Stopped user sidecar gracefully".into());
                        }
                    } else {
                        return Ok("Stopped user sidecar gracefully".into());
                    }
                }
            }
        }
        self.stop_user_sidecar().await
    }
}

async fn is_core_healthy(core_client: &CoreClient, timeout: Duration) -> bool {
    // Probe authenticated `GET /api/v1/info` (requiring HTTP 2xx) rather than unauthenticated
    // `/api/v1/healthz` so unauthorized endpoints (HTTP 401) never report `ready: true`.
    matches!(
        tokio::time::timeout(
            timeout,
            core_client.request(reqwest::Method::GET, "/api/v1/info", None),
        )
        .await,
        Ok(Ok(_))
    )
}

fn compute_file_sha256_hex(path: &Path) -> Option<String> {
    let mut file = std::fs::File::open(path).ok()?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 32 * 1024];
    loop {
        let n = file.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Some(hex::encode(hasher.finalize()))
}

#[allow(dead_code)]
pub fn is_appimage_env_value(val: Option<&std::ffi::OsStr>) -> bool {
    val.map(|v| !v.is_empty()).unwrap_or(false)
}

/// Detects whether a running SYSTEM service has version or pinned-Core SHA-256 drift relative
/// to the Desktop bundle's embedded `networkhelper-service` version and `networkhelper-core` digest.
pub fn detect_service_upgrade_needed(
    service_info: Option<&Value>,
    bundled_version: &str,
    bundled_core_sha256: Option<&str>,
) -> bool {
    let Some(info) = service_info else {
        return false;
    };
    let installed_version = info.get("version").and_then(|v| v.as_str()).unwrap_or("");
    if !bundled_version.is_empty() && installed_version != bundled_version {
        return true;
    }
    if let Some(bundled_sha) = bundled_core_sha256.filter(|s| !s.trim().is_empty()) {
        match info.get("coreSha256").and_then(|v| v.as_str()) {
            Some(installed_sha) if !installed_sha.trim().is_empty() => {
                if !installed_sha
                    .trim()
                    .eq_ignore_ascii_case(bundled_sha.trim())
                {
                    return true;
                }
            }
            _ => return true,
        }
    }
    false
}

const MAX_IPC_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

/// Extracts a concise, single-line summary from captured sidecar stderr output.
pub fn summarize_stderr_tail(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if lines.is_empty() {
        return String::new();
    }
    let start = lines.len().saturating_sub(2);
    let joined = lines[start..].join(" | ");
    if joined.len() > 360 {
        let mut end = 360;
        while end > 0 && !joined.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}...", &joined[..end])
    } else {
        joined
    }
}

/// Formats an early sidecar exit diagnostic, preserving stderr cause and appending an
/// actionable recovery hint when legacy Windows `%APPDATA%\networkhelper-core` files are
/// locked to Administrators-only ACLs from an earlier elevated run.
pub fn format_sidecar_exit_detail(pid: u32, status: &str, stderr: &str) -> String {
    let summary = summarize_stderr_tail(stderr);
    if summary.is_empty() {
        return format!(
            "User sidecar (PID {}) exited immediately with {}",
            pid, status
        );
    }
    let lower = summary.to_ascii_lowercase();
    let is_appdata_acl_lock = (lower.contains("access is denied")
        || lower.contains("permission denied"))
        && lower.contains("networkhelper-core");
    if is_appdata_acl_lock {
        if lower.contains("access is denied") || cfg!(target_os = "windows") {
            format!(
                "User sidecar (PID {}) exited immediately with {}: {} (Hint: existing files in %APPDATA%\\networkhelper-core are locked by an earlier Administrator run. Install via setup to use the SYSTEM service, or reset permissions on that folder.)",
                pid, status, summary
            )
        } else {
            format!(
                "User sidecar (PID {}) exited immediately with {}: {} (Hint: existing files in your networkhelper-core data directory are owned by another account such as root. Install the system service or fix directory ownership with chown.)",
                pid, status, summary
            )
        }
    } else {
        format!(
            "User sidecar (PID {}) exited immediately with {}: {}",
            pid, status, summary
        )
    }
}

/// Builds CLI arguments for launching non-elevated `networkhelper-core --mode user`,
/// optionally targeting an explicit verified per-user fallback data directory when legacy
/// `%APPDATA%\networkhelper-core` files are locked to Administrators-only ACLs.
#[allow(dead_code)]
pub fn build_user_sidecar_args(user_data_dir: Option<&Path>) -> Result<Vec<String>, String> {
    let Some(dir) = user_data_dir else {
        return Ok(vec!["serve".into(), "--mode".into(), "user".into()]);
    };
    let dir_str = dir.to_string_lossy();
    let trimmed = dir_str.trim();
    let is_win_abs = dir.is_absolute()
        || (trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && matches!(trimmed.as_bytes()[2], b'\\' | b'/'));
    let has_parent_dir = dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
        || trimmed.split(['\\', '/']).any(|seg| seg == "..");
    if trimmed.is_empty() || !is_win_abs || has_parent_dir {
        return Err(format!(
            "refusing unsafe user sidecar data directory '{}'",
            dir.display()
        ));
    }
    Ok(vec![
        "serve".into(),
        "--mode".into(),
        "user".into(),
        "--data-dir".into(),
        trimmed.to_string(),
    ])
}

/// Returns true if any critical Core data file inside `dir` exists but cannot be opened
/// due to `PermissionDenied` (e.g. legacy files written by an earlier elevated run).
#[allow(dead_code)]
pub fn has_unreadable_core_files(dir: &Path) -> bool {
    for name in ["config.yaml", "rules.yaml", "state.json"] {
        let candidate = dir.join(name);
        if let Err(err) = std::fs::File::open(&candidate) {
            if err.kind() == std::io::ErrorKind::PermissionDenied {
                return true;
            }
        }
    }
    false
}

#[cfg(target_os = "windows")]
fn detect_locked_appdata_fallback_dir() -> Option<PathBuf> {
    if std::env::var("NETWORKHELPER_DATA_DIR")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false)
    {
        return None;
    }
    let appdata = networkhelper_service_protocol::windows_roaming_app_data_dir()?;
    let default_user_dir = appdata.join("networkhelper-core");
    if has_unreadable_core_files(&default_user_dir) {
        Some(crate::logging::fallback_user_core_data_dir())
    } else {
        None
    }
}

/// Builds CLI arguments for spawning the fallback `networkhelper-core` sidecar.
/// On elevated Windows runs, NEVER spawns `--mode user` against Medium-IL-writable `%APPDATA%`;
/// instead confines Core to `--mode service --data-dir <ProgramData\NetworkHelper\core>`, failing closed
/// if no valid absolute non-traversal service data directory is provided.
pub fn build_sidecar_args(
    elevated_windows: bool,
    service_data_dir: Option<&Path>,
) -> Result<Vec<String>, String> {
    if !elevated_windows {
        return Ok(vec!["serve".into(), "--mode".into(), "user".into()]);
    }
    let dir = service_data_dir.ok_or_else(|| {
        "refusing elevated Windows sidecar without an explicit service data directory".to_string()
    })?;
    let dir_str = dir.to_string_lossy();
    let trimmed = dir_str.trim();
    let is_win_abs = dir.is_absolute()
        || (trimmed.len() >= 3
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':'
            && matches!(trimmed.as_bytes()[2], b'\\' | b'/'));
    let has_parent_dir = dir
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
        || trimmed.split(['\\', '/']).any(|seg| seg == "..");
    if trimmed.is_empty() || !is_win_abs || has_parent_dir {
        return Err(format!(
            "refusing unsafe elevated sidecar data directory '{}'",
            dir.display()
        ));
    }
    Ok(vec![
        "serve".into(),
        "--mode".into(),
        "service".into(),
        "--data-dir".into(),
        trimmed.to_string(),
    ])
}

/// Returns true when the current Windows process token is elevated (Administrator / High IL).
#[cfg(target_os = "windows")]
pub fn is_process_elevated() -> bool {
    networkhelper_service_protocol::win_hardening::is_process_elevated()
}

/// Prepares a dedicated per-user WebView2 user-data directory
/// (`C:\ProgramData\NetworkHelper-WebView\<user_sid>`) with non-reparse/non-hardlink
/// verification and AppContainer-compatible ACLs when Desktop is explicitly run elevated on Windows.
#[cfg(target_os = "windows")]
pub fn ensure_elevated_webview_dir(dir: &Path) -> Result<PathBuf, String> {
    networkhelper_service_protocol::win_hardening::ensure_elevated_webview_dir(dir)?;
    Ok(dir.to_path_buf())
}

/// When Desktop is explicitly launched elevated on Windows, creates and hardens a per-user
/// profile under `C:\ProgramData\NetworkHelper-WebView\<user_sid>` BEFORE creating the WebView2
/// window and exports `WEBVIEW2_USER_DATA_FOLDER` so elevated WebView2 NEVER loads Medium-IL
/// `%LOCALAPPDATA%` and distinct Admin accounts never collide on a shared profile directory.
#[cfg(target_os = "windows")]
pub fn prepare_elevated_webview_profile() -> Result<Option<PathBuf>, String> {
    if !is_process_elevated() {
        return Ok(None);
    }
    let dir = networkhelper_service_protocol::default_elevated_webview_profile_dir()?;
    let hardened = ensure_elevated_webview_dir(&dir)?;
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &hardened);
    info!(
        webview_data_dir = %hardened.display(),
        "Isolated elevated Windows WebView2 profile to per-user admin-private ProgramData directory"
    );
    Ok(Some(hardened))
}

/// Enforces full admin-private ProgramData hardening on `data_dir` before launching an elevated
/// fallback sidecar: local disk prefix check, non-reparse on every ancestor and target,
/// owner SID (`SY`/`BA`), protected `SY`/`BA` DACL (`D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`),
/// and rejection of NTFS hardlinks (`nNumberOfLinks > 1`) across the owned directory tree.
#[cfg(target_os = "windows")]
fn verify_safe_elevated_data_dir(data_dir: &Path) -> Result<(), String> {
    networkhelper_service_protocol::win_hardening::ensure_admin_private_dir(data_dir, true)
}

/// Non-elevated user-fallback check rejecting non-local prefixes, traversal, reparse points, and files.
#[cfg(target_os = "windows")]
fn verify_safe_non_reparse_dir(data_dir: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{
        GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileAttributesW, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
        INVALID_FILE_ATTRIBUTES,
    };

    networkhelper_service_protocol::win_hardening::validate_local_disk_path(data_dir)?;

    for (idx, anc) in data_dir.ancestors().enumerate() {
        if anc.parent().is_none() {
            break;
        }
        let wide: Vec<u16> = anc
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            let err = unsafe { GetLastError() };
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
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
                "refusing reparse point / junction in sidecar data-dir chain: {}",
                anc.display()
            ));
        }
        if idx == 0 && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0 {
            return Err(format!(
                "refusing non-directory at sidecar data-dir path: {}",
                anc.display()
            ));
        }
    }
    Ok(())
}

pub(crate) struct RawIpcResponse {
    pub(crate) status: u16,
    pub(crate) body: String,
}

pub(crate) async fn ipc_http_exchange(
    endpoint: &str,
    method: &str,
    path: &str,
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    ipc_http_exchange_with_headers(endpoint, method, path, &[], body).await
}

#[cfg(target_os = "windows")]
pub(crate) type LocalIpcStream = tokio::net::windows::named_pipe::NamedPipeClient;
#[cfg(unix)]
pub(crate) type LocalIpcStream = tokio::net::UnixStream;

/// Verifies an elevated Windows fallback sidecar executable before spawning:
/// - Local drive letter prefix (no UNC / device prefixes or `..`)
/// - Zero reparse points / junctions on ancestors or executable
/// - Non-hardlinked regular file (`nNumberOfLinks == 1`)
/// - Strict Administrator / SYSTEM write-protection on binary and ancestors
/// - Opens and returns a `FILE_SHARE_READ`-only handle so the binary cannot be modified,
///   renamed, or replaced between verification and `CreateProcessW`!
#[cfg(target_os = "windows")]
fn verify_and_pin_elevated_sidecar_binary(bin: &Path) -> Result<std::fs::File, String> {
    use networkhelper_service_protocol::win_hardening;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING,
    };

    win_hardening::validate_local_disk_path(bin)?;
    win_hardening::verify_no_reparse_ancestors(bin)?;
    let is_dir = win_hardening::verify_non_reparse_no_hardlink(bin)?;
    if is_dir {
        return Err(format!(
            "refusing directory as elevated sidecar binary: {}",
            bin.display()
        ));
    }
    win_hardening::verify_admin_write_protected(bin, true)?;

    let wide: Vec<u16> = bin
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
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
        return Err(format!(
            "pin elevated sidecar binary {} failed: {}",
            bin.display(),
            std::io::Error::last_os_error()
        ));
    }
    let file = unsafe { std::fs::File::from_raw_handle(raw as *mut std::ffi::c_void) };
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
        return Err(format!(
            "GetFileInformationByHandle({}) failed: {}",
            bin.display(),
            std::io::Error::last_os_error()
        ));
    }
    if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
        || info.nNumberOfLinks != 1
    {
        return Err(format!(
            "refusing reparse, directory, or hardlinked elevated sidecar binary {} (links={})",
            bin.display(),
            info.nNumberOfLinks
        ));
    }
    Ok(file)
}

#[cfg(target_os = "windows")]
const WINDOWS_IPC_CLIENT_ACCESS_MASK: u32 = 0x0012_019b;

#[cfg(any(target_os = "windows", test))]
fn is_privileged_pipe_owner_sid(sid: &str) -> bool {
    sid == "S-1-5-18" || sid == "S-1-5-32-544"
}

#[cfg(any(target_os = "windows", test))]
fn windows_endpoint_requires_privileged_peer_with_elevation(
    endpoint: &str,
    process_elevated: bool,
) -> bool {
    let trimmed = endpoint.trim();
    if trimmed.eq_ignore_ascii_case(r"\\.\pipe\networkhelper-service")
        || trimmed.eq_ignore_ascii_case(r"\\.\pipe\networkhelper-core")
    {
        return true;
    }
    #[cfg(target_os = "windows")]
    {
        if trimmed.eq_ignore_ascii_case(&default_service_ipc_endpoint()) {
            return true;
        }
        if networkhelper_service_protocol::default_core_ipc_path()
            .map(|p| trimmed.eq_ignore_ascii_case(&p))
            .unwrap_or(false)
        {
            return true;
        }
    }
    process_elevated
}

#[cfg(target_os = "windows")]
fn windows_endpoint_requires_privileged_peer(endpoint: &str) -> bool {
    windows_endpoint_requires_privileged_peer_with_elevation(endpoint, is_process_elevated())
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum WindowsPipeServerProcessProbe {
    Inspected {
        token_user_sid: String,
        token_owner_sid: Option<String>,
        is_elevated: bool,
        in_administrators_group: bool,
    },
    AccessDenied,
    Unavailable(u32),
}

#[cfg(target_os = "windows")]
unsafe fn sid_ptr_to_string(psid: *mut std::ffi::c_void) -> Option<String> {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
    use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;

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
    let s = String::from_utf16_lossy(std::slice::from_raw_parts(wide_ptr, len));
    LocalFree(wide_ptr as HLOCAL);
    Some(s)
}

#[cfg(target_os = "windows")]
fn probe_windows_pipe_server_process(server_pid: u32) -> WindowsPipeServerProcessProbe {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenElevation, TokenGroups, TokenOwner, TokenUser,
        SID_AND_ATTRIBUTES, TOKEN_ELEVATION, TOKEN_GROUPS, TOKEN_OWNER, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{
        OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    const SE_GROUP_ENABLED: u32 = 0x0000_0004;
    const SE_GROUP_USE_FOR_DENY_ONLY: u32 = 0x0000_0010;

    unsafe {
        let proc_handle: HANDLE = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, server_pid);
        if proc_handle == 0 || proc_handle == INVALID_HANDLE_VALUE {
            let err = GetLastError();
            return if err == ERROR_ACCESS_DENIED {
                WindowsPipeServerProcessProbe::AccessDenied
            } else {
                WindowsPipeServerProcessProbe::Unavailable(err)
            };
        }

        let mut token: HANDLE = INVALID_HANDLE_VALUE;
        let ok_tok = OpenProcessToken(proc_handle, TOKEN_QUERY, &mut token);
        let tok_err = if ok_tok == 0 { GetLastError() } else { 0 };
        CloseHandle(proc_handle);
        if ok_tok == 0 || token == 0 || token == INVALID_HANDLE_VALUE {
            return if tok_err == ERROR_ACCESS_DENIED {
                WindowsPipeServerProcessProbe::AccessDenied
            } else {
                WindowsPipeServerProcessProbe::Unavailable(tok_err)
            };
        }

        // 1. TokenUser SID
        let mut user_len = 0u32;
        GetTokenInformation(token, TokenUser, null_mut(), 0, &mut user_len);
        if (user_len as usize) < std::mem::size_of::<TOKEN_USER>() {
            let err = GetLastError();
            CloseHandle(token);
            return WindowsPipeServerProcessProbe::Unavailable(err);
        }
        let user_words = (user_len as usize).div_ceil(std::mem::size_of::<usize>());
        let mut user_buf = vec![0usize; user_words];
        let mut user_ret = 0u32;
        if GetTokenInformation(
            token,
            TokenUser,
            user_buf.as_mut_ptr() as *mut _,
            user_len,
            &mut user_ret,
        ) == 0
            || (user_ret as usize) < std::mem::size_of::<TOKEN_USER>()
        {
            let err = GetLastError();
            CloseHandle(token);
            return WindowsPipeServerProcessProbe::Unavailable(err);
        }
        let user = std::ptr::read_unaligned(user_buf.as_ptr() as *const TOKEN_USER);
        let Some(token_user_sid) = sid_ptr_to_string(user.User.Sid) else {
            CloseHandle(token);
            return WindowsPipeServerProcessProbe::Unavailable(0);
        };

        // 2. TokenElevation
        let mut elev = TOKEN_ELEVATION { TokenIsElevated: 0 };
        let mut elev_ret = 0u32;
        let is_elevated = GetTokenInformation(
            token,
            TokenElevation,
            &mut elev as *mut _ as *mut _,
            std::mem::size_of::<TOKEN_ELEVATION>() as u32,
            &mut elev_ret,
        ) != 0
            && elev.TokenIsElevated != 0;

        // 3. TokenOwner SID (optional)
        let mut owner_len = 0u32;
        GetTokenInformation(token, TokenOwner, null_mut(), 0, &mut owner_len);
        let token_owner_sid = if (owner_len as usize) >= std::mem::size_of::<TOKEN_OWNER>() {
            let owner_words = (owner_len as usize).div_ceil(std::mem::size_of::<usize>());
            let mut owner_buf = vec![0usize; owner_words];
            let mut owner_ret = 0u32;
            if GetTokenInformation(
                token,
                TokenOwner,
                owner_buf.as_mut_ptr() as *mut _,
                owner_len,
                &mut owner_ret,
            ) != 0
                && (owner_ret as usize) >= std::mem::size_of::<TOKEN_OWNER>()
            {
                let owner = std::ptr::read_unaligned(owner_buf.as_ptr() as *const TOKEN_OWNER);
                sid_ptr_to_string(owner.Owner)
            } else {
                None
            }
        } else {
            None
        };

        // 4. TokenGroups: check for enabled BUILTIN\Administrators (S-1-5-32-544)
        let mut in_administrators_group = false;
        let mut grp_len = 0u32;
        GetTokenInformation(token, TokenGroups, null_mut(), 0, &mut grp_len);
        if (grp_len as usize) >= std::mem::size_of::<u32>() {
            let grp_words = (grp_len as usize).div_ceil(std::mem::size_of::<usize>());
            let mut grp_buf = vec![0usize; grp_words];
            let mut grp_ret = 0u32;
            if GetTokenInformation(
                token,
                TokenGroups,
                grp_buf.as_mut_ptr() as *mut _,
                grp_len,
                &mut grp_ret,
            ) != 0
                && (grp_ret as usize) >= std::mem::size_of::<u32>()
            {
                let group_count = std::ptr::read_unaligned(grp_buf.as_ptr() as *const u32) as usize;
                let base_ptr = grp_buf.as_ptr() as *const TOKEN_GROUPS;
                let first_group_ptr =
                    std::ptr::addr_of!((*base_ptr).Groups) as *const SID_AND_ATTRIBUTES;
                let buf_end = (grp_buf.as_ptr() as usize) + (grp_ret as usize);
                for i in 0..group_count {
                    let entry_ptr = first_group_ptr.add(i);
                    if (entry_ptr as usize) + std::mem::size_of::<SID_AND_ATTRIBUTES>() > buf_end {
                        break;
                    }
                    let entry = std::ptr::read_unaligned(entry_ptr);
                    if (entry.Attributes & SE_GROUP_ENABLED) != 0
                        && (entry.Attributes & SE_GROUP_USE_FOR_DENY_ONLY) == 0
                        && sid_ptr_to_string(entry.Sid).as_deref() == Some("S-1-5-32-544")
                    {
                        in_administrators_group = true;
                        break;
                    }
                }
            }
        }

        CloseHandle(token);
        WindowsPipeServerProcessProbe::Inspected {
            token_user_sid,
            token_owner_sid,
            is_elevated,
            in_administrators_group,
        }
    }
}

#[cfg(target_os = "windows")]
fn query_windows_service_status_scm(
    service_name: &str,
) -> Option<windows_sys::Win32::System::Services::SERVICE_STATUS_PROCESS> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::System::Services::{
        CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_MANAGER_CONNECT,
        SC_STATUS_PROCESS_INFO, SERVICE_QUERY_STATUS, SERVICE_STATUS_PROCESS,
    };

    let wide_name: Vec<u16> = OsStr::new(service_name)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        let scm = OpenSCManagerW(null(), null(), SC_MANAGER_CONNECT);
        if scm == 0 {
            return None;
        }
        let svc = OpenServiceW(scm, wide_name.as_ptr(), SERVICE_QUERY_STATUS);
        if svc == 0 {
            CloseServiceHandle(scm);
            return None;
        }
        let mut status: SERVICE_STATUS_PROCESS = std::mem::zeroed();
        let mut needed: u32 = 0;
        let ok = QueryServiceStatusEx(
            svc,
            SC_STATUS_PROCESS_INFO,
            &mut status as *mut _ as *mut u8,
            std::mem::size_of::<SERVICE_STATUS_PROCESS>() as u32,
            &mut needed,
        );
        CloseServiceHandle(svc);
        CloseServiceHandle(scm);
        if ok != 0 {
            Some(status)
        } else {
            None
        }
    }
}

#[cfg(target_os = "windows")]
fn query_windows_service_pid_scm(service_name: &str) -> Option<u32> {
    let status = query_windows_service_status_scm(service_name)?;
    if status.dwProcessId != 0 {
        Some(status.dwProcessId)
    } else {
        None
    }
}

#[cfg(target_os = "windows")]
fn query_windows_service_state_scm(service_name: &str) -> Option<u32> {
    query_windows_service_status_scm(service_name).map(|s| s.dwCurrentState)
}

#[cfg(any(target_os = "windows", test))]
fn evaluate_windows_pipe_server_identity(
    endpoint: &str,
    server_pid: u32,
    owner_sid: &str,
    require_privileged: bool,
    current_user_sid: Option<&str>,
    process_probe: &WindowsPipeServerProcessProbe,
    scm_service_pid: Option<u32>,
) -> Result<(), String> {
    if server_pid == 0 {
        return Err(format!(
            "refusing Named Pipe server on {} with invalid PID 0",
            endpoint
        ));
    }
    let is_service_pipe = endpoint
        .trim()
        .eq_ignore_ascii_case(r"\\.\pipe\networkhelper-service");

    if require_privileged {
        if !is_privileged_pipe_owner_sid(owner_sid) {
            return Err(format!(
                "refusing untrusted Named Pipe server on {} owned by non-privileged SID {}",
                endpoint, owner_sid
            ));
        }
        match process_probe {
            WindowsPipeServerProcessProbe::Inspected {
                token_user_sid,
                token_owner_sid,
                is_elevated,
                in_administrators_group,
            } => {
                let token_privileged = token_user_sid == "S-1-5-18"
                    || (*is_elevated
                        && (*in_administrators_group
                            || token_owner_sid.as_deref() == Some("S-1-5-32-544")));
                if !token_privileged {
                    return Err(format!(
                        "refusing non-privileged Named Pipe server process pid={} (user={}, elevated={}) on {}",
                        server_pid, token_user_sid, is_elevated, endpoint
                    ));
                }
                if is_service_pipe {
                    if let Some(expected_pid) = scm_service_pid {
                        if expected_pid != server_pid {
                            return Err(format!(
                                "refusing Named Pipe server pid={} on {}: does not match NetworkHelperService SCM PID {}",
                                server_pid, endpoint, expected_pid
                            ));
                        }
                    }
                }
                Ok(())
            }
            WindowsPipeServerProcessProbe::AccessDenied => {
                if is_service_pipe {
                    if let Some(expected_pid) = scm_service_pid {
                        if expected_pid != server_pid {
                            return Err(format!(
                                "refusing Named Pipe server pid={} on {}: does not match NetworkHelperService SCM PID {}",
                                server_pid, endpoint, expected_pid
                            ));
                        }
                    }
                }
                Ok(())
            }
            WindowsPipeServerProcessProbe::Unavailable(code) => Err(format!(
                "unable to verify privileged Named Pipe server pid={} on {} (Win32 error {})",
                server_pid, endpoint, code
            )),
        }
    } else {
        let allowed_sid =
            |sid: &str| is_privileged_pipe_owner_sid(sid) || current_user_sid == Some(sid);
        if !allowed_sid(owner_sid) {
            return Err(format!(
                "refusing untrusted Named Pipe server on {} owned by foreign SID {}",
                endpoint, owner_sid
            ));
        }
        match process_probe {
            WindowsPipeServerProcessProbe::Inspected { token_user_sid, .. } => {
                if !allowed_sid(token_user_sid) {
                    return Err(format!(
                        "refusing untrusted Named Pipe server pid={} on {} running as foreign user SID {}",
                        server_pid, endpoint, token_user_sid
                    ));
                }
                Ok(())
            }
            WindowsPipeServerProcessProbe::AccessDenied => Ok(()),
            WindowsPipeServerProcessProbe::Unavailable(code) => Err(format!(
                "unable to verify Named Pipe server pid={} on {} (Win32 error {})",
                server_pid, endpoint, code
            )),
        }
    }
}

#[cfg(target_os = "windows")]
fn verify_windows_pipe_server_process(
    endpoint: &str,
    server_pid: u32,
    owner_sid: &str,
    require_privileged: bool,
) -> Result<(), String> {
    let probe = probe_windows_pipe_server_process(server_pid);
    let current_user_sid = networkhelper_service_protocol::win_hardening::current_user_sid_string();
    let scm_pid = if require_privileged
        && endpoint
            .trim()
            .eq_ignore_ascii_case(r"\\.\pipe\networkhelper-service")
    {
        query_windows_service_pid_scm(networkhelper_service_protocol::SERVICE_NAME)
    } else {
        None
    };
    evaluate_windows_pipe_server_identity(
        endpoint,
        server_pid,
        owner_sid,
        require_privileged,
        current_user_sid.as_deref(),
        &probe,
        scm_pid,
    )
}

#[cfg(target_os = "windows")]
fn query_windows_pipe_server_identity(
    handle: windows_sys::Win32::Foundation::HANDLE,
    endpoint: &str,
) -> Result<(u32, String), String> {
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HLOCAL};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, GetSecurityInfo, SE_KERNEL_OBJECT,
    };
    use windows_sys::Win32::Security::{OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;

    let mut server_pid: u32 = 0;
    if unsafe { GetNamedPipeServerProcessId(handle, &mut server_pid) } == 0 || server_pid == 0 {
        return Err(format!(
            "GetNamedPipeServerProcessId({}) failed: {}",
            endpoint,
            std::io::Error::last_os_error()
        ));
    }

    let mut owner_sid = null_mut();
    let mut sd: PSECURITY_DESCRIPTOR = null_mut();
    let rc = unsafe {
        GetSecurityInfo(
            handle,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION,
            &mut owner_sid,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut sd,
        )
    };
    if rc != ERROR_SUCCESS || sd.is_null() || owner_sid.is_null() {
        if !sd.is_null() {
            unsafe { LocalFree(sd as HLOCAL) };
        }
        return Err(format!(
            "GetSecurityInfo(OWNER, {}) failed with Win32 error {}",
            endpoint, rc
        ));
    }

    let owner_str = unsafe {
        let mut wide_ptr: *mut u16 = null_mut();
        let out = if ConvertSidToStringSidW(owner_sid, &mut wide_ptr) != 0 && !wide_ptr.is_null() {
            let mut len = 0usize;
            while *wide_ptr.add(len) != 0 {
                len += 1;
            }
            let s = String::from_utf16_lossy(std::slice::from_raw_parts(wide_ptr, len));
            LocalFree(wide_ptr as HLOCAL);
            Some(s)
        } else {
            None
        };
        LocalFree(sd as HLOCAL);
        out
    }
    .ok_or_else(|| format!("unable to decode Named Pipe owner SID on {}", endpoint))?;

    Ok((server_pid, owner_str))
}

#[cfg(target_os = "windows")]
fn open_windows_named_pipe_client_raw(
    endpoint: &str,
) -> Result<windows_sys::Win32::Foundation::HANDLE, std::io::Error> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
    };

    const SECURITY_SQOS_PRESENT: u32 = 0x0010_0000;
    const SECURITY_IDENTIFICATION: u32 = 0x0001_0000;

    let wide: Vec<u16> = OsStr::new(endpoint)
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    // Explicitly request 0x0012019b (omitting FILE_CREATE_PIPE_INSTANCE 0x4 while retaining
    // READ_CONTROL 0x20000 for GetSecurityInfo server-owner verification) so Medium-IL clients
    // connect cleanly to the hardened service pipe DACL without requesting GENERIC_WRITE.
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            WINDOWS_IPC_CLIENT_ACCESS_MASK,
            0,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION,
            0,
        )
    };
    if raw == 0 || raw == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error());
    }
    Ok(raw)
}

#[cfg(unix)]
fn unix_endpoint_requires_root_peer(endpoint: &str) -> bool {
    if endpoint == default_service_ipc_endpoint() {
        return true;
    }
    if networkhelper_service_protocol::default_core_ipc_path().as_deref() == Some(endpoint) {
        return true;
    }
    unsafe { libc::geteuid() == 0 }
}

#[cfg(any(target_os = "windows", unix))]
async fn connect_local_ipc_detailed(endpoint: &str) -> Result<LocalIpcStream, ServiceIpcError> {
    #[cfg(target_os = "windows")]
    {
        use tokio::net::windows::named_pipe::NamedPipeClient;
        use windows_sys::Win32::Foundation::CloseHandle;

        const ERROR_PIPE_BUSY: i32 = 231;
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            match open_windows_named_pipe_client_raw(endpoint) {
                Ok(raw_handle) => {
                    let (server_pid, owner_sid) =
                        match query_windows_pipe_server_identity(raw_handle, endpoint) {
                            Ok(id) => id,
                            Err(err) => {
                                unsafe { CloseHandle(raw_handle) };
                                return Err(ServiceIpcError::Other(err));
                            }
                        };
                    let require_privileged = windows_endpoint_requires_privileged_peer(endpoint);
                    if let Err(err) = verify_windows_pipe_server_process(
                        endpoint,
                        server_pid,
                        &owner_sid,
                        require_privileged,
                    ) {
                        unsafe { CloseHandle(raw_handle) };
                        return Err(ServiceIpcError::Other(err));
                    }
                    let client = unsafe {
                        NamedPipeClient::from_raw_handle(raw_handle as *mut std::ffi::c_void)
                    }
                    .map_err(|e| {
                        ServiceIpcError::Other(format!(
                            "attach Named Pipe client handle ({}): {}",
                            endpoint, e
                        ))
                    })?;
                    return Ok(client);
                }
                Err(e)
                    if e.raw_os_error() == Some(ERROR_PIPE_BUSY) && Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
                Err(e) => {
                    let msg = format!("IPC pipe unavailable ({}): {}", endpoint, e);
                    if is_ipc_permission_denied_io_error(&e) {
                        return Err(ServiceIpcError::AccessDenied(msg));
                    }
                    return Err(ServiceIpcError::Other(msg));
                }
            }
        }
    }
    #[cfg(unix)]
    {
        let _ = Instant::now();
        let stream = tokio::net::UnixStream::connect(endpoint)
            .await
            .map_err(|e| {
                let msg = format!("IPC socket unavailable ({}): {}", endpoint, e);
                if is_ipc_permission_denied_io_error(&e) {
                    ServiceIpcError::AccessDenied(msg)
                } else {
                    ServiceIpcError::Other(msg)
                }
            })?;
        let cred = stream.peer_cred().map_err(|e| {
            ServiceIpcError::Other(format!(
                "IPC peer_cred verification failed ({}): {}",
                endpoint, e
            ))
        })?;
        if unix_endpoint_requires_root_peer(endpoint) {
            if cred.uid() != 0 {
                return Err(ServiceIpcError::Other(format!(
                    "refusing untrusted non-root IPC peer uid={} on {}",
                    cred.uid(),
                    endpoint
                )));
            }
        } else {
            let my_uid = unsafe { libc::geteuid() };
            if cred.uid() != 0 && cred.uid() != my_uid {
                return Err(ServiceIpcError::Other(format!(
                    "refusing untrusted foreign-user IPC peer uid={} on {}",
                    cred.uid(),
                    endpoint
                )));
            }
        }
        Ok(stream)
    }
}

#[cfg(any(target_os = "windows", unix))]
pub(crate) async fn connect_local_ipc(endpoint: &str) -> Result<LocalIpcStream, String> {
    connect_local_ipc_detailed(endpoint)
        .await
        .map_err(ServiceIpcError::into_string)
}

async fn ipc_http_exchange_detailed(
    endpoint: &str,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<RawIpcResponse, ServiceIpcError> {
    #[cfg(any(target_os = "windows", unix))]
    {
        let stream = connect_local_ipc_detailed(endpoint).await?;
        http1_over_stream(stream, method, path, extra_headers, body)
            .await
            .map_err(ServiceIpcError::Other)
    }
    #[cfg(not(any(target_os = "windows", unix)))]
    {
        let _ = (endpoint, method, path, extra_headers, body);
        Err(ServiceIpcError::Other("IPC unsupported on this OS".into()))
    }
}

pub(crate) async fn ipc_http_exchange_with_headers(
    endpoint: &str,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    ipc_http_exchange_detailed(endpoint, method, path, extra_headers, body)
        .await
        .map_err(ServiceIpcError::into_string)
}

fn build_http1_ipc_request(
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<String, String> {
    if method.is_empty()
        || method
            .chars()
            .any(|c| !c.is_ascii() || c.is_whitespace() || c.is_control() || c == '\0')
    {
        return Err("invalid IPC request method".into());
    }
    if !path.starts_with('/')
        || path
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\0')
    {
        return Err("invalid IPC request path".into());
    }
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nAccept: application/json\r\n"
    );
    for (k, v) in extra_headers {
        if k.is_empty()
            || k.chars().any(|c| {
                !c.is_ascii() || c.is_whitespace() || c == ':' || c.is_control() || c == '\0'
            })
        {
            return Err("invalid IPC request header name".into());
        }
        if v.chars().any(|c| c.is_control() || c == '\0') {
            return Err("invalid IPC request header value".into());
        }
        req.push_str(&format!("{}: {}\r\n", k, v));
    }
    if !body.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    req.push_str("\r\n");
    Ok(req)
}

async fn http1_over_stream<S: AsyncRead + AsyncWrite + Unpin>(
    mut stream: S,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: &[u8],
) -> Result<RawIpcResponse, String> {
    let req = build_http1_ipc_request(method, path, extra_headers, body)?;

    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| format!("IPC write header: {}", e))?;
    if !body.is_empty() {
        stream
            .write_all(body)
            .await
            .map_err(|e| format!("IPC write body: {}", e))?;
    }
    stream
        .flush()
        .await
        .map_err(|e| format!("IPC flush: {}", e))?;

    let mut raw = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| format!("IPC read: {}", e))?;
        if n == 0 {
            break;
        }
        if raw.len() + n > MAX_IPC_RESPONSE_BYTES {
            return Err("IPC response exceeded 16 MiB limit".into());
        }
        raw.extend_from_slice(&chunk[..n]);
    }
    parse_http1_response(&raw)
}

fn parse_http1_response(raw: &[u8]) -> Result<RawIpcResponse, String> {
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "malformed Service IPC HTTP response".to_string())?;
    let head = String::from_utf8_lossy(&raw[..sep]);
    let status_line = head.lines().next().unwrap_or("");
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| format!("invalid HTTP status line: {}", status_line))?;

    let mut is_chunked = false;
    let mut content_length: Option<usize> = None;
    for l in head.lines().skip(1) {
        if let Some((k, v)) = l.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                is_chunked = true;
            } else if key == "content-length" {
                content_length = val.parse::<usize>().ok();
            }
        }
    }
    let body_bytes = &raw[sep + 4..];
    let decoded = if is_chunked {
        networkhelper_service_protocol::http_util::decode_chunked(
            body_bytes,
            MAX_IPC_RESPONSE_BYTES,
        )?
    } else if let Some(expected) = content_length {
        if body_bytes.len() < expected {
            return Err("truncated IPC HTTP response body".into());
        }
        body_bytes[..expected].to_vec()
    } else {
        body_bytes.to_vec()
    };
    Ok(RawIpcResponse {
        status,
        body: String::from_utf8_lossy(&decoded).to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_http1_and_rejects_truncated_chunked_ipc_responses() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}";
        let parsed = parse_http1_response(raw).unwrap();
        assert_eq!(parsed.status, 200);
        assert_eq!(parsed.body, "{\"ok\":true}");
        assert!(parse_http1_response(&raw[..raw.len() - 1]).is_err());

        let no_length = b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nready";
        assert_eq!(parse_http1_response(no_length).unwrap().body, "ready");

        let chunked =
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
        let parsed2 = parse_http1_response(chunked).unwrap();
        assert_eq!(parsed2.body, "{\"a\":1}");

        // Missing terminating 0 chunk must fail cleanly
        let truncated = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n";
        assert!(parse_http1_response(truncated).is_err());
    }

    #[test]
    fn detects_service_version_and_core_sha256_drift() {
        let same_sha = "a".repeat(64);
        let other_sha = "b".repeat(64);
        let info = serde_json::json!({
            "version": "1.2.0",
            "coreSha256": same_sha,
        });
        assert!(!detect_service_upgrade_needed(
            Some(&info),
            "1.2.0",
            Some(&same_sha)
        ));
        // Version drift triggers upgrade
        assert!(detect_service_upgrade_needed(
            Some(&info),
            "1.3.0",
            Some(&same_sha)
        ));
        // Core binary SHA-256 drift triggers upgrade
        assert!(detect_service_upgrade_needed(
            Some(&info),
            "1.2.0",
            Some(&other_sha)
        ));
        // Missing installed SHA when bundled SHA is known triggers upgrade
        let missing_sha_info = serde_json::json!({ "version": "1.2.0" });
        assert!(detect_service_upgrade_needed(
            Some(&missing_sha_info),
            "1.2.0",
            Some(&same_sha)
        ));
        // Unreachable service never reports upgrade needed
        assert!(!detect_service_upgrade_needed(
            None,
            "1.2.0",
            Some(&same_sha)
        ));
    }

    #[test]
    fn detects_appimage_env_cleanly() {
        assert!(!is_appimage_env_value(None));
        assert!(!is_appimage_env_value(Some(std::ffi::OsStr::new(""))));
        assert!(is_appimage_env_value(Some(std::ffi::OsStr::new(
            "/tmp/NetworkHelper.AppImage"
        ))));
    }

    #[test]
    fn build_sidecar_args_confines_elevated_windows_to_service_mode() {
        assert_eq!(
            build_sidecar_args(false, None).unwrap(),
            vec!["serve", "--mode", "user"]
        );

        let elevated_args =
            build_sidecar_args(true, Some(Path::new(r"C:\ProgramData\NetworkHelper\core")))
                .unwrap();
        assert_eq!(
            elevated_args,
            vec![
                "serve",
                "--mode",
                "service",
                "--data-dir",
                r"C:\ProgramData\NetworkHelper\core"
            ]
        );
        // Never allow elevated sidecar without a valid absolute non-traversal service data dir.
        assert!(build_sidecar_args(true, None).is_err());
        assert!(build_sidecar_args(true, Some(Path::new("relative/core"))).is_err());
        assert!(
            build_sidecar_args(true, Some(Path::new(r"C:\ProgramData\..\Users\victim"))).is_err()
        );
    }

    #[test]
    fn format_sidecar_exit_detail_surfaces_stderr_and_acl_recovery_hint() {
        assert_eq!(
            format_sidecar_exit_detail(3948, "exit code: 1", ""),
            "User sidecar (PID 3948) exited immediately with exit code: 1"
        );
        let acl_msg = format_sidecar_exit_detail(
            3948,
            "exit code: 1",
            "invalid config.yaml: open C:\\Users\\Alice\\AppData\\Roaming\\networkhelper-core\\config.yaml: Access is denied.\n",
        );
        assert!(acl_msg.contains("Access is denied."));
        assert!(acl_msg.contains("%APPDATA%\\networkhelper-core"));

        let generic = format_sidecar_exit_detail(
            42,
            "exit code: 1",
            "line1\nline2\nlisten control HTTP 127.0.0.1:35566: bind: address already in use\n",
        );
        assert!(generic.contains("address already in use"));
        assert!(!generic.contains("Hint:"));
    }

    #[test]
    fn build_user_sidecar_args_supports_verified_fallback_dir_and_rejects_traversal() {
        assert_eq!(
            build_user_sidecar_args(None).unwrap(),
            vec!["serve", "--mode", "user"]
        );
        assert_eq!(
            build_user_sidecar_args(Some(Path::new(
                r"C:\Users\Alice\AppData\Local\NetworkHelper Desktop\core-data"
            )))
            .unwrap(),
            vec![
                "serve",
                "--mode",
                "user",
                "--data-dir",
                r"C:\Users\Alice\AppData\Local\NetworkHelper Desktop\core-data"
            ]
        );
        assert!(build_user_sidecar_args(Some(Path::new("relative/core-data"))).is_err());
        assert!(build_user_sidecar_args(Some(Path::new(r"C:\Users\..\evil"))).is_err());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn elevated_webview_and_sidecar_dir_helpers_reject_unc_traversal_and_hardlinks() {
        assert!(ensure_elevated_webview_dir(Path::new(r"\\attacker\share\webview")).is_err());
        assert!(ensure_elevated_webview_dir(Path::new(r"C:\ProgramData\..\Evil")).is_err());
        assert!(verify_safe_elevated_data_dir(Path::new(r"\\attacker\share\core")).is_err());

        let root =
            std::env::temp_dir().join(format!("nh-desktop-elev-hardlink-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let core_dir = root.join("NetworkHelper").join("core");
        std::fs::create_dir_all(&core_dir).unwrap();
        let outside = root.join("outside.yaml");
        std::fs::write(&outside, "bad").unwrap();
        let linked = core_dir.join("config.yaml");
        if std::fs::hard_link(&outside, &linked).is_ok() {
            let err = verify_safe_elevated_data_dir(&core_dir).unwrap_err();
            assert!(err.contains("hardlinked"), "unexpected err: {}", err);
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn kill_on_close_job_object_sets_extended_limit_flag() {
        use windows_sys::Win32::System::JobObjects::{
            JobObjectExtendedLimitInformation, QueryInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        let job = create_kill_on_close_job_object().expect("create job object");
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
        let mut ret_len = 0u32;
        let ok = unsafe {
            QueryInformationJobObject(
                job.0,
                JobObjectExtendedLimitInformation,
                &mut info as *mut _ as *mut _,
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                &mut ret_len,
            )
        };
        assert_ne!(ok, 0);
        assert_ne!(
            info.BasicLimitInformation.LimitFlags & JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            0
        );
    }

    #[test]
    fn distinguishes_ipc_permission_denied_from_not_found() {
        let denied_kind = std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied");
        let not_found = std::io::Error::new(std::io::ErrorKind::NotFound, "missing");
        assert!(is_ipc_permission_denied_io_error(&denied_kind));
        assert!(!is_ipc_permission_denied_io_error(&not_found));

        #[cfg(target_os = "windows")]
        {
            assert!(is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(5)
            ));
            assert!(!is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(2)
            ));
        }
        #[cfg(unix)]
        {
            assert!(is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(libc::EACCES)
            ));
            assert!(!is_ipc_permission_denied_io_error(
                &std::io::Error::from_raw_os_error(libc::ENOENT)
            ));
        }

        let msg = format_service_access_denied_detail("os error 5");
        assert!(msg.contains("NetworkHelperService"));
        assert!(msg.contains("os error 5"));

        let win_msg = format_service_access_denied_detail_for("windows", "os error 5");
        assert!(win_msg.contains("Administrator"));
        assert!(!win_msg.contains("sudo"));

        let linux_msg = format_service_access_denied_detail_for("linux", "EACCES");
        assert!(linux_msg.contains("networkhelper-service.service"));
        assert!(linux_msg.contains("sudo"));
        assert!(!linux_msg.contains("Administrator"));

        let mac_msg = format_service_access_denied_detail_for("macos", "EACCES");
        assert!(mac_msg.contains("org.networkhelper.service"));
        assert!(mac_msg.contains("sudo"));
        assert!(!mac_msg.contains("Administrator"));
    }

    #[tokio::test]
    async fn is_core_healthy_requires_authenticated_info_2xx_and_rejects_401() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut sock, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 2048];
                let n = sock.read(&mut buf).await.unwrap();
                let req = String::from_utf8_lossy(&buf[..n]);
                assert!(
                    req.starts_with("GET /api/v1/info HTTP/1.1"),
                    "expected authenticated /api/v1/info probe, got: {}",
                    req
                );
                let resp = if req
                    .to_ascii_lowercase()
                    .contains("authorization: bearer good-control-secret-0123456789ab")
                {
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 19\r\n\r\n{\"version\":\"1.4.3\"}"
                } else {
                    "HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 52\r\n\r\n{\"error\":{\"code\":\"UNAUTHORIZED\",\"message\":\"denied\"}}"
                };
                sock.write_all(resp.as_bytes()).await.unwrap();
                let _ = sock.shutdown().await;
            }
        });

        let client = CoreClient::new();
        client
            .set_endpoint(
                EndpointConfig {
                    http_url: format!("http://{}", addr),
                    ipc_path: None,
                    secret: None,
                    mode: "service".into(),
                },
                true,
            )
            .await
            .unwrap();
        assert!(
            !is_core_healthy(&client, Duration::from_secs(2)).await,
            "401 on /api/v1/info must NOT report healthy"
        );

        client
            .set_endpoint(
                EndpointConfig {
                    http_url: format!("http://{}", addr),
                    ipc_path: None,
                    secret: Some("good-control-secret-0123456789ab".into()),
                    mode: "service".into(),
                },
                true,
            )
            .await
            .unwrap();
        assert!(
            is_core_healthy(&client, Duration::from_secs(2)).await,
            "200 with valid Bearer secret on /api/v1/info must report healthy"
        );

        server.await.unwrap();
    }

    #[test]
    fn parse_service_core_endpoint_json_enforces_loopback_http_and_local_ipc() {
        assert!(
            ServiceBridge::parse_service_core_endpoint_json(&serde_json::json!({
                "httpUrl": "https://attacker.example.com:35566",
                "secret": "stolen-secret"
            }))
            .is_none(),
            "remote https:// returned via service IPC must be rejected"
        );
        assert!(
            ServiceBridge::parse_service_core_endpoint_json(&serde_json::json!({
                "httpUrl": "http://127.0.0.1:35566",
                "ipcPath": r"\\attacker.local\pipe\networkhelper-core"
            }))
            .is_none(),
            "remote UNC ipcPath returned via service IPC must be rejected"
        );
        let ok = ServiceBridge::parse_service_core_endpoint_json(&serde_json::json!({
            "httpUrl": "http://127.0.0.1:35566/",
            "secret": "local-secret-0123456789abcdef"
        }))
        .expect("loopback service endpoint must be accepted");
        assert_eq!(ok.http_url, "http://127.0.0.1:35566");
        assert_eq!(ok.mode, "service");

        assert!(is_privileged_pipe_owner_sid("S-1-5-18"));
        assert!(is_privileged_pipe_owner_sid("S-1-5-32-544"));
        assert!(!is_privileged_pipe_owner_sid(
            "S-1-5-21-3623811015-3361044348-30300820-1001"
        ));
        assert!(!is_privileged_pipe_owner_sid("S-1-1-0"));
    }

    #[cfg(target_os = "windows")]
    #[tokio::test]
    async fn windows_named_pipe_client_verifies_server_owner_and_connects_without_create_instance()
    {
        use std::ffi::OsStr;
        use std::os::windows::ffi::OsStrExt;
        use std::ptr::null_mut;
        use tokio::net::windows::named_pipe::ServerOptions;
        use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, HLOCAL};
        use windows_sys::Win32::Security::Authorization::{
            ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
        };
        use windows_sys::Win32::Security::{PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES};

        let user_sid = networkhelper_service_protocol::win_hardening::current_user_sid_string()
            .expect("current user SID");
        let pipe_name = format!(r"\\.\pipe\networkhelper-pipe-verify-{}", std::process::id());
        let sddl = format!(
            "D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x0012019b;;;{})S:(ML;;NWNR;;;ME)",
            user_sid
        );
        let wide_sddl: Vec<u16> = OsStr::new(&sddl)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let mut sd: PSECURITY_DESCRIPTOR = null_mut();
        assert_ne!(
            unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    wide_sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut sd,
                    null_mut(),
                )
            },
            0
        );
        let mut sa = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: sd,
            bInheritHandle: 0,
        };
        let mut opts = ServerOptions::new();
        opts.first_pipe_instance(true).reject_remote_clients(true);
        let _server = unsafe {
            opts.create_with_security_attributes_raw(
                &pipe_name,
                &mut sa as *mut SECURITY_ATTRIBUTES as *mut std::ffi::c_void,
            )
        }
        .expect("create test named pipe with 0x0012019b SDDL");
        unsafe { LocalFree(sd as HLOCAL) };

        // Client MUST connect using 0x0012019b (no FILE_CREATE_PIPE_INSTANCE) and read server PID + owner SID.
        let raw = open_windows_named_pipe_client_raw(&pipe_name)
            .expect("client open with 0x0012019b must succeed");
        let (server_pid, owner_sid) = query_windows_pipe_server_identity(raw, &pipe_name)
            .expect("query pipe server identity");
        unsafe { CloseHandle(raw) };
        assert_eq!(server_pid, std::process::id());
        assert!(owner_sid.starts_with("S-1-"));

        // Non-elevated user holding only 0x0012019b MUST be blocked by Windows from creating
        // a competing second instance of the same named pipe (proving FILE_CREATE_PIPE_INSTANCE is absent!).
        if !is_process_elevated() {
            let mut opts_squat = ServerOptions::new();
            opts_squat
                .first_pipe_instance(false)
                .reject_remote_clients(true);
            let squat_err = opts_squat
                .create(&pipe_name)
                .expect_err("0x0012019b DACL must block non-privileged FILE_CREATE_PIPE_INSTANCE");
            assert_eq!(
                squat_err.kind(),
                std::io::ErrorKind::PermissionDenied,
                "expected PermissionDenied when attempting competing pipe instance, got {:?}",
                squat_err
            );
        }
        drop(_server);

        // Non-service user-sidecar pipe owned by the current user MUST be accepted when non-elevated
        // (and when elevated, requires a privileged server owner + elevated admin/SYSTEM token).
        let pipe_name_2 = format!(
            r"\\.\pipe\networkhelper-pipe-verify2-{}",
            std::process::id()
        );
        let mut opts2 = ServerOptions::new();
        opts2.first_pipe_instance(true).reject_remote_clients(true);
        let _server2 = opts2.create(&pipe_name_2).expect("second test pipe");
        let connect_res = connect_local_ipc_detailed(&pipe_name_2).await;
        if !is_process_elevated() || is_privileged_pipe_owner_sid(&owner_sid) {
            assert!(
                connect_res.is_ok(),
                "same-user sidecar pipe (elevated={}, owner={}) should be accepted: {:?}",
                is_process_elevated(),
                owner_sid,
                connect_res
            );
        } else {
            let err =
                connect_res.expect_err("unprivileged pipe owner must be rejected when elevated");
            assert!(
                err.into_string().contains("non-privileged SID"),
                "expected untrusted pipe owner error"
            );
        }
        drop(_server2);

        // Live server-process check: privileged requirement MUST reject the current non-elevated user process!
        if !is_process_elevated() {
            let err = verify_windows_pipe_server_process(
                r"\\.\pipe\networkhelper-service",
                std::process::id(),
                "S-1-5-32-544",
                true,
            )
            .expect_err("non-elevated process must fail privileged server process verification");
            assert!(
                err.contains("non-privileged Named Pipe server process"),
                "unexpected error: {}",
                err
            );
        }
    }

    #[test]
    fn windows_pipe_endpoint_and_server_process_identity_policy_enforces_privilege_and_scm_pid() {
        // Privileged endpoint classification (case-insensitive service/core pipes + elevated client)
        assert!(windows_endpoint_requires_privileged_peer_with_elevation(
            r"\\.\pipe\networkhelper-service",
            false
        ));
        assert!(windows_endpoint_requires_privileged_peer_with_elevation(
            r"\\.\PIPE\NetworkHelper-Service",
            false
        ));
        assert!(windows_endpoint_requires_privileged_peer_with_elevation(
            r"\\.\pipe\networkhelper-core",
            false
        ));
        assert!(windows_endpoint_requires_privileged_peer_with_elevation(
            r"\\.\pipe\NETWORKHELPER-CORE",
            false
        ));
        assert!(!windows_endpoint_requires_privileged_peer_with_elevation(
            r"\\.\pipe\networkhelper-core-user-1234",
            false
        ));
        assert!(windows_endpoint_requires_privileged_peer_with_elevation(
            r"\\.\pipe\networkhelper-core-user-1234",
            true
        ));

        let alice = "S-1-5-21-1000-2000-3000-1001";
        let bob = "S-1-5-21-1000-2000-3000-1002";

        // 1. Privileged pipe: accepts SYSTEM and elevated Administrators, rejects non-elevated spoofer even if owner is BA.
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-service",
            4242,
            "S-1-5-18",
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::Inspected {
                token_user_sid: "S-1-5-18".into(),
                token_owner_sid: Some("S-1-5-18".into()),
                is_elevated: true,
                in_administrators_group: true,
            },
            Some(4242),
        )
        .is_ok());

        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-core",
            5151,
            "S-1-5-32-544",
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::Inspected {
                token_user_sid: alice.into(),
                token_owner_sid: Some("S-1-5-32-544".into()),
                is_elevated: true,
                in_administrators_group: true,
            },
            None,
        )
        .is_ok());

        // Non-elevated spoofer must be rejected immediately when OpenProcess succeeds!
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-service",
            7777,
            "S-1-5-32-544",
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::Inspected {
                token_user_sid: alice.into(),
                token_owner_sid: Some(alice.into()),
                is_elevated: false,
                in_administrators_group: false,
            },
            None,
        )
        .is_err());

        // Non-privileged owner SID must fail closed on privileged pipes.
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-service",
            4242,
            alice,
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::AccessDenied,
            Some(4242),
        )
        .is_err());

        // AccessDenied (non-elevated client -> SYSTEM service) succeeds when owner is SY/BA and SCM PID matches (or SCM unavailable).
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-service",
            4242,
            "S-1-5-18",
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::AccessDenied,
            Some(4242),
        )
        .is_ok());
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-service",
            4242,
            "S-1-5-18",
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::AccessDenied,
            None,
        )
        .is_ok());
        // Mismatched SCM PID on networkhelper-service MUST be rejected!
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-service",
            9999,
            "S-1-5-18",
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::AccessDenied,
            Some(4242),
        )
        .is_err());
        // Unexpected OpenProcess error fails closed.
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-core",
            4242,
            "S-1-5-18",
            true,
            Some(alice),
            &WindowsPipeServerProcessProbe::Unavailable(87),
            None,
        )
        .is_err());

        // 2. Non-privileged user sidecar pipe: allows same user or SY/BA, rejects foreign user owner or process.
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-core-user-1",
            3131,
            alice,
            false,
            Some(alice),
            &WindowsPipeServerProcessProbe::Inspected {
                token_user_sid: alice.into(),
                token_owner_sid: Some(alice.into()),
                is_elevated: false,
                in_administrators_group: false,
            },
            None,
        )
        .is_ok());
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-core-user-1",
            3131,
            bob,
            false,
            Some(alice),
            &WindowsPipeServerProcessProbe::Inspected {
                token_user_sid: bob.into(),
                token_owner_sid: Some(bob.into()),
                is_elevated: false,
                in_administrators_group: false,
            },
            None,
        )
        .is_err());
        assert!(evaluate_windows_pipe_server_identity(
            r"\\.\pipe\networkhelper-core-user-1",
            3131,
            alice,
            false,
            Some(alice),
            &WindowsPipeServerProcessProbe::Inspected {
                token_user_sid: bob.into(),
                token_owner_sid: Some(bob.into()),
                is_elevated: false,
                in_administrators_group: false,
            },
            None,
        )
        .is_err());
    }

    #[test]
    fn build_http1_ipc_request_rejects_smuggling_whitespace_control_and_nul_chars() {
        assert!(build_http1_ipc_request(
            "GET",
            "/api/v1/info",
            &[("Authorization", "Bearer valid-token-123")],
            b""
        )
        .is_ok());
        assert!(build_http1_ipc_request("GET /evil", "/api/v1/info", &[], b"").is_err());
        assert!(build_http1_ipc_request("GET\0", "/api/v1/info", &[], b"").is_err());
        assert!(build_http1_ipc_request("", "/api/v1/info", &[], b"").is_err());
        assert!(build_http1_ipc_request("GET", "/api/v1/info HTTP/1.1", &[], b"").is_err());
        assert!(build_http1_ipc_request("GET", "/api/v1/info\r\nX-Injected: 1", &[], b"").is_err());
        assert!(build_http1_ipc_request("GET", "/api/v1/info\0", &[], b"").is_err());
        assert!(build_http1_ipc_request("GET", "relative/path", &[], b"").is_err());
        assert!(
            build_http1_ipc_request("GET", "/api/v1/info", &[("Bad:Name", "ok")], b"").is_err()
        );
        assert!(
            build_http1_ipc_request("GET", "/api/v1/info", &[("Bad Name", "ok")], b"").is_err()
        );
        assert!(build_http1_ipc_request(
            "GET",
            "/api/v1/info",
            &[("Authorization", "Bearer abc\0def")],
            b""
        )
        .is_err());
        assert!(build_http1_ipc_request(
            "GET",
            "/api/v1/info",
            &[("Authorization", "Bearer abc\r\nInjected: 1")],
            b""
        )
        .is_err());
        assert!(
            build_http1_ipc_request("GET", "/api/v1/info", &[("X-Test", "val\x1b[31m")], b"")
                .is_err()
        );
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn verify_and_pin_elevated_sidecar_binary_rejects_unc_hardlinks_and_unprivileged_files() {
        assert!(verify_and_pin_elevated_sidecar_binary(Path::new(
            r"\\attacker\share\networkhelper-core.exe"
        ))
        .is_err());

        let root =
            std::env::temp_dir().join(format!("nh-desktop-elev-bin-verify-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        let bin = root.join("networkhelper-core.exe");
        std::fs::write(&bin, b"fake-exe").unwrap();
        // A regular file under %TEMP% is user-owned/writable and MUST fail strict admin verification.
        assert!(verify_and_pin_elevated_sidecar_binary(&bin).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn handle_desktop_exit_honors_persist_core_and_protects_service_mode() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let shutdown_hits = Arc::new(AtomicUsize::new(0));
        let info_mode = Arc::new(std::sync::Mutex::new("user".to_string()));

        let hits_srv = shutdown_hits.clone();
        let mode_srv = info_mode.clone();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let Ok(n) = sock.read(&mut buf).await else {
                    continue;
                };
                if n == 0 {
                    continue;
                }
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.starts_with("POST /api/v1/shutdown ") {
                    hits_srv.fetch_add(1, Ordering::SeqCst);
                    r#"{"ok":true}"#.to_string()
                } else {
                    let m = mode_srv.lock().unwrap().clone();
                    format!(r#"{{"version":"1.5.1","mode":"{}"}}"#, m)
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let svc = ServiceBridge::new();
        let client = CoreClient::new();
        client
            .set_endpoint(
                EndpointConfig {
                    http_url: format!("http://{}", addr),
                    ipc_path: None,
                    secret: None,
                    mode: "user".into(),
                },
                false,
            )
            .await
            .unwrap();

        // 1. persist_core = true, force_stop = false -> MUST NOT shut down Core.
        let _ = svc.handle_desktop_exit(&client, true, false).await.unwrap();
        assert_eq!(shutdown_hits.load(Ordering::SeqCst), 0);

        // 2. persist_core = false, force_stop = false, mode = "user" -> MUST gracefully shut down re-attached user Core.
        let _ = svc
            .handle_desktop_exit(&client, false, false)
            .await
            .unwrap();
        assert_eq!(shutdown_hits.load(Ordering::SeqCst), 1);

        // 3. persist_core = true, force_stop = true (installer update) -> MUST shut down user Core.
        let _ = svc.handle_desktop_exit(&client, true, true).await.unwrap();
        assert_eq!(shutdown_hits.load(Ordering::SeqCst), 2);

        // 4. mode = "service" -> MUST NEVER shut down SYSTEM service Core even when persist_core = false or force_stop = true.
        *info_mode.lock().unwrap() = "service".to_string();
        client
            .set_endpoint(
                EndpointConfig {
                    http_url: format!("http://{}", addr),
                    ipc_path: None,
                    secret: None,
                    mode: "service".into(),
                },
                false,
            )
            .await
            .unwrap();
        let _ = svc.handle_desktop_exit(&client, false, true).await.unwrap();
        assert_eq!(shutdown_hits.load(Ordering::SeqCst), 2);

        server.abort();
    }

    #[tokio::test]
    async fn query_service_status_and_restart_core_guard_non_service_modes() {
        let svc = ServiceBridge::new();
        let client = CoreClient::new();

        // User mode: query_service_status returns None and restart_core_via_service rejects cleanly.
        client
            .set_endpoint(
                EndpointConfig {
                    http_url: "http://127.0.0.1:35566".into(),
                    ipc_path: None,
                    secret: None,
                    mode: "user".into(),
                },
                false,
            )
            .await
            .unwrap();
        assert!(svc.query_service_status(&client).await.is_none());
        assert!(svc.restart_core_via_service(&client).await.is_err());

        // Manual override even if labeled "service" is also refused cleanly.
        client
            .set_endpoint(
                EndpointConfig {
                    http_url: "http://127.0.0.1:35566".into(),
                    ipc_path: None,
                    secret: None,
                    mode: "service".into(),
                },
                true,
            )
            .await
            .unwrap();
        assert!(svc.query_service_status(&client).await.is_none());
        assert!(svc.restart_core_via_service(&client).await.is_err());
    }
}
