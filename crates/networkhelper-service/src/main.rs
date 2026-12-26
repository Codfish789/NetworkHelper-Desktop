mod core_updater;
mod ipc;
mod logging;
mod manifest;
mod platform;
mod security;
mod supervisor;

use networkhelper_service_protocol::{SERVICE_NAME, SERVICE_PROTOCOL_VERSION};
use std::path::PathBuf;
use std::process::ExitCode;
use tokio::sync::watch;

#[derive(Default)]
struct InstallArgs {
    core_src: Option<PathBuf>,
    allowed_sid: Option<String>,
    allowed_uid: Option<u32>,
}

fn parse_install_args(args: &[String]) -> Result<InstallArgs, String> {
    let mut out = InstallArgs::default();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if a == "--core-src" {
            let val = args.get(i + 1).ok_or("--core-src requires a path")?;
            out.core_src = Some(PathBuf::from(val));
            i += 2;
        } else if let Some(rest) = a.strip_prefix("--core-src=") {
            out.core_src = Some(PathBuf::from(rest));
            i += 1;
        } else if a == "--allowed-sid" {
            let val = args.get(i + 1).ok_or("--allowed-sid requires a SID")?;
            out.allowed_sid = Some(val.clone());
            i += 2;
        } else if let Some(rest) = a.strip_prefix("--allowed-sid=") {
            out.allowed_sid = Some(rest.to_string());
            i += 1;
        } else if a == "--allowed-uid" {
            let val = args.get(i + 1).ok_or("--allowed-uid requires a UID")?;
            out.allowed_uid = Some(
                val.parse::<u32>()
                    .map_err(|_| format!("invalid --allowed-uid '{}'", val))?,
            );
            i += 2;
        } else if let Some(rest) = a.strip_prefix("--allowed-uid=") {
            out.allowed_uid = Some(
                rest.parse::<u32>()
                    .map_err(|_| format!("invalid --allowed-uid '{}'", rest))?,
            );
            i += 1;
        } else {
            return Err(format!("unknown install flag '{}'", a));
        }
    }
    Ok(out)
}

const MAX_INSTALL_DIAGNOSTIC_LOG_BYTES: u64 = 2 * 1024 * 1024;

fn append_install_diagnostic_log_to(
    log_dir: &std::path::Path,
    level: &str,
    msg: &str,
) -> Result<(), String> {
    use std::io::Write;
    security::ensure_secure_dir(log_dir, true)?;
    let log_file = log_dir.join("service-install.log");
    let ts = logging::format_utc_timestamp(std::time::SystemTime::now());
    let clean_level = logging::sanitize_log_text(level);
    let clean_msg = logging::sanitize_log_text(&logging::scrub_secrets(msg));
    let line = format!("{} [{}] {}\n", ts, clean_level, clean_msg);

    let (mut f, size) = logging::open_secure_log_file(&log_file)?;
    if size > 0 && size.saturating_add(line.len() as u64) > MAX_INSTALL_DIAGNOSTIC_LOG_BYTES {
        drop(f);
        let backup = log_dir.join("service-install.log.1");
        if logging::verify_safe_backup_slot(&backup)? {
            let _ = std::fs::remove_file(&backup);
        }
        if logging::verify_safe_backup_slot(&log_file)?
            && std::fs::rename(&log_file, &backup).is_err()
        {
            // Keep size strictly bounded if rotation is transiently blocked.
            return Ok(());
        }
        let (mut rotated_f, rotated_size) = logging::open_secure_log_file(&log_file)?;
        if rotated_size.saturating_add(line.len() as u64) > MAX_INSTALL_DIAGNOSTIC_LOG_BYTES {
            return Ok(());
        }
        rotated_f
            .write_all(line.as_bytes())
            .and_then(|_| rotated_f.flush())
            .map_err(|e| format!("write {}: {}", log_file.display(), e))?;
        return Ok(());
    }

    f.write_all(line.as_bytes())
        .and_then(|_| f.flush())
        .map_err(|e| format!("write {}: {}", log_file.display(), e))
}

fn append_install_diagnostic_log(level: &str, msg: &str) {
    let log_dir = logging::service_logs_dir();
    let _ = append_install_diagnostic_log_to(&log_dir, level, msg);
}

