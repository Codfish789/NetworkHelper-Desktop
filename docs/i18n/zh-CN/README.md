# NetworkHelper-Desktop

[English](../../../README.md) | **简体中文** | [繁體中文](../zh-TW/README.md) | [日本語](../ja-JP/README.md)

## 概述

`NetworkHelper-Desktop` 是 [`NetworkHelper-Core`](https://github.com/Codfish789/NetworkHelper-Core) 的跨平台桌面客户端，基于 **Tauri 2**、**Rust** 与 **React 19** 构建。各平台安装包均为自包含打包，已通过 Tauri sidecar 内置 `networkhelper-core` 与高权限 `networkhelper-service` 守护进程（`src-tauri/tauri.release.conf.json`），无需额外下载核心或服务组件。

## 工作原理

- **三层权限隔离架构**：
  1. **非特权桌面界面与外壳（`src/`、`src-tauri/`）**：以标准用户权限运行（Windows 为 `asInvoker`，Linux/macOS 为非 root 用户），GUI 进程内不包含任何网络请求、DNS 探测或 Hosts 文件编辑逻辑。
  2. **操作系统认证本地 IPC（`crates/networkhelper-service-protocol/`）**：通过本地 Windows 命名管道（`\\.\pipe\networkhelper-service`）或 Unix 域套接字（Linux 为 `/run/networkhelper-service/service.sock`，macOS 为 `/var/run/networkhelper-service/service.sock`）通信，不暴露任何 TCP 端口。
  3. **特权服务与核心托管（`crates/networkhelper-service/`）**：以 `LocalSystem`（Windows SCM）或 `root`（`systemd` / `launchd`）身份运行，启动前对固定版本的 `networkhelper-core` 二进制执行 SHA-256 完整性校验并持久托管，使 Hosts 更新、DNS 缓存刷新、根证书信任及 `127.0.0.1:443` 端口绑定无需反复弹出 UAC/sudo 授权提示。若系统服务未安装（例如 Linux `.AppImage` 或拖放安装的 macOS `.dmg`），桌面外壳会自动回退至**用户侧车模式（User Sidecar Mode）**。
- **运行模式**：
  - **仅 Hosts 优化**：对候选 IP 进行延迟测速，并直接更新系统 Hosts 文件，将域名路由至已验证的最快 IP。
  - **仅 SNI 防护**：通过本地回环 TLS 代理缓解 SNI 阻断，不执行延迟测速与 IP 加速。
  - **Hosts 优化 + SNI 防护（`combined`）**：将最快边缘 IP 优选与本地回环 TLS 代理的抗 SNI 阻断能力结合使用。
- **经校验的软件更新**：
  - 内置检查更新与自动更新功能仅面向官方 GitHub Releases（`Codfish789/NetworkHelper-Desktop`）通过 HTTPS 获取更新，执行严格的 GitHub 域名白名单校验，在启动任何安装程序前依据官方发布的 `SHA256SUMS-*.txt` 文件进行失败即中止（fail-closed）的 SHA-256 校验，并支持 SHA-256 一致时的本地缓存复用、过期安装包自动清理、下载取消，以及可选的失败即中止 Ed25519 签名验证（在 CI 中通过 `secrets.RELEASE_SIGNING_KEY` 生成 `.sig` 清单签名，并依据构建期固定的 `NH_UPDATE_PUBKEY` 仓库变量/环境变量校验）。

## 使用说明

### 安装方式

- **Windows（x64 与 ARM64）**：运行每台计算机（per-machine）模式的 NSIS 安装程序（`.exe`）。它会将 `NetworkHelper-Desktop` 安装至 `%ProgramFiles%`，并自动注册且启动 `NetworkHelperService` Windows 服务。
- **Linux（x64 与 ARM64）**：
  - 安装 `.deb` 或 `.rpm` 软件包，即可自动注册并启动系统级 `systemd` 服务单元（`networkhelper-service.service`）。
  - 也可直接运行 `.AppImage`，以非特权用户侧车模式启动。
- **macOS（Apple Silicon 与 Intel）**：打开 `.dmg` 并将 `NetworkHelper Desktop.app` 拖入 `/Applications`（默认以用户侧车模式运行）。如需通过 `launchd` 启用持久化 root 服务模式，可执行：
  ```bash
  sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"
  ```

### 操作流程

`NetworkHelper-Desktop` 提供简洁专注的 5 页面桌面界面：

- **首页**：切换运行模式，直接触发**开始 / 更新 / 停止**，或点击**预览变更（Preview Changes）**在应用前查看差异再提交，查看**当前映射**，在**手动 Hosts 编辑器**中编辑系统 Hosts 文件，并可从**历史备份**中一键还原。
- **规则**：管理可折叠的内置与自定义规则分组（支持单条规则与内置规则重置），以及远程云端规则订阅（支持演练差异预览与 SHA-256 / Ed25519 签名校验）。
- **代理**：控制本地 SNI 防护代理，管理或导出 HTTPS 根证书，查看当前上游与 SNI 缓存，执行 DNS 解析诊断，以及查看或刷新 6 家 CDN 服务商的边缘 IP 池。
- **活动**：查看**诊断**信息（测速结果、健康检查、环境体检、DNS 解析节点）、**审计记录**、**任务列表**，并筛选或导出核心与桌面端的**实时日志**。
- **设置**：配置定时自动化任务、边缘 IP 自动更新、浅色/深色外观、界面语言（`en-US`、`zh-CN`、`zh-TW`、`ja-JP`）、桌面偏好设置（**开机自启动**、通过 `--minimized` **启动时最小化**、**关闭时最小化到托盘**、**自动检查更新**、**桌面日志级别**）以及**软件更新**。

默认情况下，关闭主窗口会将应用隐藏至系统托盘，而不会停止由系统服务托管的 `NetworkHelper-Core` 实例（可通过托盘菜单重新显示窗口或退出应用，或在设置中关闭**关闭时最小化到托盘**以直接退出）。使用 `--minimized` 参数启动时会直接隐藏在系统托盘中。应用会在启动时自动检查更新（可在设置中关闭），检测到新版本时会在左下角侧边栏显示红色的**下载更新**按钮；手动检查更新位于**设置 → 软件更新**中。

## 从源码构建

### 前置依赖

- **Node.js 22+**
- **Rust stable**（需包含 `rustfmt` 与 `clippy`）
- **Go 1.27+**（仅在从同级目录 `../NetworkHelper-Core` 源码构建 `NetworkHelper-Core` 时需要；否则 `npm run stage:sidecars` 会自动下载官方固定版本的 `NetworkHelper-Core` GitHub Release 并完成 SHA-256 校验）
- **Linux Tauri 系统依赖包**（Debian/Ubuntu）：
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libxdo-dev libssl-dev
  ```

### 构建与验证命令

```bash
# 安装前端依赖、运行单元测试并执行类型检查与界面构建
npm install
npm test
npm run build

# 运行 Rust 工作区测试与严格代码检查
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings

# 准备并校验 networkhelper-service 与 networkhelper-core 侧车二进制
npm run stage:sidecars

# 构建同时内置核心与服务的自包含平台安装包
npm run tauri:build:bundled
```

## 文档与许可证

- [架构说明](ARCHITECTURE.md)
- [安全策略](SECURITY.md)
- [许可证](../../../LICENSE) — 采用 **MIT + NO CLAUDE License**（`MITNC-1.0` / `LicenseRef-MITNC-1.0`）许可协议。
