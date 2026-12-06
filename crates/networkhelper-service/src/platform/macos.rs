use crate::ipc::{serve_ipc, wait_shutdown_signal};
use crate::manifest::{cleanup_installed_artifacts, install_pinned_binaries};
use crate::security::unix_sec::{chmod_path, chown_path};
use crate::supervisor::CoreSupervisor;
use std::io::Write;
use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};
use tokio::sync::watch;

const PLIST_PATH: &str = "/Library/LaunchDaemons/org.networkhelper.service.plist";
const TUI_CONFLICT_PLIST_PATH: &str = "/Library/LaunchDaemons/org.networkhelper.core.plist";
const PLIST_LABEL: &str = "org.networkhelper.service";
const LAUNCHCTL_BIN: &str = "/bin/launchctl";

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn check_conflicting_tui_daemon() -> Result<(), String> {
    if Path::new(TUI_CONFLICT_PLIST_PATH).exists() {
        return Err(
            "Conflicting TUI LaunchDaemon 'org.networkhelper.core.plist' is installed; run 'sudo nhctl service uninstall' first to prevent port/dataDir conflicts."
                .into(),
        );
    }
    Ok(())
}

fn bootout_and_wait() {
    let _ = Command::new(LAUNCHCTL_BIN)
        .args(["bootout", "system", PLIST_PATH])
        .output();
    let deadline = Instant::now() + Duration::from_secs(16);
    while Instant::now() < deadline {
        let still_loaded = Command::new(LAUNCHCTL_BIN)
            .args(["print", &format!("system/{}", PLIST_LABEL)])
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !still_loaded {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

pub fn install_service(
    core_src: Option<&Path>,
    allowed_sid: Option<&str>,
    allowed_uid: Option<u32>,
) -> Result<(), String> {
    check_conflicting_tui_daemon()?;
    // Pre-validate install arguments and source core binary BEFORE stopping any running LaunchDaemon.
    crate::manifest::validate_install_args(core_src, allowed_sid, allowed_uid)?;
    bootout_and_wait();

    let (installed_svc, _manifest) = install_pinned_binaries(core_src, allowed_sid, allowed_uid)?;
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
           <key>ThrottleInterval</key><integer>5</integer>\n\
           <key>Umask</key><integer>63</integer>\n\
           <key>ExitTimeOut</key><integer>15</integer>\n\
         </dict>\n\
         </plist>\n",
        label = PLIST_LABEL,
        exe = escape_xml(&exe_str),
    );

    let plist_path = Path::new(PLIST_PATH);
    let tmp_path = plist_path.with_extension(format!("plist.tmp.{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp_path);
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("create {} (root/sudo required): {}", tmp_path.display(), e))?;
        f.write_all(plist.as_bytes())
            .map_err(|e| format!("write {}: {}", tmp_path.display(), e))?;
        f.sync_all()
            .map_err(|e| format!("sync {}: {}", tmp_path.display(), e))?;
    }
    if let Err(e) = chown_path(&tmp_path, 0, 0).and_then(|_| chmod_path(&tmp_path, 0o644)) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp_path, plist_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("install {}: {}", PLIST_PATH, e));
    }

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
    bootout_and_wait();
    if let Err(e) = std::fs::remove_file(PLIST_PATH) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("remove {}: {}", PLIST_PATH, e));
        }
    }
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
