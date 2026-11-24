use crate::protocol::{
    default_service_state_dir, CoreStartRequest, ServiceErrorBody, SERVICE_IPC_ADDR,
};
use crate::supervisor::CoreSupervisor;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use rand::Rng;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio::sync::watch;
use tracing::info;

#[derive(Clone)]
struct ApiState {
    supervisor: CoreSupervisor,
    secret: Arc<String>,
}

/// Ensures a persistent local service secret exists for desktop client authentication.
pub fn load_or_create_service_secret() -> std::io::Result<(String, PathBuf)> {
    let dir = default_service_state_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("service.secret");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim().to_string();
        if trimmed.len() >= 32 {
            return Ok((trimmed, path));
        }
    }
    let mut bytes = [0u8; 32];
    rand::rng().fill(&mut bytes);
    let secret: String = bytes.iter().map(|b| format!("{:02x}", b)).collect();
    std::fs::write(&path, format!("{}\n", secret))?;
    Ok((secret, path))
}

fn check_auth(headers: &HeaderMap, expected: &str) -> Result<(), (StatusCode, Json<ServiceErrorBody>)> {
    let auth = headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let token = auth.strip_prefix("Bearer ").unwrap_or("");
    if token.as_bytes().len() != expected.as_bytes().len() {
        return Err(unauthorized());
    }
    // Constant-time comparison
    let mut diff = 0u8;
    for (a, b) in token.as_bytes().iter().zip(expected.as_bytes().iter()) {
        diff |= a ^ b;
    }
    if diff != 0 {
        return Err(unauthorized());
    }
    Ok(())
}

fn unauthorized() -> (StatusCode, Json<ServiceErrorBody>) {
    (
        StatusCode::UNAUTHORIZED,
        Json(ServiceErrorBody {
            code: "UNAUTHORIZED".into(),
            message: "missing or invalid service bearer token".into(),
        }),
    )
}

async fn handle_healthz() -> impl IntoResponse {
    Json(serde_json::json!({ "status": "ok", "service": "networkhelper-service" }))
}

async fn handle_status(State(st): State<ApiState>, headers: HeaderMap) -> impl IntoResponse {
    if let Err(e) = check_auth(&headers, &st.secret) {
        return e.into_response();
    }
    Json(st.supervisor.status().await).into_response()
}

async fn handle_core_start(
    State(st): State<ApiState>,
    headers: HeaderMap,
    Json(req): Json<CoreStartRequest>,
) -> impl IntoResponse {
    if let Err(e) = check_auth(&headers, &st.secret) {
        return e.into_response();
    }
    match st.supervisor.start_core(req).await {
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

async fn handle_core_stop(State(st): State<ApiState>, headers: HeaderMap) -> impl IntoResponse {
    if let Err(e) = check_auth(&headers, &st.secret) {
        return e.into_response();
    }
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

async fn handle_core_restart(State(st): State<ApiState>, headers: HeaderMap) -> impl IntoResponse {
    if let Err(e) = check_auth(&headers, &st.secret) {
        return e.into_response();
    }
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

async fn handle_core_endpoint(State(st): State<ApiState>, headers: HeaderMap) -> impl IntoResponse {
    if let Err(e) = check_auth(&headers, &st.secret) {
        return e.into_response();
    }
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

pub fn build_router(supervisor: CoreSupervisor, secret: String) -> Router {
    let state = ApiState {
        supervisor,
        secret: Arc::new(secret),
    };
    Router::new()
        .route("/service/v1/healthz", get(handle_healthz))
        .route("/service/v1/status", get(handle_status))
        .route("/service/v1/core/start", post(handle_core_start))
        .route("/service/v1/core/stop", post(handle_core_stop))
        .route("/service/v1/core/restart", post(handle_core_restart))
        .route("/service/v1/core/endpoint", get(handle_core_endpoint))
        .with_state(state)
}

pub async fn serve_ipc(
    supervisor: CoreSupervisor,
    mut shutdown_rx: watch::Receiver<bool>,
) -> std::io::Result<()> {
    let (secret, secret_path) = load_or_create_service_secret()?;
    info!(addr = SERVICE_IPC_ADDR, secret_file = %secret_path.display(), "Starting networkhelper-service IPC server");

    let app = build_router(supervisor.clone(), secret);
    let listener = TcpListener::bind(SERVICE_IPC_ADDR).await?;

    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = shutdown_rx.changed().await;
        })
        .await?;

    let _ = supervisor.stop_core().await;
    Ok(())
}
