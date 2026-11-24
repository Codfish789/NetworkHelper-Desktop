use crate::protocol::{default_service_ipc_endpoint, CoreStartRequest, ServiceErrorBody};
use crate::supervisor::CoreSupervisor;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use tokio::sync::watch;
use tracing::info;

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
    use axum::serve::Listener;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};

    pub struct NamedPipeListener {
        pipe_name: String,
        current: Option<NamedPipeServer>,
    }

    impl NamedPipeListener {
        pub fn bind(pipe_name: String) -> std::io::Result<Self> {
            let server = ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&pipe_name)?;
            Ok(Self {
                pipe_name,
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
                    None => match ServerOptions::new()
                        .reject_remote_clients(true)
                        .create(&self.pipe_name)
                    {
                        Ok(s) => s,
                        Err(_) => {
                            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                            continue;
                        }
                    },
                };

                if server.connect().await.is_ok() {
                    // Prepare next listener instance immediately so concurrent clients never fail with BUSY.
                    self.current = ServerOptions::new()
                        .reject_remote_clients(true)
                        .create(&self.pipe_name)
                        .ok();
                    return (server, self.pipe_name.clone());
                }
            }
        }

        fn local_addr(&self) -> std::io::Result<Self::Addr> {
            Ok(self.pipe_name.clone())
        }
    }
}

pub async fn serve_ipc(
    supervisor: CoreSupervisor,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let endpoint = default_service_ipc_endpoint();
    info!(ipc = %endpoint, "Starting networkhelper-service OS-authenticated IPC server");

    supervisor.spawn_watchdog(shutdown_rx.clone());
    let app = build_router(supervisor.clone());

    #[cfg(target_os = "windows")]
    {
        let listener = win_pipe::NamedPipeListener::bind(endpoint)?;
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.changed().await;
            })
            .await?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        use std::path::Path;
        let sock_path = Path::new(&endpoint);
        if let Some(parent) = sock_path.parent() {
            std::fs::create_dir_all(parent)?;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o755));
        }
        if let Ok(meta) = std::fs::symlink_metadata(sock_path) {
            if !meta.file_type().is_dir() {
                let _ = std::fs::remove_file(sock_path);
            }
        }
        let listener = tokio::net::UnixListener::bind(sock_path)?;
        // Local interactive desktop users authenticate via local IPC; Core spawn strictly uses root-owned pinned manifest.
        let _ = std::fs::set_permissions(sock_path, std::fs::Permissions::from_mode(0o660));
        axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = shutdown_rx.changed().await;
            })
            .await?;
        let _ = std::fs::remove_file(sock_path);
    }

    let _ = supervisor.stop_core().await;
    Ok(())
}

/// Waits for OS termination signals (Ctrl+C on Windows, SIGINT + SIGTERM on Unix).
pub async fn wait_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = signal(SignalKind::terminate()).expect("install SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
