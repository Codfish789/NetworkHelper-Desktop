use crate::ipc::{serve_ipc, wait_shutdown_signal};
use crate::manifest::install_pinned_binaries;
use crate::supervisor::CoreSupervisor;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
use tokio::sync::watch;

const PLIST_PATH: &str = "/Library/LaunchDaemons/org.networkhelper.service.plist";
const PLIST_LABEL: &str = "org.networkhelper.service";
const LAUNCHCTL_BIN: &str = "/bin/launchctl";

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

pub fn install_service(core_src: Option<&Path>) -> Result<(), String> {
    let _ = Command::new(LAUNCHCTL_BIN)
        .args(["bootout", "system", PLIST_PATH])
        .output();

    let (installed_svc, _manifest) = install_pinned_binaries(core_src)?;
    let exe_str = installed_svc.to_string_lossy();
    if exe_str.contains('\n') || exe_str.contains('\r') {
        return Err("invalid executable path containing newline".into());
    }

    let plist = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n\
         <dict>\n\
           <key>Label</key><string>{label}</string>\n\
           <key>ProgramArguments</key>\n\
           <array>\n\
             <string>{exe}</string>\n\
             <string>run</string>\n\
           </array>\n\
           <key>RunAtLoad</key><true/>\n\
           <key>KeepAlive</key><true/>\n\
         </dict>\n\
         </plist>\n",
        label = PLIST_LABEL,
        exe = escape_xml(&exe_str),
    );

    std::fs::write(PLIST_PATH, plist)
        .map_err(|e| format!("write {} (root/sudo required): {}", PLIST_PATH, e))?;
    let _ = std::fs::set_permissions(PLIST_PATH, std::fs::Permissions::from_mode(0o644));

    let out = Command::new(LAUNCHCTL_BIN)
        .args(["bootstrap", "system", PLIST_PATH])
        .output()
        .map_err(|e| format!("launchctl bootstrap: {}", e))?;
    if !out.status.success() {
        return Err(format!(
            "launchctl bootstrap failed: {}",
            String::from_utf8_lossy(&out.stderr)
        ));
    }
    Ok(())
}

pub fn uninstall_service() -> Result<(), String> {
    let _ = Command::new(LAUNCHCTL_BIN)
        .args(["bootout", "system", PLIST_PATH])
        .output();
    if let Err(e) = std::fs::remove_file(PLIST_PATH) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("remove {}: {}", PLIST_PATH, e));
        }
    }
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
