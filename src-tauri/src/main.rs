#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(target_os = "macos")]
    if networkhelper_desktop_lib::maybe_run_macos_sidecar_watchdog() {
        return;
    }
    networkhelper_desktop_lib::run();
}
