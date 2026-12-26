use crate::supervisor::CoreSupervisor;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use networkhelper_service_protocol::{
    default_service_ipc_endpoint, CoreStartRequest, CoreUpgradeRequest, ServiceErrorBody,
};
use std::collections::VecDeque;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{watch, OwnedSemaphorePermit};
use tracing::{info, warn};

const MAX_IPC_CONCURRENT_CONNECTIONS: usize = 32;
const IPC_CONNECTION_READ_TIMEOUT: Duration = Duration::from_secs(15);
const LIFECYCLE_BURST_MAX: usize = 6;
const LIFECYCLE_BURST_WINDOW: Duration = Duration::from_secs(10);
#[cfg(unix)]
const UNAUTH_LOG_WINDOW: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LifecycleReject {
    InFlight,
    RateLimited,
}

struct LifecycleActionGuard {
    in_flight: Arc<AtomicBool>,
}

impl Drop for LifecycleActionGuard {
    fn drop(&mut self) {
        self.in_flight.store(false, Ordering::Release);
    }
}

/// Guards `/service/v1/core/{start,stop,restart}` against both concurrent overlap (409 Conflict)
/// and rapid burst storms (429 Too Many Requests).
struct LifecycleActionLimiter {
    in_flight: Arc<AtomicBool>,
    recent: std::sync::Mutex<VecDeque<Instant>>,
    max_burst: usize,
    window: Duration,
}

impl LifecycleActionLimiter {
    fn new(max_burst: usize, window: Duration) -> Self {
        Self {
            in_flight: Arc::new(AtomicBool::new(false)),
            recent: std::sync::Mutex::new(VecDeque::new()),
            max_burst,
            window,
        }
    }

    fn try_acquire(&self) -> Result<LifecycleActionGuard, LifecycleReject> {
        self.try_acquire_at(Instant::now())
    }

    fn try_acquire_at(&self, now: Instant) -> Result<LifecycleActionGuard, LifecycleReject> {
        if self
            .in_flight
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Err(LifecycleReject::InFlight);
        }
        let guard = LifecycleActionGuard {
            in_flight: Arc::clone(&self.in_flight),
        };
        let mut recent = self
            .recent
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while let Some(&front) = recent.front() {
            if now.saturating_duration_since(front) >= self.window {
                recent.pop_front();
            } else {
                break;
            }
        }
        if recent.len() >= self.max_burst {
            return Err(LifecycleReject::RateLimited);
        }
        recent.push_back(now);
        Ok(guard)
    }
}

fn lifecycle_reject_response(rej: LifecycleReject) -> Response {
    match rej {
        LifecycleReject::InFlight => (
            StatusCode::CONFLICT,
            Json(ServiceErrorBody {
                code: "CORE_ACTION_IN_FLIGHT".into(),
                message: "another Core lifecycle action is already in progress".into(),
            }),
        )
            .into_response(),
        LifecycleReject::RateLimited => (
            StatusCode::TOO_MANY_REQUESTS,
            [(header::RETRY_AFTER, HeaderValue::from_static("2"))],
            Json(ServiceErrorBody {
                code: "CORE_ACTION_RATE_LIMITED".into(),
                message: "too many Core lifecycle requests; please retry shortly".into(),
            }),
        )
            .into_response(),
    }
}

/// Rate-limits repeated warning logs (e.g. unauthorized Unix IPC peers in a shared primary group)
/// and reports the count of suppressed events when the next window opens.
#[cfg(any(unix, test))]
#[derive(Debug)]
struct LogRateLimiter {
    window: Duration,
    last_emitted: Option<Instant>,
    suppressed: u64,
}

#[cfg(any(unix, test))]
impl LogRateLimiter {
    fn new(window: Duration) -> Self {
        Self {
            window,
            last_emitted: None,
            suppressed: 0,
        }
    }

    fn check_at(&mut self, now: Instant) -> Option<u64> {
        match self.last_emitted {
            Some(prev) if now.saturating_duration_since(prev) < self.window => {
                self.suppressed = self.suppressed.saturating_add(1);
                None
            }
            _ => {
                self.last_emitted = Some(now);
                Some(std::mem::take(&mut self.suppressed))
            }
        }
    }

    #[cfg(unix)]
    fn check(&mut self) -> Option<u64> {
        self.check_at(Instant::now())
    }
}