fn main() -> ExitCode {
    let all_args: Vec<String> = std::env::args().collect();
    let cmd = all_args.get(1).map(|s| s.as_str()).unwrap_or("run");
    let extra = if all_args.len() > 2 {
        &all_args[2..]
    } else {
        &[]
    };

    // Only initialize persistent rotating file logging for daemon execution modes;
    // short-lived / non-elevated CLI invocations (`version`, `install`, etc.) stay stderr-only.
    logging::init_tracing(matches!(cmd, "run" | "service-main"));

    match cmd {
        "install" => {
            let parsed = match parse_install_args(extra) {
                Ok(p) => p,
                Err(e) => {
                    append_install_diagnostic_log("ERROR", &format!("Invalid install args: {}", e));
                    eprintln!("Invalid install arguments: {}", e);
                    return ExitCode::from(2);
                }
            };
            match platform::install_service(
                parsed.core_src.as_deref(),
                parsed.allowed_sid.as_deref(),
                parsed.allowed_uid,
            ) {
                Ok(()) => {
                    append_install_diagnostic_log(
                        "INFO",
                        &format!(
                            "Installed and started pinned SYSTEM service ({}) into {}",
                            SERVICE_NAME,
                            networkhelper_service_protocol::default_install_bin_dir().display()
                        ),
                    );
                    println!(
                        "Installed and started pinned SYSTEM service ({}).",
                        SERVICE_NAME
                    );
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    append_install_diagnostic_log(
                        "ERROR",
                        &format!("Service install failed: {}", e),
                    );
                    eprintln!("Service install failed: {}", e);
                    ExitCode::FAILURE
                }
            }
        }
        "uninstall" | "remove" => match platform::uninstall_service() {
            Ok(()) => {
                println!("Uninstalled SYSTEM service ({}).", SERVICE_NAME);
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("Service uninstall failed: {}", e);
                ExitCode::FAILURE
            }
        },
        "service-main" => match platform::run_as_os_service() {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("Service dispatcher failed: {}", e);
                ExitCode::FAILURE
            }
        },
        "run" => {
            let rt = match tokio::runtime::Runtime::new() {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("tokio runtime error: {}", e);
                    return ExitCode::FAILURE;
                }
            };
            let res = rt.block_on(async {
                let (tx, rx) = watch::channel(false);
                tokio::spawn(async move {
                    ipc::wait_shutdown_signal().await;
                    let _ = tx.send(true);
                });
                ipc::serve_ipc(supervisor::CoreSupervisor::new(None), rx, None).await
            });
            match res {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("service IPC error: {}", e);
                    ExitCode::FAILURE
                }
            }
        }
        "version" | "--version" | "-v" => {
            println!(
                "networkhelper-service {} (protocol v{}, {}/{})",
                env!("CARGO_PKG_VERSION"),
                SERVICE_PROTOCOL_VERSION,
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            ExitCode::SUCCESS
        }
        other => {
            eprintln!(
                "Unknown command '{}'. Usage: networkhelper-service [install [--core-src <path>] [--allowed-sid <sid>] [--allowed-uid <uid>]|uninstall|run|service-main|version]",
                other
            );
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(1);

    struct TestDirCleanup(PathBuf);
    impl Drop for TestDirCleanup {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let id = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        #[cfg(target_os = "windows")]
        let base = if crate::security::win::is_process_elevated() {
            networkhelper_service_protocol::windows_program_data_dir()
        } else {
            std::env::temp_dir()
        };
        #[cfg(not(target_os = "windows"))]
        let base = std::env::temp_dir();

        let dir = base.join(format!(
            "NetworkHelper-MainTest-{}-{}-{}",
            tag,
            std::process::id(),
            id
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn install_diagnostic_log_scrubs_secrets_escapes_crlf_and_rejects_hardlinks() {
        let root = temp_dir("install-log");
        let _cleanup1 = TestDirCleanup(root.clone());
        let log_dir = root.join("logs");

        append_install_diagnostic_log_to(
            &log_dir,
            "ERROR",
            "Bearer topsecret123\r\n[INFO] forged\x1b[31m",
        )
        .expect("write install log");

        let log_file = log_dir.join("service-install.log");
        let content = std::fs::read_to_string(&log_file).unwrap();
        assert_eq!(content.lines().count(), 1);
        assert!(content.contains("Bearer [REDACTED]"));
        assert!(!content.contains("topsecret123"));
        assert!(content.contains("\\r\\n[INFO] forged\\x1b[31m"));

        // Hardlinked service-install.log must be rejected.
        let root2 = temp_dir("install-log-hardlink");
        let _cleanup2 = TestDirCleanup(root2.clone());
        let log_dir2 = root2.join("logs");
        std::fs::create_dir_all(&log_dir2).unwrap();
        let victim = root2.join("victim.txt");
        std::fs::write(&victim, "original").unwrap();
        let linked = log_dir2.join("service-install.log");
        if std::fs::hard_link(&victim, &linked).is_ok() {
            let err = append_install_diagnostic_log_to(&log_dir2, "INFO", "hello").unwrap_err();
            assert!(err.contains("hardlinked"), "unexpected err: {}", err);
            assert_eq!(std::fs::read_to_string(&victim).unwrap(), "original");
        }
    }
}
