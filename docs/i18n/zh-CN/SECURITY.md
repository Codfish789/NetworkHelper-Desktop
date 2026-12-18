# 安全策略

[English](../../../SECURITY.md) | **简体中文** | [繁體中文](../zh-TW/SECURITY.md) | [日本語](../ja-JP/SECURITY.md)

## 安全架构与边界

- **最小权限执行（`asInvoker`）与提权隔离**：桌面端默认以非特权身份运行（Windows 为 `asInvoker`，Linux/macOS 为非 root 用户），并通过经操作系统认证的本地 IPC 将特权操作（系统 Hosts 更新、根证书信任管理以及本地 SNI 代理绑定）委派给内置的 `LocalSystem`/`root` 级 `NetworkHelperService`。WebView 强制执行最小权限能力清单（`src-tauri/capabilities/default.json`，仅允许事件监听）及加固的内容安全策略（`object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`）。如果用户在 Windows 上显式以管理员身份（"Run as administrator"）启动桌面端，应用会将 WebView2 浏览器配置按用户隔离至 `C:\ProgramData\NetworkHelper-WebView\<user_sid>`（父目录 `C:\ProgramData\NetworkHelper-WebView` 由 `SY`/`BA` 所有并启用 `SE_DACL_PROTECTED`，仅向 AppContainer 授予非继承的 `FX` 遍历权限；各用户配置目录由 `SY`/`BA` 所有并启用 `SE_DACL_PROTECTED`，仅向 AppContainer `AC`/`S-1-15-2-2` 授予不含 `WRITE_DAC`/`WRITE_OWNER` 的 Modify/RWXD 权限——不包含中等完整性 `{user_sid}`——且每次启动均执行无修改的子树重解析点/联接点/符号链接校验），同时将提权桌面端日志路由至仅管理员可访问的 `C:\ProgramData\NetworkHelper\desktop-logs`、将提权更新暂存路由至 `C:\ProgramData\NetworkHelper\updates`，保持 `C:\ProgramData\NetworkHelper`（`core`、`service`、`desktop-logs`、`updates`）严格仅限 `SY`/`BA` 访问，并将任何提权回退侧车严格限制为 `--mode service --data-dir <ProgramData\NetworkHelper\core>`。
- **经校验的软件更新**：更新检查与自动安装程序下载严格硬编码为官方 GitHub Releases（`Codfish789/NetworkHelper-Desktop`）并强制使用 HTTPS，配合明确的 GitHub 主机白名单（`api.github.com`、`github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`）、受限重定向跳数、200 MiB 体积上限、非重解析点/非硬链接的本地暂存目录（Windows 提权运行时使用仅管理员可访问的 `C:\ProgramData\NetworkHelper\updates`，且 `.part` 文件启用独占共享模式）、过期安装包自动清理、已校验缓存安装包复用、下载取消支持；在启动任何安装程序前直接于只读锁定句柄（`FILE_SHARE_READ`）上依据官方 `SHA256SUMS*.txt` 执行失败即中止的常量时间 SHA-256 校验并在整个 `ShellExecuteW` 调用期间保持该句柄打开；当构建期固定了 `NH_UPDATE_PUBKEY`（32 字节十六进制或 Base64 公钥）且发布流程通过 `secrets.RELEASE_SIGNING_KEY`（`openssl pkeyutl -sign -rawin`）签名时，还会对 `SHA256SUMS*.txt.sig` 执行失败即中止的 Ed25519 签名验证；同时将启动工作目录固定为 `%SystemRoot%\System32`。
- **每台计算机安装程序与整洁生命周期**：
  - Windows 安装程序以 `perMachine` 模式安装至 `%ProgramFiles%`，防止非特权中等完整性进程在提权前篡改内置侧车二进制。
  - 原生操作系统安装程序（Windows NSIS `NSIS_HOOK_POSTINSTALL` / `NSIS_HOOK_PREUNINSTALL`、Linux `.deb`/`.rpm` `postinst` / `prerm`）在安装或升级时自动部署内置的 `networkhelper-service` 与 `networkhelper-core`，并在卸载软件包时彻底清理 `networkhelper-service`，不遗留孤立的 `SYSTEM`/`root` 守护进程。
  - 桌面端发布物仅将 `networkhelper-core` 与 `networkhelper-service` 封装在各平台安装包内部，不单独发布独立服务二进制。
