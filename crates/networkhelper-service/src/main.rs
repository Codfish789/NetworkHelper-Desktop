mod ipc;
mod manifest;
mod platform;
mod protocol;
mod supervisor;

use std::path::PathBuf;
use std::process::ExitCode;
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;

fn parse_core_src(args: &[String]) -> Option<PathBuf> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--core-src" && i + 1 < args.len() {
            return Some(PathBuf::from(&args[i + 1]));
        }
        if let Some(rest) = args[i].strip_prefix("--core-src=") {
            return Some(PathBuf::from(rest));
        }
        i += 1;
    }
    None
}

fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse().unwrap()))
        .init();

    let all_args: Vec<String> = std::env::args().collect();
    let cmd = all_args.get(1).map(|s| s.as_str()).unwrap_or("run");
    let extra = if all_args.len() > 2 {
        &all_args[2..]
    } else {
        &[]
    };

    match cmd {
        "install" => {
            let core_src = parse_core_src(extra);
            match platform::install_service(core_src.as_deref()) {
                Ok(()) => {
                    println!(
                        "Installed and started pinned SYSTEM service ({}).",
                        protocol::SERVICE_NAME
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
                println!(
                    "Uninstalled SYSTEM service ({}).",
                    protocol::SERVICE_NAME
                );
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
                ipc::serve_ipc(supervisor::CoreSupervisor::new(None), rx).await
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
                protocol::SERVICE_PROTOCOL_VERSION,
                std::env::consts::OS,
                std::env::consts::ARCH
            );
            ExitCode::SUCCESS
        }
        other => {
            eprintln!(
                "Unknown command '{}'. Usage: networkhelper-service [install [--core-src <path>]|uninstall|run|service-main|version]",
                other
            );
            ExitCode::from(2)
        }
    }
}
