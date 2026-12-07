# NetworkHelper-Desktop 架構總覽

[English](../../../ARCHITECTURE.md) | [简体中文](../zh-CN/ARCHITECTURE.md) | **繁體中文** | [日本語](../ja-JP/ARCHITECTURE.md)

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

## 工作區 Crates

- `crates/networkhelper-service-protocol`：服務常數、作業系統 IPC 路徑、動態特權安裝與資料目錄（Windows 下為 `%ProgramFiles%` / `%ProgramData%`）、Windows ACL／目錄強化輔助函式，以及由 `networkhelper-service` 與 `src-tauri` 共用的強型別 IPC DTO 之單一事實來源。
- `crates/networkhelper-service`：原生 `LocalSystem` / `root` 背景常駐程式，具備短時間密集崩潰熔斷機制、Windows Job Object / Linux `PR_SET_PDEATHSIG` 子處理程序約束、常數時間 SHA-256 執行檔完整性驗證，以及與 TUI 託管服務的互斥檢查。
- `src-tauri`：非特權（`asInvoker`）Tauri 2 桌面外殼，內含強型別 Control API v1 用戶端、具備斷線復原能力的 SSE 事件轉發器、服務／Sidecar 生命週期橋接層、結構化日誌管理，以及經 SHA-256 驗證的 GitHub Release 更新器。

## 核心不變量

- **嚴格職責分離**：`NetworkHelper-Desktop` 內部完全不含任何網路連線、DNS 探測、TLS/SNI 代理或 Hosts 檔案剖析邏輯；所有核心引擎作業皆透過 Control API v1 委派予 `NetworkHelper-Core` 執行。
- **WebView 零機密暴露**：核心 Bearer 權杖僅留存於 Rust 後端記憶體中，且特權服務／Sidecar 安裝或端點覆寫指令皆不會暴露於 WebView IPC 介面上。
- **精簡 5 頁工作流程**：介面嚴格限定為**首頁**（`Home`）、**規則**（`Rules`）、**代理**（`Proxy`）、**活動**（`Activity`）與**設定**（`Settings`）；平台安裝程式與 `ServiceBridge` 會在背景透明管理內建 `networkhelper-service` 與 Sidecar 的生命週期。
- **服務優先與提權 Sidecar 限縮**：`ServiceBridge::ensure_engine_ready` 會優先連線至經作業系統驗證的 SYSTEM/root 服務，其次才考量透過檔案探索的使用者模式端點。若桌面端在 Windows 上以系統管理員權限啟動，會依使用者將 WebView2 瀏覽器設定檔隔離於 `C:\ProgramData\NetworkHelper-WebView\<user_sid>`，將桌面端日誌與更新暫存導向系統管理員專用的 `C:\ProgramData\NetworkHelper\desktop-logs` 與 `C:\ProgramData\NetworkHelper\updates`，並將任何回退 Sidecar 嚴格限縮為 `--mode service --data-dir <ProgramData\NetworkHelper\core>`（絕不對 `%APPDATA%` 使用 `--mode user`）。
- **乾淨的系統匣與背景服務生命週期**：關閉桌面 GUI 僅會隱藏至系統匣，不會終止由系統服務監管的 `NetworkHelper-Core` 執行個體；而在使用者 Sidecar 模式下，子處理程序會在應用程式結束時乾淨退出。
