# NetworkHelper-Desktop Architecture

**English** | [简体中文](docs/i18n/zh-CN/ARCHITECTURE.md) | [繁體中文](docs/i18n/zh-TW/ARCHITECTURE.md) | [日本語](docs/i18n/ja-JP/ARCHITECTURE.md)

```
┌──────────────────────────────────────────────────────────┐
│ Minimal 5-Page React 19 + TypeScript UI (src/)           │
│  Home · Rules (Rules & Subscriptions) ·                  │
│  Proxy (SNI Guard, HTTPS CA & CDN Edge IPs) ·            │
│  Activity (Diagnostics & Live Logs) · Settings           │
└───────────────────────────┬──────────────────────────────┘
                            │ Tauri 2 IPC (invoke / listen, zero secrets)
┌───────────────────────────▼──────────────────────────────┐
│ Unprivileged Tauri 2 Native Rust Shell (src-tauri/)      │
│  Tray (with CA Trust Guard) · Single Instance ·          │
│  Verified Updater · Resilient SSE Forwarder ·            │
│  CoreClient (Control API v1) ·                           │
│  ServiceBridge (Service-First + Confined Sidecar)        │
└─────────────┬──────────────────────────┬─────────────────┘
              │ Control API v1           │ OS-Authenticated Local IPC
              │ (HTTP/SSE / Local IPC)   │ (Named Pipe + SDDL / UDS + PEERCRED)
              │                          ▼
              │              ┌─────────────────────────────┐
              │              │ networkhelper-service       │
              │              │ SYSTEM / root OS Daemon     │
              │              │ (SCM / systemd / launchd)   │
              │              └──────────────┬──────────────┘
              │                             │ supervises pinned SHA-256 binary
              ▼                             ▼
┌──────────────────────────────────────────────────────────┐
│ NetworkHelper-Core (Independent Go Binary / Repository)  │
└──────────────────────────────────────────────────────────┘
```

## Workspace Crates

- `crates/networkhelper-service-protocol`: Single source of truth for service constants, OS IPC paths, dynamic privileged install/data directories (`%ProgramFiles%` / `%ProgramData%` on Windows), Windows ACL/directory hardening helpers, and typed IPC DTOs shared by `networkhelper-service` and `src-tauri`.
- `crates/networkhelper-service`: Native `LocalSystem` / `root` daemon with crash-burst circuit breaker, Windows Job Object / Linux `PR_SET_PDEATHSIG` child containment, constant-time SHA-256 binary verification, and mutual exclusion checks against TUI-managed services.
- `src-tauri`: Unprivileged (`asInvoker`) Tauri 2 desktop shell, typed Control API v1 client, resilient SSE event forwarder, service/sidecar lifecycle bridge, structured log management, and SHA-256-verified GitHub Release updater.

## Key Invariants

- **Strict Separation of Responsibilities**: Zero networking, DNS probing, TLS/SNI proxy, or hosts-file parsing logic lives inside `NetworkHelper-Desktop`; all core engine work is delegated to `NetworkHelper-Core` over Control API v1.
- **Zero WebView Secret Exposure**: Core Bearer tokens remain exclusively inside the Rust backend, and privileged service/sidecar installation or endpoint override commands are not exposed on the WebView IPC surface.
- **Minimal 5-Page Workflow**: The UI exposes strictly `Home`, `Rules`, `Proxy`, `Activity`, and `Settings`; platform installers and `ServiceBridge` manage the bundled `networkhelper-service` and sidecar lifecycle transparently.
- **Service-First & Elevated Sidecar Confinement**: `ServiceBridge::ensure_engine_ready` prioritizes the OS-authenticated SYSTEM/root service before any file-discovered user-mode endpoint. If Desktop is ever launched elevated on Windows, it isolates WebView2 browser profiles per user under `C:\ProgramData\NetworkHelper-WebView\<user_sid>`, routes Desktop logs and update staging to admin-private `C:\ProgramData\NetworkHelper\desktop-logs` and `C:\ProgramData\NetworkHelper\updates`, and confines any fallback sidecar strictly to `--mode service --data-dir <ProgramData\NetworkHelper\core>` (never `--mode user` against `%APPDATA%`).
- **Clean Tray & Daemon Lifecycle**: Closing the desktop GUI hides to the system tray without terminating a service-managed `NetworkHelper-Core` instance, while User Sidecar children exit cleanly when the application exits.
