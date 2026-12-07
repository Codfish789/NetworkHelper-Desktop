# NetworkHelper-Desktop 架构说明

[English](../../../ARCHITECTURE.md) | **简体中文** | [繁體中文](../zh-TW/ARCHITECTURE.md) | [日本語](../ja-JP/ARCHITECTURE.md)

```
┌──────────────────────────────────────────────────────────┐
│ Minimal 5-Page React 19 + TypeScript UI (src/)           │
│  Home · Rules (Rules & Subscriptions) ·                  │
│  Proxy (SNI Guard, HTTPS CA & CDN Edge IPs) ·            │
│  Activity (Diagnostics & Live Logs) · Settings           │
└───────────────────────────┬──────────────────────────────┘
                            │ Tauri 2 IPC (invoke / listen, zero secrets)
┌───────────────────────────▼──────────────────────────────┐
│ Unprivileged Tauri 2 Native Rust Shell (src-tauri/)      │
│  Tray (with CA Trust Guard) · Single Instance ·          │
│  Verified Updater · Resilient SSE Forwarder ·            │
│  CoreClient (Control API v1) ·                           │
│  ServiceBridge (Service-First + Confined Sidecar)        │
└─────────────┬──────────────────────────┬─────────────────┘
              │ Control API v1           │ OS-Authenticated Local IPC
              │ (HTTP/SSE / Local IPC)   │ (Named Pipe + SDDL / UDS + PEERCRED)
              │                          ▼
              │              ┌─────────────────────────────┐
              │              │ networkhelper-service       │
              │              │ SYSTEM / root OS Daemon     │
              │              │ (SCM / systemd / launchd)   │
              │              └──────────────┬──────────────┘
              │                             │ supervises pinned SHA-256 binary
              ▼                             ▼
┌──────────────────────────────────────────────────────────┐
│ NetworkHelper-Core (Independent Go Binary / Repository)  │
└──────────────────────────────────────────────────────────┘
```

## 工作区 Crates

- `crates/networkhelper-service-protocol`：服务常量、操作系统 IPC 路径、动态特权安装与数据目录（Windows 下为 `%ProgramFiles%` / `%ProgramData%`）、Windows ACL/目录加固工具函数，以及由 `networkhelper-service` 与 `src-tauri` 共享的强类型 IPC DTO 的唯一事实来源。
- `crates/networkhelper-service`：原生 `LocalSystem` / `root` 系统守护进程，内置崩溃突发熔断器、Windows Job Object / Linux `PR_SET_PDEATHSIG` 子进程隔离托管、常量时间 SHA-256 二进制完整性校验，以及与 TUI 托管服务的互斥检查。
- `src-tauri`：非特权（`asInvoker`）Tauri 2 桌面外壳，内置强类型 Control API v1 客户端、具备断线恢复能力的 SSE 事件转发器、系统服务/侧车生命周期桥接器、结构化日志管理模块，以及经 SHA-256 校验的 GitHub Release 更新器。

## 核心不变量

- **严格职责分离**：`NetworkHelper-Desktop` 内部不包含任何网络请求、DNS 探测、TLS/SNI 代理或 Hosts 文件解析逻辑；所有核心引擎任务均通过 Control API v1 委派给 `NetworkHelper-Core` 执行。
- **WebView 零密钥暴露**：核心 Bearer 令牌仅保留在 Rust 后端内存中，特权服务/侧车安装及端点覆写命令绝不暴露至 WebView IPC 表面。
- **极简 5 页面工作流**：界面严格限定为**首页**（`Home`）、**规则**（`Rules`）、**代理**（`Proxy`）、**活动**（`Activity`）与**设置**（`Settings`）；平台安装程序与 `ServiceBridge` 透明地管理内置 `networkhelper-service` 与侧车进程的完整生命周期。
- **服务优先与提权侧车收束**：`ServiceBridge::ensure_engine_ready` 优先连接经操作系统认证的 SYSTEM/root 服务，再考虑通过文件发现的用户模式端点。如果桌面端在 Windows 上以管理员权限启动，会将 WebView2 浏览器配置按用户隔离至 `C:\ProgramData\NetworkHelper-WebView\<user_sid>`，将桌面端日志与更新暂存路由至仅管理员可访问的 `C:\ProgramData\NetworkHelper\desktop-logs` 与 `C:\ProgramData\NetworkHelper\updates`，并将任何回退侧车严格收束为 `--mode service --data-dir <ProgramData\NetworkHelper\core>`（绝不针对 `%APPDATA%` 使用 `--mode user`）。
- **整洁的托盘与守护进程生命周期**：关闭桌面 GUI 窗口时仅隐藏至系统托盘，不会终止由系统服务托管的 `NetworkHelper-Core` 实例；而在用户侧车模式下，应用退出时子进程会干净终止。
