fn main() {
    // Re-evaluate option_env!("NH_UPDATE_PUBKEY") whenever the signing public key env var changes
    // so cached release builds never embed a stale or empty key.
    println!("cargo:rerun-if-env-changed=NH_UPDATE_PUBKEY");
    // Desktop runs least-privileged (`asInvoker`) on Windows and delegates privileged
    // hosts/CA/proxy operations to the installed `NetworkHelperService` LocalSystem daemon
    // over OS-authenticated local IPC (eliminating per-launch UAC prompts and WebView2
    // elevated-sandbox/AppContainer conflicts).
    tauri_build::build();
}
