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

const ERROR_SERVICE_DOES_NOT_EXIST: i32 = 1060;
const ERROR_SERVICE_MARKED_FOR_DELETE: i32 = 1072;

fn is_service_does_not_exist_error(err: &windows_service::Error) -> bool {
    matches!(
        err,
        windows_service::Error::Winapi(io_err)
            if io_err.raw_os_error() == Some(ERROR_SERVICE_DOES_NOT_EXIST)
    )
}

fn classify_open_service_error(err: &windows_service::Error) -> Result<(), String> {
    if is_service_does_not_exist_error(err) {
        Ok(())
    } else {
        Err(format!(
            "open Windows service '{}' failed: {}",
            SERVICE_NAME,
            format_scm_error(err)
        ))
    }
}

fn is_service_marked_for_delete_error(err: &windows_service::Error) -> bool {
    matches!(
        err,
        windows_service::Error::Winapi(io_err)
            if io_err.raw_os_error() == Some(ERROR_SERVICE_MARKED_FOR_DELETE)
    )
}

fn format_scm_error(err: &windows_service::Error) -> String {
    use std::error::Error as StdError;
    match err.source() {
        Some(src) => format!("{}: {}", err, src),
        None => err.to_string(),
    }
}

fn resolve_windows_system32_dir() -> PathBuf {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

    let mut buf = vec![0u16; 512];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if len > 0 && len < buf.len() {
        let cand = PathBuf::from(OsString::from_wide(&buf[..len]));
        if networkhelper_service_protocol::win_hardening::validate_local_disk_path(&cand).is_ok()
            && networkhelper_service_protocol::win_hardening::verify_no_reparse_ancestors(&cand)
                .is_ok()
        {
            return cand;
        }
    }
    PathBuf::from(r"C:\Windows\System32")
}