#[cfg(any(target_os = "windows", test))]
fn should_use_first_pipe_instance(has_current: bool, active_connections: usize) -> bool {
    !has_current && active_connections == 0
}

/// Wraps an accepted local IPC stream to hold a bounded concurrency semaphore permit,
/// track live active connection count, and enforce a strict read deadline (blocking Slowloris).
pub struct TrackedIpcStream<T> {
    inner: T,
    _permit: OwnedSemaphorePermit,
    active_connections: Arc<AtomicUsize>,
    read_deadline: Pin<Box<tokio::time::Sleep>>,
    timed_out: bool,
}

impl<T: Unpin> Unpin for TrackedIpcStream<T> {}

impl<T> TrackedIpcStream<T> {
    fn new(
        inner: T,
        permit: OwnedSemaphorePermit,
        active_connections: Arc<AtomicUsize>,
        read_timeout: Duration,
    ) -> Self {
        active_connections.fetch_add(1, Ordering::AcqRel);
        Self {
            inner,
            _permit: permit,
            active_connections,
            read_deadline: Box::pin(tokio::time::sleep(read_timeout)),
            timed_out: false,
        }
    }
}

impl<T> Drop for TrackedIpcStream<T> {
    fn drop(&mut self) {
        self.active_connections.fetch_sub(1, Ordering::AcqRel);
    }
}

impl<T: AsyncRead + Unpin> AsyncRead for TrackedIpcStream<T> {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        let this = self.get_mut();
        match Pin::new(&mut this.inner).poll_read(cx, buf) {
            Poll::Ready(res) => Poll::Ready(res),
            Poll::Pending => {
                if this.timed_out || this.read_deadline.as_mut().poll(cx).is_ready() {
                    this.timed_out = true;
                    Poll::Ready(Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        "IPC request read timed out",
                    )))
                } else {
                    Poll::Pending
                }
            }
        }
    }
}

impl<T: AsyncWrite + Unpin> AsyncWrite for TrackedIpcStream<T> {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().inner).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().inner).poll_shutdown(cx)
    }
}

#[derive(Clone)]
struct ApiState {
    supervisor: CoreSupervisor,
    lifecycle_limiter: Arc<LifecycleActionLimiter>,
}

async fn ipc_security_middleware(req: Request, next: Next) -> Response {
    // Local OS-authenticated IPC clients never originate from a browser; reject browser Origin headers.
    if req.headers().contains_key(header::ORIGIN) {
        return (
            StatusCode::FORBIDDEN,
            Json(ServiceErrorBody {
                code: "ORIGIN_FORBIDDEN".into(),
                message: "browser Origin header is not permitted on local service IPC".into(),
            }),
        )
            .into_response();
    }
    let mut resp = next.run(req).await;
    let headers = resp.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    // Close after each local RPC so idle HTTP/1.1 keep-alive connections cannot pin IPC permits.
    headers.insert(header::CONNECTION, HeaderValue::from_static("close"));
    resp
}

async fn handle_healthz() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "service": "networkhelper-service" }))
}

async fn handle_status(State(st): State<ApiState>) -> impl IntoResponse {
    Json(st.supervisor.status().await).into_response()
}

