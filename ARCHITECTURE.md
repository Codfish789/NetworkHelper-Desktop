# NetworkHelper-Desktop Architecture

```
┌──────────────────────────────────────────────────────────┐
│ React 19 + TypeScript Workbench UI (src/)                │
│  Overview · Rules · Results · Resolvers · Proxy/CA ·     │
│  Scheduler · System Service · Doctor · Logs · Settings   │
└───────────────────────────┬──────────────────────────────┘
                            │ Tauri 2 IPC (invoke / listen)
┌───────────────────────────▼──────────────────────────────┐
│ Tauri 2 Native Rust Shell (src-tauri/)                   │
│  Tray · Single Instance · Autostart · SSE Forwarder ·    │
│  CoreClient (Control API v1) · ServiceBridge             │
└─────────────┬──────────────────────────┬─────────────────┘
              │ Control API v1           │ Service IPC v1 (loopback + secret)
              │ (HTTP/SSE / IPC)         ▼
              │              ┌─────────────────────────────┐
              │              │ networkhelper-service       │
              │              │ SYSTEM / root OS Daemon     │
              │              │ (SCM / systemd / launchd)   │
              │              └──────────────┬──────────────┘
              │                             │ supervises (--mode service)
              ▼                             ▼
┌──────────────────────────────────────────────────────────┐
│ NetworkHelper-Core (Independent Go Binary / Repository)  │
└──────────────────────────────────────────────────────────┘
```

## Key Invariants
- Zero networking/DNS/MITM/hosts implementation lives inside `NetworkHelper-Desktop`.
- Service Mode enables zero-prompt privileged operations while keeping the React WebView unprivileged under Tauri 2 strict capability ACLs.
- Closing the desktop GUI never terminates a service-managed `NetworkHelper-Core` instance.
