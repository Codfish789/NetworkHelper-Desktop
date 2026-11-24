use crate::ipc::{serve_ipc, wait_shutdown_signal};
use crate::manifest::{cleanup_installed_artifacts, install_pinned_binaries};
use crate::supervisor::CoreSupervisor;
use networkhelper_service_protocol::SERVICE_DESCRIPTION;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use tokio::sync::watch;

const SYSTEMD_UNIT_PATH: &str = "/etc/systemd/system/networkhelper-service.service";
const TUI_CONFLICT_UNIT_PATH: &str = "/etc/systemd/system/networkhelper-core.service";

fn systemctl_path() -> &'static str {
    if Path::new("/usr/bin/systemctl").exists() {
        "/usr/bin/systemctl"
    } else {
        "/bin/systemctl"
    }
}

pub fn escape_systemd_arg(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
        .replace('$', "$$")
}

fn check_conflicting_tui_service() -> Result<(), String> {
    if Path::new(TUI_CONFLICT_UNIT_PATH).exists() {
        return Err(
            "Conflicting TUI systemd unit 'networkhelper-core.service' is installed; run 'nhctl service uninstall' first to prevent port/dataDir conflicts."
                .into(),
        );
    }
    Ok(())
}

pub fn install_service(
    core_src: Option<&Path>,
    allowed_sid: Option<&str>,
    allowed_uid: Option<u32>,
) -> Result<(), String> {
    check_conflicting_tui_service()?;
    let _ = run_systemctl(&["stop", "networkhelper-service.service"]);
    let (installed_svc, _manifest) = install_pinned_binaries(core_src, allowed_sid, allowed_uid)?;
    let exe_str = installed_svc.to_string_lossy();
    if exe_str.contains('\n') || exe_str.contains('\r') {
        return Err("invalid executable path containing newline".into());
    }

    let unit = format!(
        "[Unit]\n\
         Description={desc}\n\
         After=network-online.target\n\
         Wants=network-online.target\n\n\
         [Service]\n\
         Type=simple\n\
         User=root\n\
         RuntimeDirectory=networkhelper-service\n\
         RuntimeDirectoryMode=0750\n\
         ExecStart=\"{exe}\" run\n\
         Restart=always\n\
         RestartSec=3\n\
         TimeoutStopSec=15\n\
         LimitNOFILE=65536\n\
         UMask=0077\n\
         PrivateTmp=true\n\
         ProtectHome=read-only\n\n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        desc = SERVICE_DESCRIPTION,
        exe = escape_systemd_arg(&exe_str),
    );

    std::fs::write(SYSTEMD_UNIT_PATH, unit)
        .map_err(|e| format!("write {} (root/pkexec required): {}", SYSTEMD_UNIT_PATH, e))?;
    let _ = std::fs::set_permissions(SYSTEMD_UNIT_PATH, std::fs::Permissions::from_mode(0o644));

    run_systemctl(&["daemon-reload"])?;
    run_systemctl(&["enable", "--now", "networkhelper-service.service"])?;
    Ok(())
}

pub fn uninstall_service() -> Result<(), String> {
    let _ = run_systemctl(&["disable", "--now", "networkhelper-service.service"]);
    if let Err(e) = std::fs::remove_file(SYSTEMD_UNIT_PATH) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("remove {}: {}", SYSTEMD_UNIT_PATH, e));
        }
    }
    let _ = run_systemctl(&["daemon-reload"]);
    cleanup_installed_artifacts();
    Ok(())
}

pub fn run_as_os_service() -> Result<(), String> {
    let rt = tokio::runtime::Runtime::new().map_err(|e| e.to_string())?;
    rt.block_on(async {
        let (tx, rx) = watch::channel(false);
        tokio::spawn(async move {
            wait_shutdown_signal().await;
            let _ = tx.send(true);
        });
        serve_ipc(CoreSupervisor::new(None), rx, None)
            .await
            .map_err(|e| e.to_string())
    })
}

fn run_systemctl(args: &[&str]) -> Result<(), String> {
    let out = Command::new(systemctl_path())
        .args(args)
        .output()
        .map_err(|e| format!("systemctl {:?}: {}", args, e))?;
    if !out.status.success() {
        return Err(format!(
            "systemctl {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(())
}
