# Changelog

## [1.2.0] - 2026-11-25

### Security
- Hardened `networkhelper-service` filesystem integrity across the full ancestor chain (Windows `FILE_ATTRIBUTE_REPARSE_POINT` checks and `OWNER_SECURITY_INFORMATION` ownership reclamation to `SYSTEM`/`Administrators`; Unix component-by-component creation and ancestor symlink/owner/mode enforcement).
- Fixed Windows DACL ACE inspection to inspect `ACE_HEADER` first, fail closed on `GetAce`/`sid_to_string` errors or unexpected object/compound allow ACEs, and include `DELETE` and `FILE_DELETE_CHILD` in `WRITE_MASK`.
- Hardened Windows Service Named Pipe SDDL: accepted strictly validated Entra ID (`S-1-12-1-...`) SIDs alongside `S-1-5-21-...`, failed closed to `SY`/`BA`-only when no valid client SID is configured (eliminating the `IU` fallback), and upgraded mandatory label to `S:(ML;;NWNR;;;ME)`.
- Eliminated Windows 0-instance pipe-squatting gap by pre-creating replacement pipe instances before dropping failed handles; added `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` on Tauri pipe clients; replaced MT-unsafe Unix `getpwuid` and `umask` mutation with `getpwuid_r` and pre-hardened parent directories; added `Origin` rejection and security headers on Service IPC.
- Hardened manifest & binary staging (`O_NOFOLLOW`/reparse-point checks, 256 MiB streaming copy, exclusive `create_new` temp files with `sync_all`, ACL enforcement on in-place reinstalls, `dataDir` ACL checks, Windows `MOVEFILE_DELAY_UNTIL_REBOOT` self-cleanup).
- Hardened Tauri `core_client` & `service_bridge`: canonical origin-only `validate_endpoint_url`, local-only `validate_ipc_path` blocking remote UNC pipes (`\\attacker\pipe\...`), 16 MiB bounded HTTP responses, 30s IPC timeouts, PID-verified `stop_user_sidecar_graceful`, stricter `require_non_empty_id`, elevation stderr capture, and narrowed `capabilities/default.json` to event listeners only.

### Added
- Added macOS `src-tauri/icons/icon.icns` and release sidecar bundling config (`src-tauri/tauri.release.conf.json`) with 6-target service builds, installer checksums, and provenance attestations in `release.yml`.
- Added Root CA rotation (`POST /api/v1/ca/rotate` + ProxyPage button & expiry display), Endpoint Reset to Auto-Discovery (`reset_core_endpoint`), ServicePage supervisor `restartCount` & `lastError` banner, RulesPage inline editing (`patchRule`) & `staticIPs` field, and destructive-action confirmations across all 4 locales.

### Fixed
- Fixed supervisor watchdog boot-failure recovery, manual start circuit-breaker reset, bounded UTF-8-safe stderr draining, direct Windows `raw_handle()` Job Object assignment, Linux `PR_SET_PDEATHSIG` `getppid()` race, Unix `SIGTERM` graceful fallback, and PID validation on `/service/v1/core/endpoint`.
- Fixed SSE `ep_watch.borrow_and_update()` self-cancellation, monotonic `refreshSeq` in `App.tsx`, Health Check modal filtering (`source === "desktop"`), dirty-form tracking on all Scheduler & Settings controls, macOS `AppleLanguages` detection, and `RUST_LOG` `EnvFilter` override handling.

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
