# Changelog

## [1.1.0] - 2026-11-24

### Security
- Extracted shared `networkhelper-service-protocol` workspace crate and unified macOS Service IPC under `/var/run/networkhelper-service/service.sock`.
- Enforced OS-authenticated Service IPC ACLs: Windows protected SDDL with Medium Mandatory Integrity Label (`S:(ML;;NW;;;ME)`) and recorded user SID; Unix `0750`/`0660` umask-safe bind with kernel `peer_cred()` UID verification.
- Replaced PowerShell UAC elevation with native Win32 `ShellExecuteExW` (`runas`) running off the async executor with exact `CommandLineToArgvW` quoting and exit-code propagation.
- Hardened `service-manifest.json` and pinned Core binary verification with protected Windows/Unix write-ACL checks, atomic binary installation, and TOCTOU-closing non-write-shared handle pinning.
- Eliminated plaintext Core Bearer secret exposure to the React WebView (`secretConfigured` boolean only), restricted cleartext `http://` endpoints strictly to loopback (`Policy::none()` redirects & `no_proxy()`), disabled arbitrary release sidecar binary paths, removed unused autostart plugin, and narrowed Tauri capabilities + CSP.

### Changed
- Fixed supervisor crash-detection reaping race, added automatic verified Core startup on service boot, Windows Job Object / Linux `PR_SET_PDEATHSIG` child cleanup, native Windows SCM `ServiceManager` lifecycle, and cross-OS mutual exclusion against TUI-installed services.
- Hardened React 19 UI with `ErrorBoundary`, React StrictMode safe Tauri event cleanup, reconnect refresh, `job.failed` toasts, Health Check & Subscription Preview diff modals, Ed25519 subscription editing via `PATCH`, persisted theme, dirty-form guards, and light-mode contrast fixes.

## [1.0.0-alpha.1] - 2026-11-24

### Added
- Rust Cargo workspace separating the SYSTEM-level `networkhelper-service` daemon from the Tauri 2 desktop application (`src-tauri`).
- Cross-platform SYSTEM service support: Windows SCM (`LocalSystem`), Linux `systemd` (`root`), and macOS `launchd` (`root`).
- Operating Modes controls (`Hosts Optimize`, `SNI Guard`, and Combined mode) in the Overview, Topbar, and Settings views.
- Tauri 2 native desktop shell with system tray, single-instance guard, Control API v1 async client, live SSE event forwarding, and Service-vs-Sidecar mode switching.
- React 19 + TypeScript + Tailwind CSS v4 Network Workbench covering Overview, Preview-then-Commit diff modal, Rules & Groups, Cloud Subscriptions (periodic pull & auto-apply), Probe Results & SNI diagnostics, Resolvers, Proxy & Root CA, Dual-Cycle Scheduler & Scheduled IP-List Auto-Update (configurable interval & attempt count), SYSTEM Service Center, Doctor, Live Logs, and Settings (Dark/Light).
- Full 4-locale internationalization (`en-US`, `zh-CN`, `zh-TW`, `ja-JP`, plus `auto`) across all React pages, modals, toasts, live-updating native OS system tray menu, and Core `Accept-Language` / `config.language` synchronization.
