# NetworkHelper-Desktop

[English](../../../README.md) | **简体中文** | [繁體中文](../zh-TW/README.md) | [日本語](../ja-JP/README.md)

## 概述

`NetworkHelper-Desktop` 是 [`NetworkHelper-Core`](https://github.com/Codfish789/NetworkHelper-Core) 的跨平台桌面客户端，基于 **Tauri 2**、**Rust** 与 **React 19** 构建。各平台安装包均为自包含打包，已通过 Tauri sidecar 内置 `networkhelper-core` 与高权限 `networkhelper-service` 守护进程（`src-tauri/tauri.release.conf.json`），无需额外下载核心或服务组件。

## 工作原理

- **三层权限隔离架构**：
  1. **非特权桌面界面与外壳（`src/`、`src-tauri/`）**：以标准用户权限运行（Windows 为 `asInvoker`，Linux/macOS 为非 root 用户），GUI 进程内不包含任何网络请求、DNS 探测或 Hosts 文件编辑逻辑。
  2. **操作系统认证本地 IPC（`crates/networkhelper-service-protocol/`）**：通过本地 Windows 命名管道（`\\.\pipe\networkhelper-service`）或 Unix 域套接字（Linux 为 `/run/networkhelper-service/service.sock`，macOS 为 `/var/run/networkhelper-service/service.sock`）通信，不暴露任何 TCP 端口。
  3. **特权服务与核心托管（`crates/networkhelper-service/`）**：以 `LocalSystem`（Windows SCM）或 `root`（`systemd` / `launchd`）身份运行，启动前对固定版本的 `networkhelper-core` 二进制执行 SHA-256 完整性校验并持久托管，使 Hosts 更新、DNS 缓存刷新、根证书信任及 `127.0.0.1:443` 端口绑定无需反复弹出 UAC/sudo 授权提示。若系统服务未安装（例如 Linux `.AppImage` 或拖放安装的 macOS `.dmg`），桌面外壳会自动回退至**用户侧车模式（User Sidecar Mode）**。
- **运行模式与 SNI 策略**：
  - **仅 Hosts 优化**：对候选 IP 进行延迟测速，并直接更新系统 Hosts 文件，将域名路由至已验证的最快 IP。
  - **仅 SNI 防护**：通过本地回环 TLS 代理缓解 SNI 阻断，不执行延迟测速与 IP 加速。
  - **Hosts 优化 + SNI 防护（`combined`）**：将最快边缘 IP 优选与本地回环 TLS 代理的抗 SNI 阻断能力结合使用。
  - **原生 TLS 1.3 `ech` 与零 MITM 透传（`passthrough`）**：支持基于 DNS `HTTPS`(65) ECHConfigList 的原生 RFC 9460 加密 ClientHello（`ech`），以及无需本地 HTTPS 根证书的零 MITM ClientHello SNI 分片（`passthrough`），同时提供 `auto`、`random`、`empty`、`fragment`、`real` 策略。
- **经校验的软件更新与 Core 引擎热更新**：
  - 内置检查更新与自动更新功能仅面向官方 GitHub Releases（`Codfish789/NetworkHelper-Desktop`）通过 HTTPS 获取更新，执行严格的 GitHub 域名白名单、失败即中止的 SHA-256 与 Ed25519 签名验证（`NH_UPDATE_PUBKEY`）。
  - 设置页同时支持检查 `NetworkHelper-Core` 新版本并通过 `POST /service/v1/core/upgrade` 执行**应用内核心引擎一键热更新**（由高权限服务直接从硬编码官方 GitHub 域名拉取，零客户端路径/URL 参数，强制 Ed25519 验签 + SHA-256 + 可执行头校验、原子替换并在 `/api/v1/healthz` 异常时自动回滚）。

## 使用说明

### 安装与彻底卸载

- **Windows（x64 与 ARM64）**：运行每台计算机（per-machine）模式的 NSIS 安装程序（`.exe`）。它会将 `NetworkHelper-Desktop` 安装至 `%ProgramFiles%`，并自动注册且启动 `NetworkHelperService` Windows 服务。最终卸载时会自动还原受管 Hosts、清理开机自启并移除本地 NetworkHelper 根证书信任（原地升级时保留配置与状态）。
- **Linux（x64 与 ARM64）**：
  - 安装 `.deb` 或 `.rpm` 软件包，即可自动注册并启动系统级 `systemd` 服务单元（`networkhelper-service.service`）。最终卸载软件包时会自动还原受管 Hosts、清理本地根证书信任锚点与回环防火墙重定向规则。
  - 也可直接运行 `.AppImage`，以非特权用户侧车模式启动。
- **macOS（Apple Silicon 与 Intel）**：打开 `.dmg` 并将 `NetworkHelper Desktop.app` 拖入 `/Applications`（默认以用户侧车模式运行）。如需通过 `launchd` 启用持久化 root 服务模式，可执行：
  ```bash
  sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"
  ```
  如需在 macOS 上干净卸载（停止 LaunchDaemon、还原 `/etc/hosts` 受管区块、移除系统钥匙串中的本地根证书并删除应用包）：
  ```bash
  sudo ./scripts/uninstall-macos.sh          # 追加 --purge-data 可一并清理配置与状态目录
  ```

### 操作流程

`NetworkHelper-Desktop` 提供简洁专注的 5 页面桌面界面及首次运行**新手引导向导**（环境体检、使用场景预设、零 MITM 模式选择）：

- **首页**：切换运行模式，直接触发**开始 / 更新 / 停止**，查看**当前映射**，在**手动 Hosts 编辑器**中编辑系统 Hosts 文件，并可从**历史备份**中一键还原。
- **规则**：管理可折叠的内置与自定义规则分组（支持状态筛选标签、延迟/名称排序、分组自动补全、受控 `*.domain` 通配符、单条规则测速及模式/SNI/CDN/TLS 独立覆盖、规则重置），支持多格式批量导入（**YAML/JSON 云规则包、Hosts 文件、纯域名列表、Clash/geosite 规则集**），以及远程云端规则订阅（支持演练差异预览与 SHA-256 / Ed25519 签名校验）。
- **代理**：控制本地 SNI 防护代理（含原生 **TLS 1.3 `ech`** 与**零 MITM `passthrough`**），配置仅限本机回环的**正向 HTTP/SOCKS5 代理**、**额外回环端口**与**拦截本地 UDP/443 QUIC**，管理 HTTPS 根证书与合并证书包，支持一键写入/移除 **Firefox 企业策略（`policies.json`）** 与一键配置/移除 **Git CA 信任**（Windows `schannel` 或合并 `ca-bundle.pem`），以及管理 **8 家内置 CDN + 自定义 CDN**。
- **活动**：查看**诊断**信息（**域名诊断**支持 URL 提取、含原生 **`ech`** 的 6 种 SNI 策略矩阵、**ECH** 检测与一键修复；**实时域名流量**；**延迟与速率趋势图**；**可展开测速明细**；健康检查；环境体检含一键修复与 VPN/TUN 冲突识别）、**审计记录**、**任务列表**与**实时日志**。
- **设置**：配置定时优化、定时测速、边缘 IP 自动更新、**本地 DNS 转发器**（支持回环 `:53` **自动接管系统 DNS**、活跃网卡状态与一键**恢复系统 DNS**、以及无环路**内网私有域名直通**）、可折叠的**上游 DNS 解析器**、**测速与评分调优**、**告警与通知**、配置备份与恢复、外观/语言/桌面偏好以及**软件与核心引擎一键热更新**。

默认情况下，关闭主窗口会将应用隐藏至带有动态状态角标（运行中 / 警告 / 已停止）的系统托盘，而不会停止由系统服务托管的 `NetworkHelper-Core` 实例。支持应用内快捷键（`Ctrl/Cmd+Shift+S` 开始/停止、`Ctrl/Cmd+K` 跳转规则搜索、`Ctrl/Cmd+Shift+D` 跳转域名诊断）。使用 `--minimized` 参数启动时会直接隐藏在系统托盘中，最小化期间可选接收更新或健康异常的原生桌面通知。应用会在启动时自动检查更新（可在设置中关闭），检测到新版本时会在左下角侧边栏显示更新下载按钮；手动检查更新位于**设置 → 软件更新**中。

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
