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
- **macOS（Apple Silicon 与 Intel）**：运行官方 `.pkg` 安装程序（自动安装 `NetworkHelper Desktop.app` 并注册常驻 `launchd` 服务），或打开 `.dmg` 拖入 `/Applications`（默认以用户模式运行，也可手动执行 `sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"`）。
  如需在 macOS 上干净卸载（停止 LaunchDaemon、还原 `/etc/hosts` 与系统 DNS、移除本地根证书并删除应用包）：
  ```bash
  sudo ./scripts/uninstall-macos.sh          # 追加 --purge-data 可一并清理配置与状态目录
  ```

### 操作流程

`NetworkHelper-Desktop` 提供简洁专注的 5 页面桌面界面及首次运行**新手引导向导**（环境体检、使用场景预设、零 MITM 模式选择）：

- **首页**：切换运行模式，直接触发**开始 / 更新 / 停止**，查看**当前映射**，在**手动 Hosts 编辑器**中编辑系统 Hosts 文件，并可从**历史备份**中一键还原。
- **规则**：管理可折叠规则分组（支持自定义场景预设、状态筛选、延迟/名称排序、精确/`*.domain`/中间通配符 `cdn-*.example.com`/线性时间 RE2 `re:...` 匹配、单规则测速与覆写）、多格式批量导入及远程订阅。
- **代理**：简洁呈现 SNI 防护代理（原生 **`ech`** 与**零 MITM `passthrough`**）与 HTTPS 根证书，并默认折叠**Firefox 企业策略与开发工具（Git / Node.js / Python / Cargo）一键 CA 信任**、**正向代理/扩展端口/QUIC** 与 **8 家内置 + 自定义 CDN** 面板。
- **活动**：查看**诊断**（含 **`ech`** 的 6 策略矩阵、实时域名流量、趋势图、可展开测速明细、健康检查与 VPN/TUN 体检，默认折叠次级工具）、**审计**、**任务**与**实时日志**。
- **设置**：配置自动化、**出站物理网卡绑定**（`outboundInterface`）、**本地 DNS 自动接管系统 DNS 与内网直通**、默认折叠的上游 DNS / 测速调优 / 告警通知、可移植配置备份（含自定义预设）以及**软件与核心引擎热更新**（支持 Windows NSIS 自动安装、macOS `.pkg` 启动与 Linux `.AppImage` 原子替换）。

默认情况下，关闭窗口会最小化至极简系统托盘（状态角标 + `打开`、`开始/更新`、`停止`、`模式 ▸`、`刷新 DNS`、`退出`），不会中断后台加速。支持快捷键（`Ctrl/Cmd+Shift+S`、`Ctrl/Cmd+K`、`Ctrl/Cmd+Shift+D`）、`--minimized` 启动与系统原生通知。

### 编辑与还原设置

- 规则版本检查和原子预设需要配套的 Core。在 Desktop 仓库执行 `npm run stage:sidecars -- --core-dir ../NetworkHelper-Core`，可从相邻的 Core 源码构建本地配套程序。
- 域名和排除域名中的每条 `re:` 正则都应独占一行。TLS 校验选“继承”会清除覆盖值。预设保存完整启用的分组和部分启用分组中的单条规则 ID。应用时会关闭范围外的规则，全部失效的预设不能应用。
- “还原映射”会清除静态 hosts 条目和动态 DNS 映射。代理、DNS 监听器和定时任务可以继续运行。
- Desktop 与 WebUI 共用 `networkhelper-backup.json` 格式版本 1。导入前请核对预览。备份包含预设列表时会替换当前列表。受保护的规则和凭据会跳过，凭据需要另行填写。
- 请使用支持 `POST /api/v1/rules/restore` 的配套 Core。备份文件上限为 5 MiB。自定义规则按版本整批保存，冲突时停止恢复，之前成功写入的设置仍然生效。
- 配置开发工具证书信任时会保留自定义路径。若 shell 配置文件中的 `networkhelper-ca` 标记损坏，请修复后再应用或移除。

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
