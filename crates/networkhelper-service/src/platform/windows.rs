use crate::ipc::serve_ipc;
use crate::manifest::{cleanup_installed_artifacts, install_pinned_binaries};
use crate::supervisor::CoreSupervisor;
use networkhelper_service_protocol::{SERVICE_DESCRIPTION, SERVICE_DISPLAY_NAME, SERVICE_NAME};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;
use windows_service::service::{
    ServiceAccess, ServiceAction, ServiceActionType, ServiceControl, ServiceControlAccept,
    ServiceErrorControl, ServiceExitCode, ServiceFailureActions, ServiceFailureResetPeriod,
    ServiceInfo as WinServiceInfo, ServiceStartType, ServiceState, ServiceStatus, ServiceType,
};
use windows_service::service_control_handler::{self, ServiceControlHandlerResult};
use windows_service::service_manager::{ServiceManager, ServiceManagerAccess};
use windows_service::{define_windows_service, service_dispatcher};

define_windows_service!(ffi_service_main, windows_service_main);

fn check_conflicting_tui_task() -> Result<(), String> {
    let root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    let schtasks = PathBuf::from(root).join("System32").join("schtasks.exe");
    if let Ok(out) = Command::new(schtasks)
        .args(["/Query", "/TN", "NetworkHelper-Core"])
        .output()
    {
        if out.status.success() {
            return Err(
                "Conflicting TUI scheduled task 'NetworkHelper-Core' is currently installed; run 'nhctl service uninstall' first to prevent port/dataDir conflicts."
                    .into(),
            );
        }
    }
    Ok(())
}

