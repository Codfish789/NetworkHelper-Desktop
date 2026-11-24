use crate::ipc::serve_ipc;
use crate::protocol::{SERVICE_DESCRIPTION, SERVICE_DISPLAY_NAME, SERVICE_NAME};
use crate::supervisor::CoreSupervisor;
use std::ffi::OsString;
use std::process::Command;
use std::time::Duration;
use tokio::sync::watch;
use windows_service::service::{
    ServiceControl, ServiceControlAccept, ServiceExitCode, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::{define_windows_service, service_dispatcher};

define_windows_service!(ffi_service_main, windows_service_main);

/// Registers and starts NetworkHelperService in the Windows Service Control Manager (SCM)
/// running under the LocalSystem account (SYSTEM-level privilege).
pub fn install_service() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("resolve executable: {}", e))?;
    let bin_path = format!("\"{}\" service-main", exe.display());

    // Stop and remove any previous definition idempotently.
    let _ = Command::new("sc.exe").args(["stop", SERVICE_NAME]).output();
    let _ = Command::new("sc.exe").args(["delete", SERVICE_NAME]).output();
    std::thread::sleep(Duration::from_millis(400));

    let out = Command::new("sc.exe")
        .args([
            "create",
            SERVICE_NAME,
            "binPath=",
            &bin_path,
            "DisplayName=",
            SERVICE_DISPLAY_NAME,
            "start=",
            "auto",
            "obj=",
            "LocalSystem",
        ])
        .output()
        .map_err(|e| format!("failed to run sc.exe create: {}", e))?;

    if !out.status.success() {
        return Err(format!(
            "sc.exe create failed (Administrator privileges required): {}",
            String::from_utf8_lossy(&out.stdout)
        ));
    }

    let _ = Command::new("sc.exe")
        .args(["description", SERVICE_NAME, SERVICE_DESCRIPTION])
        .output();

    // Configure automatic restart on service crash.
    let _ = Command::new("sc.exe")
        .args([
            "failure",
            SERVICE_NAME,
            "reset=",
            "86400",
            "actions=",
            "restart/5000/restart/10000/restart/30000",
        ])
        .output();

    let start_out = Command::new("sc.exe")
        .args(["start", SERVICE_NAME])
        .output()
        .map_err(|e| format!("failed to run sc.exe start: {}", e))?;

    if !start_out.status.success() {
        return Err(format!(
            "sc.exe start failed: {}",
            String::from_utf8_lossy(&start_out.stdout)
        ));
    }
    Ok(())
}

pub fn uninstall_service() -> Result<(), String> {
    let _ = Command::new("sc.exe").args(["stop", SERVICE_NAME]).output();
    std::thread::sleep(Duration::from_millis(400));
    let out = Command::new("sc.exe")
        .args(["delete", SERVICE_NAME])
        .output()
        .map_err(|e| format!("sc.exe delete failed: {}", e))?;
    if !out.status.success() {
        return Err(format!(
            "sc.exe delete failed: {}",
            String::from_utf8_lossy(&out.stdout)
        ));
    }
    Ok(())
}

pub fn run_as_os_service() -> Result<(), String> {
    service_dispatcher::start(SERVICE_NAME, ffi_service_main)
        .map_err(|e| format!("Windows SCM dispatcher error: {}", e))
}

fn windows_service_main(_arguments: Vec<OsString>) {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tx_clone = shutdown_tx.clone();

    let status_handle = match service_control_handler::register(SERVICE_NAME, move |ev| match ev {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            let _ = tx_clone.send(true);
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    }) {
        Ok(h) => h,
        Err(_) => return,
    };

    let _ = status_handle.set_service_status(ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: ServiceState::Running,
        controls_accepted: ServiceControlAccept::STOP | ServiceControlAccept::SHUTDOWN,
        exit_code: ServiceExitCode::Win32(0),
        checkpoint: 0,
        wait_hint: Duration::default(),
        process_id: None,
    });

    if let Ok(rt) = tokio::runtime::Runtime::new() {
        let sup = CoreSupervisor::new(None);
        let _ = rt.block_on(serve_ipc(sup, shutdown_rx));
    }

    let _ = status_handle.set_service_status(ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: ServiceState::Stopped,
        controls_accepted: ServiceControlAccept::empty(),
        exit_code: ServiceExitCode::Win32(0),
        checkpoint: 0,
        wait_hint: Duration::default(),
        process_id: None,
    });
}
