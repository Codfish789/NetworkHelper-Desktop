# NetworkHelper-Desktop

**English** | [简体中文](docs/i18n/zh-CN/README.md) | [繁體中文](docs/i18n/zh-TW/README.md) | [日本語](docs/i18n/ja-JP/README.md)

## Overview

`NetworkHelper-Desktop` is the cross-platform desktop application for [`NetworkHelper-Core`](https://github.com/Codfish789/NetworkHelper-Core), built with **Tauri 2**, **Rust**, and **React 19**. Each platform installer is self-contained and bundles both `networkhelper-core` and the privileged `networkhelper-service` daemon as Tauri sidecars (`src-tauri/tauri.release.conf.json`)—no separate core or service downloads are required.

## Working Principles

- **3-Layer Privilege-Separated Architecture**:
  1. **Unprivileged Desktop UI & Shell (`src/`, `src-tauri/`)**: Runs as a standard user (`asInvoker` on Windows; non-root on Linux/macOS) with zero networking, DNS, or hosts-editing code inside the GUI.
  2. **OS-Authenticated Local IPC (`crates/networkhelper-service-protocol/`)**: Communicates over a local Windows Named Pipe (`\\.\pipe\networkhelper-service`) or Unix Domain Socket (`/run/networkhelper-service/service.sock` on Linux, `/var/run/networkhelper-service/service.sock` on macOS) with zero exposed TCP ports.
  3. **Privileged Service & Core Supervision (`crates/networkhelper-service/`)**: Runs as `LocalSystem` (Windows SCM) or `root` (`systemd` / `launchd`), verifies the pinned `networkhelper-core` binary via SHA-256 before launch, and supervises it persistently so hosts updates, DNS cache flushes, Root CA trust, and `127.0.0.1:443` binding work without repeated UAC/sudo prompts. When the system service is not installed (for example, Linux `.AppImage` or drag-and-drop macOS `.dmg`), the desktop shell automatically falls back to **User Sidecar Mode**.
- **Operating Modes & SNI Strategies**:
  - **Hosts Optimize Only**: Probes candidate IPs and updates the system hosts file directly to route domains to the fastest verified IP.
  - **SNI Guard Only**: Mitigates SNI blocking through the local loopback TLS proxy without latency probing or IP acceleration.
  - **Hosts Optimize + SNI Guard (`combined`)**: Combines fastest-IP edge optimization with anti-SNI blocking over the local loopback TLS proxy.
  - **Native TLS 1.3 `ech` & Zero-MITM `passthrough`**: Supports native RFC 9460 Encrypted Client Hello (`ech`) using DNS `HTTPS`(65) ECHConfigLists as well as zero-MITM ClientHello SNI fragmentation (`passthrough`) without requiring a local HTTPS Root CA certificate (alongside `auto`, `random`, `empty`, `fragment`, and `real` strategies).
- **Verified Updates & Signed Core Engine Hot-Update**:
  - Built-in check-for-updates and automatic update support targets official GitHub Releases (`Codfish789/NetworkHelper-Desktop`) over HTTPS with strict GitHub host allowlisting, fail-closed SHA-256 verification against published `SHA256SUMS-*.txt` files before launching any installer, cached-installer reuse when the SHA-256 already matches, stale-installer pruning, download cancellation support, and optional fail-closed Ed25519 signature verification (`.sig` manifests signed in CI with `secrets.RELEASE_SIGNING_KEY` and verified against a build-time pinned `NH_UPDATE_PUBKEY` repository variable/environment variable).
  - Settings also checks the latest upstream `NetworkHelper-Core` release and supports one-click **in-app Core Engine hot-updates** via `POST /service/v1/core/upgrade` (downloading strictly inside `networkhelper-service` from hardcoded GitHub Release hosts with zero client-supplied URLs or paths, fail-closed Ed25519 + SHA-256 + executable-header verification, atomic binary/manifest swap, `/api/v1/healthz` readiness verification, and automatic `.prev` rollback on failure).

## Usage

### Installation & Clean Uninstallation

- **Windows (x64 & ARM64)**: Run the per-machine NSIS installer (`.exe`). It installs `NetworkHelper-Desktop` under `%ProgramFiles%` and automatically registers and starts the `NetworkHelperService` Windows service. Uninstalling removes managed hosts entries, autostart entries, and the local NetworkHelper Root CA trust automatically (while preserving state during in-place upgrades).
- **Linux (x64 & ARM64)**:
  - Install the `.deb` or `.rpm` package to automatically register and start the system-wide `systemd` unit (`networkhelper-service.service`). Final package removal automatically restores managed hosts, removes local Root CA trust anchors, and cleans up loopback firewall redirect rules.
  - Or run the `.AppImage` directly in non-privileged User Sidecar Mode.
- **macOS (Apple Silicon & Intel)**: Run the signed `.pkg` installer (automatically installs `NetworkHelper Desktop.app` to `/Applications` and registers the persistent `launchd` service), or open the `.dmg` and drag `NetworkHelper Desktop.app` to `/Applications` (runs in User Sidecar Mode by default; enable `launchd` manually via `sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"`).
  To cleanly uninstall on macOS (stopping LaunchDaemons, restoring managed `/etc/hosts` entries and system DNS, removing local Root CA trust, and removing the app bundle):
  ```bash
  sudo ./scripts/uninstall-macos.sh          # add --purge-data to also delete config/state
  ```

### Workflow

`NetworkHelper-Desktop` provides a focused 5-page desktop interface plus a first-run **Onboarding Wizard** (environment check, scenario presets, and Zero-MITM mode selection):

- **Home**: Switch Operating Modes, trigger direct **Start / Update / Stop**, inspect **Active Mappings**, edit the system hosts file in the **Manual Hosts Editor**, and restore from **Backup History**.
- **Rules**: Manage collapsible built-in and custom rule groups (custom user scenario presets, status filter chips, latency/name sorting, group autocomplete, exact / `*.domain` / mid-label glob `cdn-*.example.com` / linear-time RE2 `re:...` matching, per-rule Probe and mode/SNI/CDN/TLS overrides, and resets), import rules in multiple formats (**YAML/JSON CloudPack, Hosts file, plain domain list, Clash/geosite ruleset**), and sync remote cloud rule subscriptions.
- **Proxy**: Cleanly control the local SNI Guard proxy (native **TLS 1.3 `ech`** and **Zero-MITM `passthrough`**) and HTTPS Root CA, with collapsible panels for one-click **Firefox Enterprise Policy** and **Dev Tools CA Trust** (**Git**, **Node.js**, **Python**, **Cargo**), loopback-only **Forward HTTP/SOCKS5 Proxy**, **Extra Loopback Ports**, **Local UDP/443 QUIC Blocking**, and **8 built-in + custom CDN providers**.
- **Activity**: View **Diagnostics** (**Test a Domain** with URL extraction, 6-strategy SNI matrix including native **`ech`**, **ECH** detection, and one-click fixes; **Live Domain Traffic**; inline **Latency & Speed Trend Chart**; **expandable Probe Results**; Health Check; System Checkup with one-click remediations and VPN/TUN conflict detection; collapsible DNS/Upstream/Maintenance tools), **Audit History**, **Jobs**, and **Live Logs**.
- **Settings**: Configure automation, **Outbound Physical Interface** binding (`outboundInterface`), **Local DNS Forwarder** (loopback `:53` **Auto-Configure System DNS** with crash rollback and **Private/LAN Domain** loop-free forwarding), collapsible **Upstream DNS Resolvers**, **Probe & Scoring Tuning**, **Alerts & Notifications**, configuration backup/restore (including custom presets), appearance/language/desktop preferences, and **Software & Core Engine Hot-Updates** (Windows NSIS auto-install, macOS `.pkg` launch, and Linux `.AppImage` atomic replacement).

By default, closing the main window hides the app to a minimalist system tray with a live status badge (active / warning / stopped) and compact actions (`Open`, `Start`/`Update`, `Stop`, `Mode ▸`, `Flush DNS`, `Quit`) without stopping a service-managed `NetworkHelper-Core` instance. Keyboard shortcuts (`Ctrl/Cmd+Shift+S` Start/Stop, `Ctrl/Cmd+K` jump to Rules search, `Ctrl/Cmd+Shift+D` jump to Domain Diagnostics) speed up common workflows. Launching with `--minimized` starts directly in the system tray, and optional native desktop notifications alert you to available updates or health warnings while minimized. The app automatically checks for updates on startup (configurable in Settings) and displays a download button in the bottom-left sidebar whenever a newer release is available; manual update checks live under **Settings → Software Updates**.

### Editing and restoring settings

- Use a matching Core build for versioned edits and atomic presets. To test sibling checkouts together, run `npm run stage:sidecars -- --core-dir ../NetworkHelper-Core` in the Desktop repository.
- Put each `re:` expression on a separate line, including exclusions. Returning TLS verification to **Inherit** clears the override. A preset stores fully enabled groups and individual IDs for partial groups. Rules outside this selection are disabled on apply. A preset with no matches cannot be applied.
- **Restore mappings** clears static hosts entries and dynamic DNS mappings. Proxy and DNS listeners and scheduled jobs can continue to run.
- Desktop and WebUI exchange `networkhelper-backup.json` format version 1. Review the preview before importing. A supplied preset list replaces the current list. Protected rules and credentials are skipped. Restore credentials separately.
- Use a matching Core build for `POST /api/v1/rules/restore`. All custom rules in a backup are saved as one versioned batch. A conflict stops the restore. Earlier settings changes remain in effect. The backup file limit is 5 MiB.
- Developer tool trust preserves existing custom certificate paths. If a profile has damaged `networkhelper-ca` markers, repair the markers before applying or removing settings.

## Building from Source

### Prerequisites

- **Node.js 22+**
- **Rust stable** with `rustfmt` and `clippy`
- **Go 1.27+** (required only when building `NetworkHelper-Core` from a sibling `../NetworkHelper-Core` checkout; otherwise `npm run stage:sidecars` downloads and SHA-256-verifies the pinned `NetworkHelper-Core` GitHub Release automatically)
- **Linux Tauri system packages** (Debian/Ubuntu):
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libxdo-dev libssl-dev
  ```

### Build & Verification Commands

```bash
# Install frontend dependencies, run tests, and typecheck/build the UI
npm install
npm test
npm run build

# Run Rust workspace tests and strict lints
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings

# Stage networkhelper-service and networkhelper-core sidecars
npm run stage:sidecars

# Build self-contained platform installers bundling both Core and Service
npm run tauri:build:bundled
```

## Documentation & License

- [Architecture Overview](ARCHITECTURE.md)
- [Security Policy](SECURITY.md)
- [License](LICENSE) — Licensed under the **MIT + NO CLAUDE License** (`MITNC-1.0` / `LicenseRef-MITNC-1.0`).
