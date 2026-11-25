mod ipc;
mod manifest;
mod platform;
mod security;
mod supervisor;

use networkhelper_service_protocol::{SERVICE_NAME, SERVICE_PROTOCOL_VERSION};
use std::path::PathBuf;
use std::process::ExitCode;
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;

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

fn main() -> ExitCode {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::fmt().with_env_filter(filter).init();

    let all_args: Vec<String> = std::env::args().collect();
    let cmd = all_args.get(1).map(|s| s.as_str()).unwrap_or("run");
    let extra = if all_args.len() > 2 {
        &all_args[2..]
    } else {
        &[]
    };

    match cmd {
        "install" => {
            let parsed = match parse_install_args(extra) {
                Ok(p) => p,
                Err(e) => {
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
                    println!(
                        "Installed and started pinned SYSTEM service ({}).",
                        SERVICE_NAME
                    );
                    ExitCode::SUCCESS
                }
                Err(e) => {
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
