#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(target_os = "linux")]
pub use linux::*;
#[cfg(target_os = "macos")]
pub use macos::*;
#[cfg(target_os = "windows")]
pub use windows::*;

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub fn install_service(
    _core_src: Option<&std::path::Path>,
    _allowed_sid: Option<&str>,
    _allowed_uid: Option<u32>,
) -> Result<(), String> {
    Err("SYSTEM service installation unsupported on this platform".into())
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub fn uninstall_service() -> Result<(), String> {
    Err("SYSTEM service removal unsupported on this platform".into())
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
pub fn run_as_os_service() -> Result<(), String> {
    Err("OS service dispatcher unsupported on this platform".into())
}