fn check_conflicting_tui_task() -> Result<(), String> {
    let schtasks = resolve_windows_system32_dir().join("schtasks.exe");
    if networkhelper_service_protocol::win_hardening::verify_no_reparse_ancestors(&schtasks)
        .is_err()
        || networkhelper_service_protocol::win_hardening::is_reparse_point_if_exists(&schtasks)
            .unwrap_or(true)
    {
        return Ok(());
    }
    if !std::fs::symlink_metadata(&schtasks)
        .map(|m| !m.file_type().is_symlink() && m.is_file())
        .unwrap_or(false)
    {
        return Ok(());
    }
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

fn stop_existing_service(manager: &ServiceManager) -> Result<(), String> {
    let service = match manager.open_service(
        SERVICE_NAME,
        ServiceAccess::QUERY_STATUS | ServiceAccess::STOP,
    ) {
        Ok(svc) => svc,
        Err(err) => return classify_open_service_error(&err),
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
    Ok(())
}

fn stop_and_delete_existing(manager: &ServiceManager) -> Result<(), String> {
    let service = match manager.open_service(
        SERVICE_NAME,
        ServiceAccess::QUERY_STATUS | ServiceAccess::STOP | ServiceAccess::DELETE,
    ) {
        Ok(svc) => svc,
        Err(err) => return classify_open_service_error(&err),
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

    if let Err(e) = service.delete() {
        // Win32 1072 (`ERROR_SERVICE_MARKED_FOR_DELETE`) means SCM already marked the
        // service for removal; proceed cleanly to the purge wait loop.
        if !is_service_marked_for_delete_error(&e) {
            return Err(format!(
                "failed to delete existing Windows service: {}",
                format_scm_error(&e)
            ));
        }
    }
    drop(service);

    // Wait for SCM to finish purging the deleted service handle before re-creation.
    let deadline = Instant::now() + Duration::from_secs(10);
    let mut purged = false;
    while Instant::now() < deadline {
        if matches!(
            manager.open_service(SERVICE_NAME, ServiceAccess::QUERY_STATUS),
            Err(ref err) if is_service_does_not_exist_error(err)
        ) {
            purged = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    if !purged {
        return Err(format!(
            "timed out waiting for Windows SCM to purge deleted service '{}'; close Services MMC or reboot and retry",
            SERVICE_NAME
        ));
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

    // Pre-validate install arguments and core binary BEFORE stopping/deleting an existing working service.
    crate::manifest::validate_install_args(core_src, allowed_sid, allowed_uid)?;

    let manager = ServiceManager::local_computer(
        None::<&str>,
        ServiceManagerAccess::CONNECT | ServiceManagerAccess::CREATE_SERVICE,
    )
    .map_err(|e| {
        format!(
            "open Windows SCM (Administrator privileges required): {}",
            format_scm_error(&e)
        )
    })?;

    // Stop any running instance BEFORE staging binaries, but NEVER delete the existing SCM entry
    // until binaries are staged so a transient staging error cannot leave the service uninstalled.
    stop_existing_service(&manager)?;

    let (installed_svc, _manifest) = install_pinned_binaries(core_src, allowed_sid, allowed_uid)?;

    networkhelper_service_protocol::win_hardening::verify_admin_write_protected(
        &installed_svc,
        true,
    )
    .map_err(|e| {
        format!(
            "refusing to register Windows service binary {}: {}",
            installed_svc.display(),
            e
        )
    })?;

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

    let desired_access =
        ServiceAccess::CHANGE_CONFIG | ServiceAccess::START | ServiceAccess::QUERY_STATUS;
    let service = match manager.open_service(SERVICE_NAME, desired_access) {
        Ok(existing) => match existing.change_config(&svc_info) {
            Ok(()) => existing,
            Err(_) => {
                // Service may have been marked for deletion externally; fall back to clean recreate.
                drop(existing);
                stop_and_delete_existing(&manager)?;
                manager
                    .create_service(&svc_info, desired_access)
                    .map_err(|e| {
                        format!("create Windows service failed: {}", format_scm_error(&e))
                    })?
            }
        },
        Err(_) => manager
            .create_service(&svc_info, desired_access)
            .map_err(|e| format!("create Windows service failed: {}", format_scm_error(&e)))?,
    };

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
        .map_err(|e| format!("start Windows service failed: {}", format_scm_error(&e)))?;

    // Wait for service to reach Running state (fail if it hangs in StartPending or stops immediately).
    let deadline = Instant::now() + Duration::from_secs(15);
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
    Err("Timed out waiting for Windows service to reach Running state".into())
}

pub fn uninstall_service() -> Result<(), String> {
    if !crate::security::win::is_process_elevated() {
        return Err(
            "Administrator privileges are required to uninstall NetworkHelperService".into(),
        );
    }
    let manager = ServiceManager::local_computer(None::<&str>, ServiceManagerAccess::CONNECT)
        .map_err(|e| {
            format!(
                "open Windows SCM (Administrator privileges required): {}",
                format_scm_error(&e)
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

struct ScmStatusState {
    handle: Option<service_control_handler::ServiceStatusHandle>,
    stopping: bool,
}

fn windows_service_main(_arguments: Vec<OsString>) {
    let (shutdown_tx, shutdown_rx) = watch::channel(false);
    let tx_clone = shutdown_tx.clone();
    let scm_state = Arc::new(Mutex::new(ScmStatusState {
        handle: None,
        stopping: false,
    }));
    let state_for_handler = scm_state.clone();

    let status_handle = match service_control_handler::register(SERVICE_NAME, move |ev| match ev {
        ServiceControl::Stop | ServiceControl::Shutdown => {
            if let Ok(mut guard) = state_for_handler.lock() {
                guard.stopping = true;
                if let Some(ref h) = guard.handle {
                    let _ = h.set_service_status(ServiceStatus {
                        service_type: ServiceType::OWN_PROCESS,
                        current_state: ServiceState::StopPending,
                        controls_accepted: ServiceControlAccept::empty(),
                        exit_code: ServiceExitCode::Win32(0),
                        checkpoint: 1,
                        wait_hint: Duration::from_secs(15),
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

    if let Ok(mut guard) = scm_state.lock() {
        guard.handle = Some(status_handle);
        if !guard.stopping {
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
        }
    }

    let mut exit_code = ServiceExitCode::Win32(0);

    match tokio::runtime::Runtime::new() {
        Ok(rt) => {
            let sup = CoreSupervisor::new(None);
            let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
            let state_for_ready = scm_state.clone();
            let ready_task = rt.spawn(async move {
                if let Ok(Ok(())) = ready_rx.await {
                    if let Ok(guard) = state_for_ready.lock() {
                        // Never overwrite StopPending/Stopped with Running if Stop arrived concurrently.
                        if !guard.stopping {
                            if let Some(ref h) = guard.handle {
                                let _ = h.set_service_status(ServiceStatus {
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
                        }
                    }
                }
            });
            if rt
                .block_on(serve_ipc(sup, shutdown_rx, Some(ready_tx)))
                .is_err()
            {
                exit_code = ServiceExitCode::ServiceSpecific(1);
            }
            ready_task.abort();
            let _ = rt.block_on(ready_task);
        }
        Err(_) => {
            exit_code = ServiceExitCode::ServiceSpecific(2);
        }
    }

    if let Ok(mut guard) = scm_state.lock() {
        guard.stopping = true;
        if let Some(ref h) = guard.handle {
            let _ = h.set_service_status(ServiceStatus {
                service_type: ServiceType::OWN_PROCESS,
                current_state: ServiceState::Stopped,
                controls_accepted: ServiceControlAccept::empty(),
                exit_code,
                checkpoint: 0,
                wait_hint: Duration::default(),
                process_id: None,
            });
        }
    };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognizes_error_service_marked_for_delete_1072() {
        let marked = windows_service::Error::Winapi(std::io::Error::from_raw_os_error(1072));
        let denied = windows_service::Error::Winapi(std::io::Error::from_raw_os_error(5));
        assert!(is_service_marked_for_delete_error(&marked));
        assert!(!is_service_marked_for_delete_error(&denied));
    }

    #[test]
    fn open_service_error_classifier_only_treats_1060_as_absent_and_propagates_access_denied() {
        let absent = windows_service::Error::Winapi(std::io::Error::from_raw_os_error(1060));
        let denied = windows_service::Error::Winapi(std::io::Error::from_raw_os_error(5));
        let other = windows_service::Error::Winapi(std::io::Error::from_raw_os_error(1062));
        assert!(classify_open_service_error(&absent).is_ok());
        assert!(classify_open_service_error(&denied).is_err());
        assert!(classify_open_service_error(&other).is_err());
        if !crate::security::win::is_process_elevated() {
            let err = uninstall_service().expect_err("non-elevated uninstall must fail");
            assert!(err.contains("Administrator privileges"));
        }
    }

    #[test]
    fn system32_dir_resolves_via_os_api_to_local_non_reparse_directory() {
        let sys32 = resolve_windows_system32_dir();
        assert!(
            networkhelper_service_protocol::win_hardening::validate_local_disk_path(&sys32).is_ok()
        );
        assert!(
            networkhelper_service_protocol::win_hardening::verify_no_reparse_ancestors(&sys32)
                .is_ok()
        );
        assert!(sys32.is_dir());
    }
}
