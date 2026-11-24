mod ipc;
mod platform;
mod protocol;
mod supervisor;

use std::process::ExitCode;
use tokio::sync::watch;
use tracing_subscriber::EnvFilter;

fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse().unwrap()))
        .init();

    let cmd = std::env::args().nth(1).unwrap_or_else(|| "run".to_string());
    match cmd.as_str() {
        "install" => match platform::install_service() {
            Ok(()) => {
                println!("Installed and started SYSTEM service ({}).", protocol::SERVICE_NAME);
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("Service install failed: {}", e);
                ExitCode::FAILURE
            }
        },
        "uninstall" | "remove" => match platform::uninstall_service() {
            Ok(()) => {
                println!("Uninstalled SYSTEM service ({}).", protocol::SERVICE_NAME);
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
                    let _ = tokio::signal::ctrl_c().await;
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
                "Unknown command '{}'. Usage: networkhelper-service [install|uninstall|run|service-main|version]",
                other
            );
            ExitCode::from(2)
        }
    }
}
