# NetworkHelper-Desktop

**English** | [简体中文](docs/i18n/zh-CN/README.md) | [繁體中文](docs/i18n/zh-TW/README.md) | [日本語](docs/i18n/ja-JP/README.md)

## Overview

`NetworkHelper-Desktop` is the cross-platform desktop application for [`NetworkHelper-Core`](https://github.com/Codfish789/NetworkHelper-Core), built with **Tauri 2**, **Rust**, and **React 19**. Each platform installer is self-contained and bundles both `networkhelper-core` and the privileged `networkhelper-service` daemon as Tauri sidecars (`src-tauri/tauri.release.conf.json`)—no separate core or service downloads are required.

## Working Principles

- **3-Layer Privilege-Separated Architecture**:
  1. **Unprivileged Desktop UI & Shell (`src/`, `src-tauri/`)**: Runs as a standard user (`asInvoker` on Windows; non-root on Linux/macOS) with zero networking, DNS, or hosts-editing code inside the GUI.
  2. **OS-Authenticated Local IPC (`crates/networkhelper-service-protocol/`)**: Communicates over a local Windows Named Pipe (`\\.\pipe\networkhelper-service`) or Unix Domain Socket (`/run/networkhelper-service/service.sock` on Linux, `/var/run/networkhelper-service/service.sock` on macOS) with zero exposed TCP ports.
  3. **Privileged Service & Core Supervision (`crates/networkhelper-service/`)**: Runs as `LocalSystem` (Windows SCM) or `root` (`systemd` / `launchd`), verifies the pinned `networkhelper-core` binary via SHA-256 before launch, and supervises it persistently so hosts updates, DNS cache flushes, Root CA trust, and `127.0.0.1:443` binding work without repeated UAC/sudo prompts. When the system service is not installed (for example, Linux `.AppImage` or drag-and-drop macOS `.dmg`), the desktop shell automatically falls back to **User Sidecar Mode**.
- **Operating Modes**:
  - **Hosts Optimize Only**: Probes candidate IPs and updates the system hosts file directly to route domains to the fastest verified IP.
  - **SNI Guard Only**: Mitigates SNI blocking through the local loopback TLS proxy without latency probing or IP acceleration.
  - **Hosts Optimize + SNI Guard (`combined`)**: Combines fastest-IP edge optimization with anti-SNI blocking over the local loopback TLS proxy.
- **Verified Updates**:
  - Built-in check-for-updates and automatic update support targets official GitHub Releases (`Codfish789/NetworkHelper-Desktop`) over HTTPS with strict GitHub host allowlisting and fail-closed SHA-256 verification against published `SHA256SUMS` files before launching any installer.

## Usage

### Installation

- **Windows**: Run the per-machine NSIS installer (`.exe`). It installs `NetworkHelper-Desktop` under `%ProgramFiles%` and automatically registers and starts the `NetworkHelperService` Windows service.
- **Linux**:
  - Install the `.deb` or `.rpm` package to automatically register and start the system-wide `systemd` unit (`networkhelper-service.service`).
  - Or run the `.AppImage` directly in non-privileged User Sidecar Mode.
- **macOS**: Open the `.dmg` and drag `NetworkHelper Desktop.app` to `/Applications` (runs in User Sidecar Mode by default). To enable persistent root Service Mode via `launchd`:
  ```bash
  sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"
  ```

### Workflow

`NetworkHelper-Desktop` provides a focused 5-page desktop interface:

- **Home**: Switch Operating Modes, trigger direct **Start / Update / Stop** (or Preview-then-Commit diffs), inspect **Active Mappings**, edit the system hosts file in the **Manual Hosts Editor**, and restore from **Backup History**.
- **Rules**: Manage collapsible built-in and custom rule groups as well as remote cloud rule subscriptions (with dry-run diffs and SHA-256 / Ed25519 verification).
- **Proxy**: Control the local SNI Guard proxy, manage HTTPS Root CA trust, and inspect or refresh 6-provider CDN edge IP pools.
- **Activity**: View **Diagnostics** (Probe Results, Health Check, Environment Checkup, DNS Resolvers) and filter/export **Live Logs** for both Core and Desktop.
- **Settings**: Configure scheduled automation, edge IP auto-updates, Light/Dark appearance, language (`en-US`, `zh-CN`, `zh-TW`, `ja-JP`), and **Software Updates**.

Closing the main window hides the app to the system tray without stopping a service-managed `NetworkHelper-Core` instance (use the tray menu to show the window or quit). The app automatically checks for updates on every startup and displays a red **Download** button in the bottom-left sidebar whenever a newer release is available; manual update checks live under **Settings → Software Updates**.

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
- [License](LICENSE) — Licensed under the **GNU General Public License v3.0 only** (`GPL-3.0-only`).
