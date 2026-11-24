use crate::supervisor::CoreSupervisor;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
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
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(state)
}

#[cfg(target_os = "windows")]
mod win_pipe {
    use crate::security::win::create_secured_pipe;
    use axum::serve::Listener;
    use std::time::Duration;
    use tokio::net::windows::named_pipe::NamedPipeServer;
    use tracing::warn;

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
                        // Pre-create next secured instance immediately so concurrent clients never fail with BUSY.
                        self.current = create_secured_pipe(
                            &self.pipe_name,
                            false,
                            self.allowed_client_sid.as_deref(),
                        )
                        .ok();
                        return (server, self.pipe_name.clone());
                    }
                    Err(e) => {
                        warn!("named pipe connect error: {}", e);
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
    use crate::security::unix_sec::{
        chmod_path, chown_path, current_euid, primary_gid_for_uid, verify_root_write_protected,
    };
    use axum::serve::Listener;
    use std::os::unix::fs::FileTypeExt;
    use std::path::Path;
    use std::time::Duration;
    use tokio::net::{UnixListener, UnixStream};
    use tracing::warn;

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
                if server_euid == 0 {
                    let _ = chown_path(parent, 0, target_gid);
                    let _ = chmod_path(parent, 0o750);
                } else {
                    let _ = chmod_path(parent, 0o700);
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

            // Apply restrictive umask (0117 -> 0660) across bind() to close chmod TOCTOU window.
            let old_umask = unsafe { libc::umask(0o117) };
            let listener_res = UnixListener::bind(sock_path);
            unsafe { libc::umask(old_umask) };
            let inner = listener_res?;

            if server_euid == 0 {
                let _ = chown_path(sock_path, 0, target_gid);
                let _ = chmod_path(sock_path, 0o660);
            } else {
                let _ = chmod_path(sock_path, 0o600);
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

/// Starts the OS-authenticated local IPC server. When `ready_tx` is provided, signals `Ok(())`
/// immediately after binding the IPC listener so OS service managers only transition to `Running` once ready.
pub async fn serve_ipc(
    supervisor: CoreSupervisor,
    mut shutdown_rx: watch::Receiver<bool>,
    ready_tx: Option<tokio::sync::oneshot::Sender<Result<(), String>>>,
) -> std::io::Result<()> {
    let endpoint = default_service_ipc_endpoint();
    info!(ipc = %endpoint, "Starting networkhelper-service OS-authenticated IPC server");

    // Auto-start verified pinned Core on service boot when manifest is present.
    supervisor.auto_start_if_pinned().await;
    supervisor.spawn_watchdog(shutdown_rx.clone());
    let app = build_router(supervisor.clone());

    let shutdown_fut = async move {
        let _ = shutdown_rx.wait_for(|v| *v).await;
    };

    #[cfg(target_os = "windows")]
    {
        let allowed_sid = supervisor.allowed_client_sid().await;
        let listener = match win_pipe::NamedPipeListener::bind(endpoint, allowed_sid) {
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
        };
        let serve_fut = axum::serve(listener, app).with_graceful_shutdown(shutdown_fut);
        match tokio::time::timeout(Duration::from_secs(365 * 86400), serve_fut).await {
            Ok(res) => res?,
            Err(_) => warn!("IPC serve exited on timeout"),
        }
    }

    #[cfg(unix)]
    {
        use std::path::Path;
        let sock_path = Path::new(&endpoint);
        let allowed_uid = supervisor.allowed_client_uid().await;
        let listener = match unix_ipc::PeerAuthUnixListener::bind(sock_path, allowed_uid) {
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
        };
        axum::serve(listener, app)
            .with_graceful_shutdown(shutdown_fut)
            .await?;
        let _ = std::fs::remove_file(sock_path);
    }

    let _ = tokio::time::timeout(Duration::from_secs(8), supervisor.stop_core()).await;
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
