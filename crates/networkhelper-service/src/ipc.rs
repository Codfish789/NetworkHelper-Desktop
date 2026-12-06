use crate::supervisor::CoreSupervisor;
use axum::extract::{DefaultBodyLimit, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use networkhelper_service_protocol::{
    default_service_ipc_endpoint, CoreStartRequest, ServiceErrorBody,
};
use std::time::Duration;
use tokio::sync::watch;
use tracing::{info, warn};

#[derive(Clone)]
struct ApiState {
    supervisor: CoreSupervisor,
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
    let state = ApiState { supervisor };
    Router::new()
        .route("/service/v1/healthz", get(handle_healthz))
        .route("/service/v1/status", get(handle_status))
        .route("/service/v1/core/start", post(handle_core_start))
        .route("/service/v1/core/stop", post(handle_core_stop))
        .route("/service/v1/core/restart", post(handle_core_restart))
        .route("/service/v1/core/endpoint", get(handle_core_endpoint))
        .layer(middleware::from_fn(ipc_security_middleware))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(state)
}

#[cfg(target_os = "windows")]
mod win_pipe {
    use crate::security::strict_peer_exe_enforcement_enabled;
    use crate::security::win::{create_secured_pipe, query_named_pipe_client_info};
    use axum::serve::Listener;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::NamedPipeServer;
    use tracing::{debug, warn};

    pub struct NamedPipeListener {
        pipe_name: String,
        allowed_client_sid: Option<String>,
        current: Option<NamedPipeServer>,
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
            })
        }
    }

    impl Listener for NamedPipeListener {
        type Io = NamedPipeServer;
        type Addr = String;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            loop {
                let server = match self.current.take() {
                    Some(s) => s,
                    None => match create_secured_pipe(
                        &self.pipe_name,
                        false,
                        self.allowed_client_sid.as_deref(),
                    ) {
                        Ok(s) => s,
                        Err(e) => {
                            warn!("create_secured_pipe failed: {}", e);
                            tokio::time::sleep(Duration::from_millis(100)).await;
                            continue;
                        }
                    },
                };

                match server.connect().await {
                    Ok(()) => {
                        // Pre-create next secured instance BEFORE inspecting/handing off so the kernel never drops to 0 instances.
                        self.current = create_secured_pipe(
                            &self.pipe_name,
                            false,
                            self.allowed_client_sid.as_deref(),
                        )
                        .ok();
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
                        return (server, self.pipe_name.clone());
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
    use crate::security::strict_peer_exe_enforcement_enabled;
    use crate::security::unix_sec::{
        chmod_path, chown_path, current_euid, primary_gid_for_uid, query_peer_process_info,
        verify_root_write_protected,
    };
    use axum::serve::Listener;
    use std::os::unix::fs::FileTypeExt;
    use std::path::Path;
    use std::time::Duration;
    use tokio::net::{UnixListener, UnixStream};
    use tracing::{debug, warn};

    pub struct PeerAuthUnixListener {
        inner: UnixListener,
        allowed_uid: Option<u32>,
        server_euid: u32,
        path_display: String,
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
                // Lock down parent directory permissions BEFORE bind() so no unauthorized user can
                // traverse into the directory during socket creation (avoids MT-unsafe process-wide umask()).
                if server_euid == 0 {
                    chown_path(parent, 0, target_gid).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::PermissionDenied, e)
                    })?;
                    chmod_path(parent, 0o750).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::PermissionDenied, e)
                    })?;
                } else {
                    chmod_path(parent, 0o700).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::PermissionDenied, e)
                    })?;
                }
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

            if server_euid == 0 {
                chown_path(sock_path, 0, target_gid)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
                chmod_path(sock_path, 0o660)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
            } else {
                chmod_path(sock_path, 0o600)
                    .map_err(|e| std::io::Error::new(std::io::ErrorKind::PermissionDenied, e))?;
            }

            Ok(Self {
                inner,
                allowed_uid,
                server_euid,
                path_display: sock_path.display().to_string(),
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
        type Io = UnixStream;
        type Addr = String;

        async fn accept(&mut self) -> (Self::Io, Self::Addr) {
            loop {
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
                            return (stream, format!("uid:{}", cred.uid()));
                        }
                        Ok(cred) => {
                            warn!(
                                peer_uid = cred.uid(),
                                allowed_uid = ?self.allowed_uid,
                                "Rejected unauthorized Unix IPC peer"
                            );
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
