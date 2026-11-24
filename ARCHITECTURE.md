# NetworkHelper-Desktop Architecture

```
┌──────────────────────────────────────────────────────────┐
│ React 19 + TypeScript Workbench UI (src/)                │
│  Overview · Rules · Subscriptions · Results · Resolvers ·│
│  Proxy/CA · Scheduler & IP Auto-Update · System Service ·│
│  Doctor · Logs & Audit · Settings                        │
└───────────────────────────┬──────────────────────────────┘
                            │ Tauri 2 IPC (invoke / listen, zero secrets)
┌───────────────────────────▼──────────────────────────────┐
│ Tauri 2 Native Rust Shell (src-tauri/)                   │
│  Tray · Single Instance · Resilient SSE Forwarder ·      │
│  CoreClient (Control API v1) · ServiceBridge (Native UAC)│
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
- `crates/networkhelper-service-protocol`: Single source of truth for service constants, OS IPC paths, privileged install/data directories, and typed IPC DTOs shared by `networkhelper-service` and `src-tauri`.
- `crates/networkhelper-service`: Native SYSTEM/root daemon with crash-burst circuit breaker, Windows Job Object / Linux `PR_SET_PDEATHSIG` child containment, and mutual exclusion checks against TUI-managed services.
- `src-tauri`: Unprivileged Tauri 2 desktop shell and Control API v1 client.

## Key Invariants
- Zero networking/DNS/MITM/hosts implementation lives inside `NetworkHelper-Desktop`.
- Service Mode enables zero-prompt privileged operations while keeping the React WebView unprivileged under Tauri 2 strict capability ACLs.
- Closing the desktop GUI never terminates a service-managed `NetworkHelper-Core` instance, while User Sidecar children exit cleanly on app exit.