async fn handle_core_start(
    State(st): State<ApiState>,
    _req: Option<Json<CoreStartRequest>>,
) -> impl IntoResponse {
    let _guard = match st.lifecycle_limiter.try_acquire() {
        Ok(g) => g,
        Err(rej) => return lifecycle_reject_response(rej),
    };
    match st.supervisor.start_core().await {
        Ok(info) => (StatusCode::OK, Json(info)).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(ServiceErrorBody {
                code: "CORE_START_FAILED".into(),
                message: e.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn handle_core_stop(State(st): State<ApiState>) -> impl IntoResponse {
    let _guard = match st.lifecycle_limiter.try_acquire() {
        Ok(g) => g,
        Err(rej) => return lifecycle_reject_response(rej),
    };
    match st.supervisor.stop_core().await {
        Ok(info) => (StatusCode::OK, Json(info)).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(ServiceErrorBody {
                code: "CORE_STOP_FAILED".into(),
                message: e.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn handle_core_restart(State(st): State<ApiState>) -> impl IntoResponse {
    let _guard = match st.lifecycle_limiter.try_acquire() {
        Ok(g) => g,
        Err(rej) => return lifecycle_reject_response(rej),
    };
    match st.supervisor.restart_core().await {
        Ok(info) => (StatusCode::OK, Json(info)).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(ServiceErrorBody {
                code: "CORE_RESTART_FAILED".into(),
                message: e.to_string(),
            }),
        )
            .into_response(),
    }
}

async fn handle_core_upgrade(
    State(st): State<ApiState>,
    req: Option<Json<CoreUpgradeRequest>>,
) -> impl IntoResponse {
    let _guard = match st.lifecycle_limiter.try_acquire() {
        Ok(g) => g,
        Err(rej) => return lifecycle_reject_response(rej),
    };
    let expected_version = req.and_then(|Json(body)| body.expected_version);
    match crate::core_updater::upgrade_core(&st.supervisor, expected_version).await {
        Ok(result) => (StatusCode::OK, Json(result)).into_response(),
        Err(msg) => (
            StatusCode::BAD_REQUEST,
            Json(ServiceErrorBody {
                code: "CORE_UPGRADE_FAILED".into(),
                message: msg,
            }),
        )
            .into_response(),
    }
}

async fn handle_core_endpoint(State(st): State<ApiState>) -> impl IntoResponse {
    match st.supervisor.read_core_endpoint().await {
        Some(ep) => (StatusCode::OK, Json(ep)).into_response(),
        None => (
            StatusCode::NOT_FOUND,
            Json(ServiceErrorBody {
                code: "CORE_ENDPOINT_UNAVAILABLE".into(),
                message: "core-endpoint.json not found; start NetworkHelper-Core first".into(),
            }),
        )
            .into_response(),
    }
}

pub fn build_router(supervisor: CoreSupervisor) -> Router {
    let state = ApiState {
        supervisor,
        lifecycle_limiter: Arc::new(LifecycleActionLimiter::new(
            LIFECYCLE_BURST_MAX,
            LIFECYCLE_BURST_WINDOW,
        )),
    };
    Router::new()
        .route("/service/v1/healthz", get(handle_healthz))
        .route("/service/v1/status", get(handle_status))
        .route("/service/v1/core/start", post(handle_core_start))
        .route("/service/v1/core/stop", post(handle_core_stop))
        .route("/service/v1/core/restart", post(handle_core_restart))
        .route("/service/v1/core/upgrade", post(handle_core_upgrade))
        .route("/service/v1/core/endpoint", get(handle_core_endpoint))
        .layer(middleware::from_fn(ipc_security_middleware))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(state)
}

#[cfg(target_os = "windows")]
mod win_pipe {
    use super::{
        should_use_first_pipe_instance, TrackedIpcStream, IPC_CONNECTION_READ_TIMEOUT,
        MAX_IPC_CONCURRENT_CONNECTIONS,
    };
    use crate::security::strict_peer_exe_enforcement_enabled;
    use crate::security::win::{create_secured_pipe, query_named_pipe_client_info};
    use axum::serve::Listener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::NamedPipeServer;
    use tokio::sync::Semaphore;
    use tracing::{debug, warn};

    pub struct NamedPipeListener {
        pipe_name: String,
        allowed_client_sid: Option<String>,
        current: Option<NamedPipeServer>,
        conn_semaphore: Arc<Semaphore>,
        active_connections: Arc<AtomicUsize>,
    }

    impl NamedPipeListener {
        pub fn bind(
            pipe_name: String,
            allowed_client_sid: Option<String>,
        ) -> std::io::Result<Self> {
            let server = create_secured_pipe(&pipe_name, true, allowed_client_sid.as_deref())?;
            Ok(Self {
                pipe_name,
                allowed_client_sid,
                current: Some(server),
                conn_semaphore: Arc::new(Semaphore::new(MAX_IPC_CONCURRENT_CONNECTIONS)),
                active_connections: Arc::new(AtomicUsize::new(0)),
            })
        }
    }

    impl Listener for NamedPipeListener {
        type Io = TrackedIpcStream<NamedPipeServer>;
        type Addr = String;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            loop {
                // Acquire a concurrency permit BEFORE taking `self.current` so the standby kernel
                // pipe instance remains alive even when all 32 active slots are occupied.
                let permit = match Arc::clone(&self.conn_semaphore).acquire_owned().await {
                    Ok(p) => p,
                    Err(_) => {
                        tokio::time::sleep(Duration::from_secs(60)).await;
                        continue;
                    }
                };

                let server = match self.current.take() {
                    Some(s) => s,
                    None => {
                        let active = self.active_connections.load(Ordering::Acquire);
                        // If both `self.current` is absent AND zero active connections remain, the
                        // kernel instance count dropped to 0: rebind with `first_instance = true`
                        // to fail closed against pipe-name squatting.
                        let first_instance = should_use_first_pipe_instance(false, active);
                        match create_secured_pipe(
                            &self.pipe_name,
                            first_instance,
                            self.allowed_client_sid.as_deref(),
                        ) {
                            Ok(s) => s,
                            Err(e) => {
                                if first_instance
                                    && e.kind() == std::io::ErrorKind::PermissionDenied
                                {
                                    warn!(
                                        pipe = %self.pipe_name,
                                        error = %e,
                                        "Refusing 0-instance Windows Named Pipe recovery (possible squatting)"
                                    );
                                } else {
                                    warn!(
                                        pipe = %self.pipe_name,
                                        first_instance,
                                        active_connections = active,
                                        error = %e,
                                        "create_secured_pipe failed"
                                    );
                                }
                                tokio::time::sleep(Duration::from_millis(100)).await;
                                continue;
                            }
                        }
                    }
                };

                match server.connect().await {
                    Ok(()) => {
                        // Pre-create next secured instance BEFORE inspecting/handing off so the kernel never drops to 0 instances.
                        self.current = match create_secured_pipe(
                            &self.pipe_name,
                            false,
                            self.allowed_client_sid.as_deref(),
                        ) {
                            Ok(next) => Some(next),
                            Err(e) => {
                                warn!(
                                    pipe = %self.pipe_name,
                                    error = %e,
                                    "Failed to pre-create standby Windows Named Pipe instance"
                                );
                                None
                            }
                        };
                        if let Some(peer) = query_named_pipe_client_info(&server) {
                            if peer.trusted_install_location {
                                debug!(
                                    peer_pid = peer.pid,
                                    peer_exe = ?peer.executable_path,
                                    "Accepted trusted Windows IPC peer"
                                );
                            } else if strict_peer_exe_enforcement_enabled() {
                                warn!(
                                    peer_pid = peer.pid,
                                    peer_exe = ?peer.executable_path,
                                    "Rejected Windows IPC peer outside trusted install directory (strict mode)"
                                );
                                drop(server);
                                continue;
                            } else {
                                debug!(
                                    peer_pid = peer.pid,
                                    peer_exe = ?peer.executable_path,
                                    "Accepted same-user Windows IPC peer"
                                );
                            }
                        } else if strict_peer_exe_enforcement_enabled() {
                            warn!("Rejected Windows IPC peer whose process image could not be verified (strict mode)");
                            drop(server);
                            continue;
                        }
                        let tracked = TrackedIpcStream::new(
                            server,
                            permit,
                            Arc::clone(&self.active_connections),
                            IPC_CONNECTION_READ_TIMEOUT,
                        );
                        return (tracked, self.pipe_name.clone());
                    }
                    Err(e) => {
                        warn!("named pipe connect error: {}", e);
                        // Pre-create replacement instance BEFORE dropping the failed handle to prevent 0-instance pipe squatting.
                        self.current = create_secured_pipe(
                            &self.pipe_name,
                            false,
                            self.allowed_client_sid.as_deref(),
                        )
                        .ok();
                        drop(server);
                        drop(permit);
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }

        fn local_addr(&self) -> std::io::Result<Self::Addr> {
            Ok(self.pipe_name.clone())
        }
    }
}

#[cfg(unix)]
mod unix_ipc {
    use super::{
        LogRateLimiter, TrackedIpcStream, IPC_CONNECTION_READ_TIMEOUT,
        MAX_IPC_CONCURRENT_CONNECTIONS, UNAUTH_LOG_WINDOW,
    };
    use crate::security::strict_peer_exe_enforcement_enabled;
    use crate::security::unix_sec::{
        current_euid, harden_path_fd, harden_unix_socket_path, primary_gid_for_uid,
        query_peer_process_info, verify_root_write_protected,
    };
    use axum::serve::Listener;
    use std::os::unix::fs::FileTypeExt;
    use std::path::Path;
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;
    use std::time::Duration;
    use tokio::net::{UnixListener, UnixStream};
    use tokio::sync::Semaphore;
    use tracing::{debug, warn};

    pub struct PeerAuthUnixListener {
        inner: UnixListener,
        allowed_uid: Option<u32>,
        server_euid: u32,
        path_display: String,
        conn_semaphore: Arc<Semaphore>,
        active_connections: Arc<AtomicUsize>,
        unauth_log_limiter: LogRateLimiter,
    }

    impl PeerAuthUnixListener {
        pub fn bind(sock_path: &Path, allowed_uid: Option<u32>) -> std::io::Result<Self> {
            let server_euid = current_euid();
            let target_gid = if server_euid == 0 {
                allowed_uid.and_then(primary_gid_for_uid).unwrap_or(0)
            } else {
                0
            };

            if let Some(parent) = sock_path.parent() {
                if let Ok(meta) = std::fs::symlink_metadata(parent) {
                    if meta.file_type().is_symlink() || !meta.is_dir() {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            format!(
                                "refusing symlink or non-dir IPC parent {}",
                                parent.display()
                            ),
                        ));
                    }
                } else {
                    std::fs::create_dir_all(parent)?;
                }
                // Lock down parent directory permissions BEFORE bind() via O_NOFOLLOW|O_DIRECTORY fd
                // (fchown BEFORE fchmod) so no unauthorized user can traverse into the directory
                // during socket creation (avoids MT-unsafe process-wide umask()).
                let (parent_owner, parent_mode) = if server_euid == 0 {
                    (Some((0, target_gid)), 0o750)
                } else {
                    (None, 0o700)
                };
                harden_path_fd(parent, Some(true), parent_mode, parent_owner)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
                if let Err(e) = verify_root_write_protected(parent) {
                    return Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, e));
                }
            }

            // Only unlink an existing Unix socket (never unlink symlinks or regular files).
            if let Ok(meta) = std::fs::symlink_metadata(sock_path) {
                if meta.file_type().is_socket() {
                    std::fs::remove_file(sock_path)?;
                } else {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::AlreadyExists,
                        format!(
                            "refusing to remove non-socket file at {}",
                            sock_path.display()
                        ),
                    ));
                }
            }

            let inner = UnixListener::bind(sock_path)?;

            let (sock_owner, sock_mode) = if server_euid == 0 {
                (Some((0, target_gid)), 0o660)
            } else {
                (None, 0o600)
            };
            harden_unix_socket_path(sock_path, sock_owner, sock_mode)
                .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;

            Ok(Self {
                inner,
                allowed_uid,
                server_euid,
                path_display: sock_path.display().to_string(),
                conn_semaphore: Arc::new(Semaphore::new(MAX_IPC_CONCURRENT_CONNECTIONS)),
                active_connections: Arc::new(AtomicUsize::new(0)),
                unauth_log_limiter: LogRateLimiter::new(UNAUTH_LOG_WINDOW),
            })
        }

        fn peer_authorized(&self, peer_uid: u32) -> bool {
            if peer_uid == 0 || peer_uid == self.server_euid {
                return true;
            }
            if let Some(allowed) = self.allowed_uid {
                return peer_uid == allowed;
            }
            false
        }
    }

    impl Listener for PeerAuthUnixListener {
        type Io = TrackedIpcStream<UnixStream>;
        type Addr = String;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            loop {
                let permit = match Arc::clone(&self.conn_semaphore).acquire_owned().await {
                    Ok(p) => p,
                    Err(_) => {
                        tokio::time::sleep(Duration::from_secs(60)).await;
                        continue;
                    }
                };
                match self.inner.accept().await {
                    Ok((stream, _addr)) => match stream.peer_cred() {
                        Ok(cred) if self.peer_authorized(cred.uid()) => {
                            if let Some(pid) = cred.pid().and_then(|p| u32::try_from(p).ok()) {
                                let peer = query_peer_process_info(pid);
                                if peer.trusted_install_location {
                                    debug!(
                                        peer_uid = cred.uid(),
                                        peer_pid = peer.pid,
                                        peer_exe = ?peer.executable_path,
                                        "Accepted trusted Unix IPC peer"
                                    );
                                } else if strict_peer_exe_enforcement_enabled() {
                                    warn!(
                                        peer_uid = cred.uid(),
                                        peer_pid = peer.pid,
                                        peer_exe = ?peer.executable_path,
                                        "Rejected Unix IPC peer outside trusted install directory (strict mode)"
                                    );
                                    drop(stream);
                                    continue;
                                } else {
                                    debug!(
                                        peer_uid = cred.uid(),
                                        peer_pid = peer.pid,
                                        peer_exe = ?peer.executable_path,
                                        "Accepted authorized Unix IPC peer"
                                    );
                                }
                            } else if strict_peer_exe_enforcement_enabled() {
                                warn!(
                                    peer_uid = cred.uid(),
                                    "Rejected Unix IPC peer without verifiable PID (strict mode)"
                                );
                                drop(stream);
                                continue;
                            }
                            return (
                                TrackedIpcStream::new(
                                    stream,
                                    permit,
                                    Arc::clone(&self.active_connections),
                                    IPC_CONNECTION_READ_TIMEOUT,
                                ),
                                format!("uid:{}", cred.uid()),
                            );
                        }
                        Ok(cred) => {
                            if let Some(suppressed) = self.unauth_log_limiter.check() {
                                warn!(
                                    peer_uid = cred.uid(),
                                    allowed_uid = ?self.allowed_uid,
                                    suppressed_count = suppressed,
                                    "Rejected unauthorized Unix IPC peer"
                                );
                            }
                            drop(stream);
                        }
                        Err(e) => {
                            warn!("Failed to query Unix IPC peer credentials: {}", e);
                            drop(stream);
                        }
                    },
                    Err(e) => {
                        warn!("Unix IPC accept error: {}", e);
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                }
            }
        }

        fn local_addr(&self) -> std::io::Result<Self::Addr> {
            Ok(self.path_display.clone())
        }
    }
}

/// Starts the OS-authenticated local IPC server.
/// Binds the IPC listener BEFORE spawning background Core supervision so `ready_tx` signals promptly
/// and OS service managers never time out waiting for child process startup.
pub async fn serve_ipc(
    supervisor: CoreSupervisor,
    shutdown_rx: watch::Receiver<bool>,
    ready_tx: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
) -> std::io::Result<()> {
    let endpoint = default_service_ipc_endpoint();
    info!(ipc = %endpoint, "Starting networkhelper-service OS-authenticated IPC server");

    let app = build_router(supervisor.clone());

    #[cfg(target_os = "windows")]
    let listener = {
        let allowed_sid = supervisor.allowed_client_sid().await;
        match win_pipe::NamedPipeListener::bind(endpoint, allowed_sid) {
            Ok(l) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Ok(()));
                }
                l
            }
            Err(e) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err(e.to_string()));
                }
                return Err(e);
            }
        }
    };

    #[cfg(unix)]
    let (listener, sock_path_buf) = {
        use std::path::PathBuf;
        let sock_path = PathBuf::from(&endpoint);
        let allowed_uid = supervisor.allowed_client_uid().await;
        match unix_ipc::PeerAuthUnixListener::bind(&sock_path, allowed_uid) {
            Ok(l) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Ok(()));
                }
                (l, sock_path)
            }
            Err(e) => {
                if let Some(tx) = ready_tx {
                    let _ = tx.send(Err(e.to_string()));
                }
                return Err(e);
            }
        }
    };

    // Mark boot auto-start as in-flight BEFORE spawning auto-start and watchdog so the watchdog
    // never interprets initial binary verification/launch as a crash.
    supervisor.mark_boot_starting().await;
    let boot_sup = supervisor.clone();
    tokio::spawn(async move {
        boot_sup.auto_start_if_pinned().await;
    });
    supervisor.spawn_watchdog(shutdown_rx.clone());

    let mut graceful_rx = shutdown_rx.clone();
    let shutdown_fut = async move {
        let _ = graceful_rx.wait_for(|v| *v).await;
    };

    let mut drain_guard_rx = shutdown_rx.clone();
    let serve_fut = std::future::IntoFuture::into_future(
        axum::serve(listener, app).with_graceful_shutdown(shutdown_fut),
    );
    tokio::pin!(serve_fut);

    let serve_result = tokio::select! {
        res = &mut serve_fut => Some(res),
        _ = async {
            let _ = drain_guard_rx.wait_for(|v| *v).await;
            tokio::time::sleep(Duration::from_secs(4)).await;
        } => {
            warn!("Service IPC graceful drain timed out after 4s; forcing shutdown to stop Core cleanly");
            None
        }
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        if let Ok(meta) = std::fs::symlink_metadata(&sock_path_buf) {
            if meta.file_type().is_socket() {
                let _ = std::fs::remove_file(&sock_path_buf);
            }
        }
    }

    let _ = tokio::time::timeout(Duration::from_secs(8), supervisor.stop_core()).await;
    if let Some(res) = serve_result {
        res?;
    }
    Ok(())
}