fn stop_and_delete_existing(manager: &ServiceManager) -> Result<(), String> {
    let Ok(service) = manager.open_service(
        SERVICE_NAME,
        ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE,
    ) else {
        return Ok(());
    };

    if let Ok(st) = service.query_status() {
        if st.current_state != ServiceState::Stopped {
            let _ = service.stop();
            let deadline = Instant::now() + Duration::from_secs(15);
            while Instant::now() < deadline {
                if let Ok(cur) = service.query_status() {
                    if cur.current_state == ServiceState::Stopped {
                        break;
                    }
                }
                std::thread::sleep(Duration::from_millis(250));
            }
        }
    }

    service
        .delete()
        .map_err(|e| format!("failed to delete existing Windows service: {}", e))?;
    drop(service);

    // Wait briefly for SCM to finish purging the deleted service handle before re-creation.
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if manager
            .open_service(SERVICE_NAME, ServiceAccess::QUERY_STATUS)
            .is_err()
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// Installs pinned binaries into C:\Program Files\NetworkHelper\bin and registers
/// NetworkHelperService under LocalSystem using native Windows SCM APIs.
pub fn install_service(
    core_src: Option<&Path>,
    allowed_sid: Option<&str>,
    allowed_uid: Option<u32>,
) -> Result<(), String> {
    check_conflicting_tui_task()?;

    // Pre-validate install arguments before stopping/deleting an existing working service.
    if let Some(sid) = allowed_sid {
        crate::security::validate_allowed_client_sid(sid)?;
    }
    if let Some(p) = core_src {
        let meta = std::fs::symlink_metadata(p)
            .map_err(|e| format!("explicit --core-src {} unreadable: {}", p.display(), e))?;
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!(
                "explicit --core-src {} must be a regular non-symlink file",
                p.display()
            ));
        }
    }

    let manager = ServiceManager::local_computer(
        None::<&str>,
        ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE,
    )
    .map_err(|e| {
        format!(
            "open Windows SCM (Administrator privileges required): {}",
            e
        )
    })?;

    stop_and_delete_existing(&manager)?;

    let (installed_svc, _manifest) = install_pinned_binaries(core_src, allowed_sid, allowed_uid)?;

    let svc_info = WinServiceInfo {
        name: OsString::from(SERVICE_NAME),
        display_name: OsString::from(SERVICE_DISPLAY_NAME),
        service_type: ServiceType::OWN_PROCESS,
        start_type: ServiceStartType::AutoStart,
        error_control: ServiceErrorControl::Normal,
        executable_path: installed_svc,
        launch_arguments: vec![OsString::from("service-main")],
        dependencies: vec![],
        account_name: None, // LocalSystem
        account_password: None,
    };

    let service = manager
        .create_service(
            &svc_info,
            ServiceAccess::CHANGE_CONFIG | ServiceAccess::START | ServiceAccess::QUERY_STATUS,
        )
        .map_err(|e| format!("create Windows service failed: {}", e))?;

    let _ = service.set_description(SERVICE_DESCRIPTION);
    let _ = service.update_failure_actions(ServiceFailureActions {
        reset_period: ServiceFailureResetPeriod::After(Duration::from_secs(86400)),
        reboot_msg: None,
        command: None,
        actions: Some(vec![
            ServiceAction {
                action_type: ServiceActionType::Restart,
                delay: Duration::from_secs(5),
            },
            ServiceAction {
                action_type: ServiceActionType::Restart,
                delay: Duration::from_secs(10),
            },
            ServiceAction {
                action_type: ServiceActionType::Restart,
                delay: Duration::from_secs(30),
            },
        ]),
    });

    service
        .start::<OsString>(&[])
        .map_err(|e| format!("start Windows service failed: {}", e))?;

    // Wait briefly for service to reach Running state.
    let deadline = Instant::now() + Duration::from_secs(10);
    while Instant::now() < deadline {
        if let Ok(st) = service.query_status() {
            if st.current_state == ServiceState::Running {
                return Ok(());
            }
            if st.current_state == ServiceState::Stopped {
                return Err(format!(
                    "Windows service stopped immediately during startup (exit={:?})",
                    st.exit_code
                ));
            }
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

pub fn uninstall_service() -> Result<(), String> {
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .map_err(|e| {
            format!(
                "open Windows SCM (Administrator privileges required): {}",
                e
            )
        })?;
    stop_and_delete_existing(&manager)?;
    cleanup_installed_artifacts();
    Ok(())
}

pub fn run_as_os_service() -> Result<(), String> {
    service_dispatcher::start(SERVICE_NAME, ffi_service_main)
        .map_err(|e| format!("Windows SCM dispatcher error: {}", e))
}

fn windows_service_main(_arguments: Vec<OsString>) {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tx_clone = shutdown_tx.clone();
    let status_handle_slot: Arc<Mutex<Option<service_control_handler::ServiceStatusHandle>>> =
        Arc::new(Mutex::new(None));
    let slot_for_handler = status_handle_slot.clone();

    let status_handle = match service_control_handler::register(SERVICE_NAME, move |ev| match ev {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            if let Ok(guard) = slot_for_handler.lock() {
                if let Some(ref h) = *guard {
                    let _ = h.set_service_status(ServiceStatus {
                        service_type: ServiceType::OWN_PROCESS,
                        current_state: ServiceState::StopPending,
                        controls_accepted: ServiceControlAccept::empty(),
                        exit_code: ServiceExitCode::Win32(0),
                        checkpoint: 1,
                        wait_hint: Duration::from_secs(10),
                        process_id: None,
                    });
                }
            }
            let _ = tx_clone.send(true);
            ServiceControlHandlerResult::NoError
        }
        ServiceControl::Interrogate => ServiceControlHandlerResult::NoError,
        _ => ServiceControlHandlerResult::NotImplemented,
    }) {
        Ok(h) => h,
        Err(_) => return,
    };

    if let Ok(mut guard) = status_handle_slot.lock() {
        *guard = Some(status_handle);
    }

    // Report StartPending until the secured IPC listener has bound cleanly.
    let _ = status_handle.set_service_status(ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: ServiceState::StartPending,
        controls_accepted: ServiceControlAccept::empty(),
        exit_code: ServiceExitCode::Win32(0),
        checkpoint: 1,
        wait_hint: Duration::from_secs(10),
        process_id: None,
    });

    let mut exit_code = ServiceExitCode::Win32(0);

    match tokio::runtime::Runtime::new() {
        Ok(rt) => {
            let sup = CoreSupervisor::new(None);
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            let handle_for_ready = status_handle;
            rt.spawn(async move {
                if let Ok(Ok(())) = ready_rx.await {
                    let _ = handle_for_ready.set_service_status(ServiceStatus {
                        service_type: ServiceType::OWN_PROCESS,
                        current_state: ServiceState::Running,
                        controls_accepted: ServiceControlAccept::STOP
                            | ServiceControlAccept::SHUTDOWN,
                        exit_code: ServiceExitCode::Win32(0),
                        checkpoint: 0,
                        wait_hint: Duration::default(),
                        process_id: None,
                    });
                }
            });
            if rt
                .block_on(serve_ipc(sup, shutdown_rx, Some(ready_tx)))
                .is_err()
            {
                exit_code = ServiceExitCode::ServiceSpecific(1);
            }
        }
        Err(_) => {
            exit_code = ServiceExitCode::ServiceSpecific(2);
        }
    }

    let _ = status_handle.set_service_status(ServiceStatus {
        service_type: ServiceType::OWN_PROCESS,
        current_state: ServiceState::Stopped,
        controls_accepted: ServiceControlAccept::empty(),
        exit_code,
        checkpoint: 0,
        wait_hint: Duration::default(),
        process_id: None,
    });
}
