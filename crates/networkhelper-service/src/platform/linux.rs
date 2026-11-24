use crate::ipc::{serve_ipc, wait_shutdown_signal};
use crate::manifest::install_pinned_binaries;
use crate::protocol::SERVICE_DESCRIPTION;
use crate::supervisor::CoreSupervisor;
use std::path::Path;
use std::process::Command;
use tokio::sync::watch;

const SYSTEMD_UNIT_PATH: &str = "/etc/systemd/system/networkhelper-service.service";

fn systemctl_path() -> &'static str {
    if Path::new("/usr/bin/systemctl").exists() {
        "/usr/bin/systemctl"
    } else {
        "/bin/systemctl"
    }
}

fn escape_systemd_arg(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
}

pub fn install_service(core_src: Option<&Path>) -> Result<(), String> {
    let _ = run_systemctl(&["stop", "networkhelper-service.service"]);
    let (installed_svc, _manifest) = install_pinned_binaries(core_src)?;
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
         ExecStart=\"{exe}\" run\n\
         Restart=always\n\
         RestartSec=3\n\
         LimitNOFILE=65536\n\
         UMask=0077\n\
         PrivateTmp=true\n\n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        desc = SERVICE_DESCRIPTION,
        exe = escape_systemd_arg(&exe_str),
    );

    std::fs::write(SYSTEMD_UNIT_PATH, unit)
        .map_err(|e| format!("write {} (root/pkexec required): {}", SYSTEMD_UNIT_PATH, e))?;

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
        serve_ipc(CoreSupervisor::new(None), rx)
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