/// Waits for OS termination signals (Ctrl+C on Windows, SIGINT + SIGTERM on Unix).
pub async fn wait_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = sigterm.recv() => {}
                }
            }
            Err(e) => {
                warn!(
                    "Failed to install SIGTERM handler ({}); falling back to Ctrl+C",
                    e
                );
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::sync::Semaphore;

    #[test]
    fn lifecycle_limiter_rejects_overlap_and_burst_storms() {
        let limiter = LifecycleActionLimiter::new(2, Duration::from_secs(10));
        let t0 = Instant::now();

        let g1 = limiter.try_acquire_at(t0).expect("first acquires");
        // Concurrent request while in flight -> InFlight (409 Conflict)
        assert_eq!(
            limiter.try_acquire_at(t0).err(),
            Some(LifecycleReject::InFlight)
        );
        assert_eq!(
            lifecycle_reject_response(LifecycleReject::InFlight).status(),
            StatusCode::CONFLICT
        );
        drop(g1);

        let g2 = limiter
            .try_acquire_at(t0 + Duration::from_secs(1))
            .expect("second within burst");
        drop(g2);

        // Third within 10s window -> RateLimited (429 Too Many Requests)
        assert_eq!(
            limiter.try_acquire_at(t0 + Duration::from_secs(2)).err(),
            Some(LifecycleReject::RateLimited)
        );
        assert_eq!(
            lifecycle_reject_response(LifecycleReject::RateLimited).status(),
            StatusCode::TOO_MANY_REQUESTS
        );

        // Once the window expires, a new request succeeds and in_flight was properly released.
        let g3 = limiter
            .try_acquire_at(t0 + Duration::from_secs(11))
            .expect("acquires after window");
        drop(g3);
    }

    #[test]
    fn log_rate_limiter_aggregates_suppressed_count_within_window() {
        let mut limiter = LogRateLimiter::new(Duration::from_secs(5));
        let t0 = Instant::now();
        assert_eq!(limiter.check_at(t0), Some(0));
        assert_eq!(limiter.check_at(t0 + Duration::from_secs(1)), None);
        assert_eq!(limiter.check_at(t0 + Duration::from_secs(4)), None);
        assert_eq!(limiter.check_at(t0 + Duration::from_secs(5)), Some(2));
        assert_eq!(limiter.check_at(t0 + Duration::from_secs(10)), Some(0));
    }

    #[test]
    fn windows_pipe_recovery_requires_first_instance_only_at_zero_instances() {
        assert!(should_use_first_pipe_instance(false, 0));
        assert!(!should_use_first_pipe_instance(false, 1));
        assert!(!should_use_first_pipe_instance(true, 0));
        assert!(!should_use_first_pipe_instance(true, 5));
    }

    #[tokio::test]
    async fn tracked_ipc_stream_enforces_read_timeout_and_releases_permit_and_counter() {
        let sem = Arc::new(Semaphore::new(1));
        let active = Arc::new(AtomicUsize::new(0));
        let permit = Arc::clone(&sem).acquire_owned().await.unwrap();
        let (client, _peer) = tokio::io::duplex(64);
        let mut tracked = TrackedIpcStream::new(
            client,
            permit,
            Arc::clone(&active),
            Duration::from_millis(40),
        );

        assert_eq!(active.load(Ordering::Acquire), 1);
        assert_eq!(sem.available_permits(), 0);

        let mut buf = [0u8; 16];
        let err = tracked
            .read(&mut buf)
            .await
            .expect_err("idle Slowloris stream must time out");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);

        // Polling again after timeout must continue returning TimedOut without panicking.
        let err2 = tracked.read(&mut buf).await.unwrap_err();
        assert_eq!(err2.kind(), std::io::ErrorKind::TimedOut);

        drop(tracked);
        assert_eq!(active.load(Ordering::Acquire), 0);
        assert_eq!(sem.available_permits(), 1);
    }
}
