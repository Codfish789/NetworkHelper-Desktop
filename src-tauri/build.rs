fn main() {
    // Desktop runs least-privileged (`asInvoker`) on Windows and delegates privileged
    // hosts/CA/proxy operations to the installed `NetworkHelperService` LocalSystem daemon
    // over OS-authenticated local IPC (eliminating per-launch UAC prompts and WebView2
    // elevated-sandbox/AppContainer conflicts).
    tauri_build::build();
}
