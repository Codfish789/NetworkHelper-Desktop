use crate::ipc::{serve_ipc, wait_shutdown_signal};
use crate::logging::service_logs_dir;
use crate::manifest::{cleanup_installed_artifacts, install_pinned_binaries};
use crate::security::ensure_secure_dir;
use crate::security::unix_sec::{chmod_path, chown_path};
use crate::supervisor::CoreSupervisor;
use networkhelper_service_protocol::SERVICE_DESCRIPTION;
use std::io::Write;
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

pub fn render_systemd_unit(exe_str: &str) -> Result<String, String> {
    if exe_str.contains('\n') || exe_str.contains('\r') {
        return Err("invalid executable path containing newline".into());
    }
    Ok(format!(
        "[Unit]\n\
         Description={desc}\n\
         After=network-online.target\n\
         Wants=network-online.target\n\n\
         [Service]\n\
         Type=simple\n\
         User=root\n\
         RuntimeDirectory=networkhelper-service networkhelper-core\n\
         RuntimeDirectoryMode=0750\n\
         ExecStart=\"{exe}\" run\n\
         Restart=always\n\
         RestartSec=3\n\
         TimeoutStopSec=15\n\
         LimitNOFILE=65536\n\
         UMask=0077\n\
         PrivateTmp=true\n\
         ProtectSystem=strict\n\
         ProtectHome=read-only\n\
         ProtectKernelTunables=true\n\
         ProtectKernelModules=true\n\
         ProtectControlGroups=true\n\
         ReadWritePaths=/var/lib/networkhelper-core /var/lib/networkhelper-service/logs /etc -/usr/local/share/ca-certificates -/usr/share/pki/trust/anchors -/etc/pki/ca-trust -/etc/ca-certificates\n\
         CapabilityBoundingSet=CAP_NET_ADMIN CAP_NET_BIND_SERVICE CAP_NET_RAW CAP_DAC_OVERRIDE CAP_CHOWN CAP_FOWNER CAP_SETGID CAP_SETUID\n\n\
         [Install]\n\
         WantedBy=multi-user.target\n",
        desc = SERVICE_DESCRIPTION,
        exe = escape_systemd_arg(exe_str),
    ))
}

pub fn install_service(
    core_src: Option<&Path>,
    allowed_sid: Option<&str>,
    allowed_uid: Option<u32>,
) -> Result<(), String> {
    check_conflicting_tui_service()?;
    // Pre-validate install arguments and source core binary BEFORE stopping any running service.
    crate::manifest::validate_install_args(core_src, allowed_sid, allowed_uid)?;
    let _ = run_systemctl(&["stop", "networkhelper-service.service"]);
    let (installed_svc, _manifest) = install_pinned_binaries(core_src, allowed_sid, allowed_uid)?;
    // Pre-create root-only service logs directory (0700, root:root) so ProtectSystem=strict
    // can bind-mount ReadWritePaths=/var/lib/networkhelper-service/logs while keeping
    // /var/lib/networkhelper-service/service-manifest.json read-only.
    ensure_secure_dir(&service_logs_dir(), true)?;
    let exe_str = installed_svc.to_string_lossy();
    let unit = render_systemd_unit(&exe_str)?;

    let unit_path = Path::new(SYSTEMD_UNIT_PATH);
    let tmp_path = unit_path.with_extension(format!("service.tmp.{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp_path);
    {
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| {
                format!(
                    "create {} (root/pkexec required): {}",
                    tmp_path.display(),
                    e
                )
            })?;
        f.write_all(unit.as_bytes())
            .map_err(|e| format!("write {}: {}", tmp_path.display(), e))?;
        f.sync_all()
            .map_err(|e| format!("sync {}: {}", tmp_path.display(), e))?;
    }
    if let Err(e) = chown_path(&tmp_path, 0, 0).and_then(|_| chmod_path(&tmp_path, 0o644)) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp_path, unit_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("install {}: {}", SYSTEMD_UNIT_PATH, e));
    }

    run_systemctl(&["daemon-reload"])?;
    run_systemctl(&["enable", "networkhelper-service.service"])?;
    run_systemctl(&["restart", "networkhelper-service.service"])?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn systemd_unit_allows_service_logs_readwrite_while_keeping_manifest_dir_readonly() {
        let unit = render_systemd_unit("/usr/libexec/networkhelper/networkhelper-service")
            .expect("render unit");
        assert!(unit.contains("ProtectSystem=strict\n"));
        assert!(unit.contains(
            "ReadWritePaths=/var/lib/networkhelper-core /var/lib/networkhelper-service/logs "
        ));
        assert!(!unit.contains("ReadWritePaths=/var/lib/networkhelper-service "));
        assert!(render_systemd_unit("/bad/path\nExecStart=/bin/sh").is_err());
    }
}
