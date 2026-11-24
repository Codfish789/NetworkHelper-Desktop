use crate::ipc::serve_ipc;
use crate::protocol::SERVICE_DESCRIPTION;
use crate::supervisor::CoreSupervisor;
use std::process::Command;
use tokio::sync::watch;

const SYSTEMD_UNIT_PATH: &str = "/etc/systemd/system/networkhelper-service.service";

pub fn install_service() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("resolve executable: {}", e))?;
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
         LimitNOFILE=65536\n\n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        desc = SERVICE_DESCRIPTION,
        exe = exe.display(),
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
            let _ = tokio::signal::ctrl_c().await;
            let _ = tx.send(true);
        });
        serve_ipc(CoreSupervisor::new(None), rx)
            .await
            .map_err(|e| e.to_string())
    })
}

fn run_systemctl(args: &[&str]) -> Result<(), String> {
    let out = Command::new("systemctl")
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
