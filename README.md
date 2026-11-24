# NetworkHelper-Desktop

> Cross-platform desktop workbench for `NetworkHelper-Core` built with **Tauri 2 + Rust + React 19** and a dedicated **SYSTEM-level privilege service (`networkhelper-service`)**.

## Operating Modes

- **Hosts Optimize Only**: Modifies the system hosts file directly to point domains to the fastest verified IP.
- **SNI Guard Only**: Performs anti-SNI blocking only through the local loopback TLS proxy without latency probing or IP acceleration.
- **Hosts Optimize + SNI Guard**: Combines fastest-IP edge optimization with anti-SNI blocking over the local loopback TLS proxy.

## Architecture

`NetworkHelper-Desktop` separates desktop UI presentation from privileged OS operations and from core networking:

1. **SYSTEM-Level Service (`crates/networkhelper-service`, Rust)**:
   - **Windows**: Native Windows Service Control Manager (SCM) daemon running as `LocalSystem` (`windows-service`).
   - **Linux**: System-wide `systemd` unit (`/etc/systemd/system/networkhelper-service.service`) running as `root` with `pkexec` elevation.
   - **macOS**: System-wide `launchd` LaunchDaemon (`/Library/LaunchDaemons/org.networkhelper.service.plist`) running as `root` with `osascript` elevation.
   - Supervises `networkhelper-core` in privileged `--mode service` so hosts updates, DNS cache flushes, Root CA installation, and port `127.0.0.1:443` binding work without repeated UAC/sudo prompts. Closing or restarting the desktop window leaves `NetworkHelper-Core` running uninterrupted.
2. **Tauri 2 Native Shell (`src-tauri`, Rust)**:
   - Cross-platform native window, live-localized system tray (`en-US`, `zh-CN`, `zh-TW`, `ja-JP`), single-instance guard, autostart integration, typed async Control API v1 client (`Accept-Language` forwarding) + SSE real-time event forwarder, and dual **Service Mode / User Sidecar Mode** orchestration.
3. **React 19 + TypeScript Workbench (`src/`)**:
   - Operating Modes switches (`Hosts Optimize`, `SNI Guard`, Combined), Overview & Active Hosts, Rules & Group Batch Toggle + Pack Import/Export, Cloud Subscriptions (periodic remote HTTP(S) rule pulls with automatic local apply), Preview-then-Commit Diff Modal, Probe Results & SNI Diagnostics, DNS Resolvers Benchmark, Local Proxy & Root CA Trust, Dual-Cycle Scheduler & Configurable Scheduled IP-List Auto-Update (interval + attempts per interval + custom IP feeds), SYSTEM Service Control Center, Doctor Diagnostics, Live Logs, Settings, Dark/Light theme, and complete 4-locale i18n (`en-US`, `zh-CN`, `zh-TW`, `ja-JP`, plus `auto`).

## Development

```bash
npm install
npm test
npm run build
cargo test --workspace
npm run tauri dev
```