- **加固的 SYSTEM 服务（`networkhelper-service`）**：
  - **零 TCP 端口暴露**：仅通过经操作系统认证的本地 IPC 通信（Windows 为 `\\.\pipe\networkhelper-service`，Linux 为 `/run/networkhelper-service/service.sock`，macOS 为 `/var/run/networkhelper-service/service.sock`）。
  - 强制执行操作系统级对端身份认证：Windows 采用带中等强制完整性标签（`S:(ML;;NWNR;;;ME)`）的受保护 SDDL DACL，严格校验本地/域用户（`S-1-5-21-...`）或 Entra ID（`S-1-12-1-...`）用户 SID（校验失败则收紧为仅限 `SY`/`BA`），并在管道客户端启用 `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`；Unix 采用 `0750`/`0660` 目录与套接字权限并结合内核 `SO_PEERCRED` / `LOCAL_PEERPID` UID 校验。
  - 在 `NetworkHelper` 目录树的每一个自有层级（`C:\ProgramData\NetworkHelper` 及其子目录、`C:\Program Files\NetworkHelper` 及其子目录）回收所有权并应用受保护的仅 `SY`/`BA` DACL，在路径规范化前校验完整祖先目录链并确认不存在重解析点/符号链接，通过禁止重解析点的只读句柄与 ACL 检查验证 `core-endpoint.json`，并在派生 `networkhelper-core --mode service` 前于同一打开句柄上执行常量时间 SHA-256 完整性校验。
  - 仅暴露严格受限的生命周期控制操作（`healthz`、`status`、`start`、`stop`、`restart`、`endpoint`），拒绝携带 `Origin` 请求头，返回 `no-store`/`nosniff`/`DENY` 安全响应头，且不接受任何来自客户端的二进制路径或命令参数。
- **管理员私密的核心日志**：核心的 SYSTEM/root 日志目录（`C:\ProgramData\NetworkHelper\core\logs`、`/var/lib/networkhelper-core/logs`）始终保持仅管理员可访问。当非特权桌面端在服务模式下请求打开核心日志目录时，会通过经认证的 Control API 将近期日志导出至用户私有的 `<desktop_logs_dir>/core-exports/`，而不是直接在文件管理器中打开管理员私有目录。
- **仅由安装程序部署服务与 AppImage 防护**：桌面端运行时本身不暴露也不调用应用内操作系统提权助手（`ShellExecuteExW runas`、`pkexec` 或 `osascript`）；`NetworkHelperService` 的安装、升级与卸载严格由每台计算机原生安装程序（Windows NSIS、Linux `.deb`/`.rpm` 软件包脚本，或管理员显式执行 CLI `networkhelper-service install` / `uninstall`）完成。Linux `APPIMAGE` FUSE 挂载会被准确识别，用于安装包偏好选择与用户侧车模式运行。
- **WebView 零密钥与零特权生命周期暴露**：核心 Bearer 令牌严格保留在 Rust 后端，未使用的特权服务/侧车/端点管理命令不会暴露至 WebView IPC 表面；明文 `http://` 端点仅限回环源（远程主机必须使用 `https://`，并禁用 HTTP 重定向与环境代理、限制响应体不超过 16 MiB，同时通过仅限本地的 IPC 路径校验阻断远程 UNC 管道）。

## 服务 IPC 威胁边界

- **本机同用户边界**：由于 `networkhelper-service` 会向交互式桌面用户授权（Windows 为 `allowedClientSid`，Unix 为 `allowedClientUid`），以使非特权桌面界面无需反复触发 UAC/sudo 即可管理核心，因此以**同一操作系统用户**身份运行的其他中等完整性进程同样可以连接本地服务 IPC，并调用 `GET /service/v1/core/endpoint` 获取核心的本地 Bearer 令牌（从而在不再次触发提权提示的情况下执行 Hosts 更新或 CA 管理等核心控制面操作）。
- **缓解措施**：Windows 强制完整性标签 `S:(ML;;NWNR;;;ME)` 会阻断低完整性及 AppContainer/浏览器沙箱进程；`reject_remote_clients(true)` 与仅限本地的 IPC 校验会阻断远程客户端；严格的 `Origin` 拒绝策略可防浏览器 CSRF；按用户 SID/UID 隔离的 ACL 可阻断本机其他操作系统用户。此外，`networkhelper-service` 会检查已连接对端的 PID 与可执行文件路径（Windows 使用 `GetNamedPipeClientProcessId` + `QueryFullProcessImageNameW`；Linux 读取 `/proc/<pid>/exe`；macOS 使用 `proc_pidpath`）。需要严格二进制路径校验的部署可在服务环境中设置 `NETWORKHELPER_SERVICE_STRICT_PEER_EXE=1`，以拒绝位于已安装 NetworkHelper 目录之外的对端进程（针对同用户攻击者的操作系统级进程注入防护仍属于宿主操作系统与终端防护软件的职责范围）。

## 已知传递依赖安全公告

- **当前无未解决公告（`tauri 2.13.0` / `glib 0.22.11`）**：此前跟踪的仅限 Linux 传递依赖公告 **`glib 0.18.5`（`GHSA-wrw7-89jp-8q8g` / `RUSTSEC-2024-0429`）** 已通过升级至 `tauri 2.13.0`（`glib 0.22.11`、`gtk 0.19.0`、`webkit2gtk 3.1.0`、`tao 0.38.0`、`wry 0.58.2`、`tray-icon 0.27.0`）得到解决。`Cargo.lock` 中已不再包含 `glib 0.18.5`，且 CI 与发布工作流均会运行 `cargo audit`。

## 报告安全漏洞

请通过本仓库的 GitHub Security Advisories 私密提交安全问题，并附上复现步骤、操作系统/架构及受影响版本。在修复完成前，请勿公开披露漏洞细节。
