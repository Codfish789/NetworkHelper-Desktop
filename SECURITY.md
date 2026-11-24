# Security Policy

- **Least-Privilege Separation**: The Tauri 2 WebView runs completely unprivileged with a strict least-privilege capability manifest (`src-tauri/capabilities/default.json`) and a hardened Content Security Policy (`object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`).
- **Hardened SYSTEM Service (`networkhelper-service`)**:
  - Exposes **zero TCP ports**: communicates strictly over OS-authenticated local IPC (`\\.\pipe\networkhelper-service` on Windows, `/run/networkhelper-service/service.sock` on Linux, `/var/run/networkhelper-service/service.sock` on macOS).
  - Enforces OS-level peer authentication: Windows protected SDDL DACLs with Medium Mandatory Integrity Label (`S:(ML;;NW;;;ME)`) blocking Low-Integrity and AppContainer sandboxes; Unix `0750`/`0660` permissions plus kernel `SO_PEERCRED` / `getpeereid` UID verification.
  - Verifies the root/Administrator-owned `service-manifest.json`, directory & binary write-protection ACLs, canonical containment inside the privileged install directory, and constant-time SHA-256 integrity across a single open handle (closing TOCTOU windows) before spawning `networkhelper-core --mode service`.
  - Exposes strictly constrained lifecycle verbs (`healthz`, `status`, `start`, `stop`, `restart`, `endpoint`) with zero client-supplied binary paths or command flags.
- **Native OS Elevation**: Uses native Win32 `ShellExecuteExW` (`runas`), Linux `pkexec`, and macOS `osascript` (with strict control-character validation) for one-time install/uninstall.
- **Zero WebView Secret Exposure**: Core Bearer tokens stay strictly inside the Rust backend (`get_core_endpoint` returns `secretConfigured: boolean` only), and cleartext `http://` endpoints are restricted to loopback (`https://` required for remote hosts, with HTTP redirects and ambient proxies disabled).
