# Changelog

## [1.0.0-alpha.1] - 2026-11-24

### Added
- Rust Cargo workspace separating the SYSTEM-level `networkhelper-service` daemon from the Tauri 2 desktop application (`src-tauri`).
- Cross-platform SYSTEM service support: Windows SCM (`LocalSystem`), Linux `systemd` (`root`), and macOS `launchd` (`root`).
- Operating Modes controls (`Hosts Optimize`, `SNI Guard`, and Combined mode) in the Overview, Topbar, and Settings views.
- Tauri 2 native desktop shell with system tray, single-instance guard, Control API v1 async client, live SSE event forwarding, and Service-vs-Sidecar mode switching.
- React 19 + TypeScript + Tailwind CSS v4 Network Workbench covering Overview, Preview-then-Commit diff modal, Rules & Groups, Cloud Subscriptions (periodic pull & auto-apply), Probe Results & SNI diagnostics, Resolvers, Proxy & Root CA, Dual-Cycle Scheduler & Scheduled IP-List Auto-Update (configurable interval & attempt count), SYSTEM Service Center, Doctor, Live Logs, and Settings (Dark/Light).
- Full 4-locale internationalization (`en-US`, `zh-CN`, `zh-TW`, `ja-JP`, plus `auto`) across all React pages, modals, toasts, live-updating native OS system tray menu, and Core `Accept-Language` / `config.language` synchronization.
