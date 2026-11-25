# Security Policy

- **Least-Privilege Separation**: The Tauri 2 WebView runs completely unprivileged with a strict least-privilege capability manifest (`src-tauri/capabilities/default.json` permitting event listening only) and a hardened Content Security Policy (`object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`).
- **Hardened SYSTEM Service (`networkhelper-service`)**:
  - Exposes **zero TCP ports**: communicates strictly over OS-authenticated local IPC (`\\.\pipe\networkhelper-service` on Windows, `/run/networkhelper-service/service.sock` on Linux, `/var/run/networkhelper-service/service.sock` on macOS).
  - Enforces OS-level peer authentication: Windows protected SDDL DACLs with Medium Mandatory Integrity Label (`S:(ML;;NWNR;;;ME)`), strictly validated local/domain (`S-1-5-21-...`) or Entra ID (`S-1-12-1-...`) user SID (failing closed to `SY`/`BA`-only), and `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` on pipe clients; Unix `0750`/`0660` permissions plus kernel `SO_PEERCRED` / `getpeereid` UID verification.
  - Verifies the root/Administrator-owned `service-manifest.json`, full ancestor non-reparse/non-symlink chains, directory & binary write/delete-protection ACLs (including `dataDir`), canonical containment inside the privileged install directory, and constant-time SHA-256 integrity across a single open handle (closing TOCTOU windows) before spawning `networkhelper-core --mode service`.
  - Exposes strictly constrained lifecycle verbs (`healthz`, `status`, `start`, `stop`, `restart`, `endpoint`) with `Origin` rejection, `no-store`/`nosniff`/`DENY` headers, and zero client-supplied binary paths or command flags.
- **Native OS Elevation**: Uses native Win32 `ShellExecuteExW` (`runas`), Linux `pkexec`, and macOS `osascript` (with strict control-character validation) for one-time install/uninstall.
- **Zero WebView Secret Exposure**: Core Bearer tokens stay strictly inside the Rust backend (`get_core_endpoint` returns `secretConfigured: boolean` only), cleartext `http://` endpoints are restricted to origin-only loopback (`https://` required for remote hosts, with HTTP redirects and ambient proxies disabled, 16 MiB bounded responses, and local-only IPC path validation blocking remote UNC pipes).

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories on this repository. Include reproduction steps, OS/architecture, and affected version. Do not disclose vulnerabilities publicly prior to remediation.
