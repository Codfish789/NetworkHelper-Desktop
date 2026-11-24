# Security Policy

- **Least-Privilege Separation**: The Tauri 2 WebView runs completely unprivileged with strict capability manifests (`src-tauri/capabilities/default.json`).
- **Hardened SYSTEM Service (`networkhelper-service`)**:
  - Binds strictly to loopback (`127.0.0.1:35568`) and requires a per-install Bearer secret stored in a restricted service directory.
  - Validates the `networkhelper-core` executable path (rejecting symlinks, relative traversal, and missing files) before spawning with `--mode service`.
  - Exposes strictly constrained lifecycle verbs (`status`, `start`, `stop`, `restart`, `endpoint`) — never arbitrary command execution.
- **No Secret Leakage**: Service secrets and Core control tokens remain in the Rust backend and are never exposed to arbitrary remote origins.
