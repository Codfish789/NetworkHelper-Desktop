# 安全性原則

[English](../../../SECURITY.md) | [简体中文](../zh-CN/SECURITY.md) | **繁體中文** | [日本語](../ja-JP/SECURITY.md)

## 安全架構與邊界

- **最小權限執行（`asInvoker`）與提權隔離**：桌面端以非特權身分運作（Windows 為 `asInvoker`，Linux/macOS 為非 root 使用者），並透過經作業系統驗證的本機 IPC 將特權作業（系統 Hosts 更新、根憑證信任管理與本機 SNI 代理繫結）委派給內建的 `LocalSystem`/`root` `NetworkHelperService`。WebView 強制套用最小權限能力清單（`src-tauri/capabilities/default.json`，僅允許事件監聽）以及強化的內容安全原則（`object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`）。若在 Windows 上明確以系統管理員身分（「以系統管理員身分執行」）啟動桌面端，應用程式會依使用者將 WebView2 瀏覽器設定檔隔離至 `C:\ProgramData\NetworkHelper-WebView\<user_sid>`（上層目錄 `C:\ProgramData\NetworkHelper-WebView` 由 `SY`/`BA` 擁有且啟用 `SE_DACL_PROTECTED`，僅對 AppContainer 授予非繼承的 `FX` 周遊權限；各使用者設定檔目錄由 `SY`/`BA` 擁有且啟用 `SE_DACL_PROTECTED`，僅對 AppContainer `AC`/`S-1-15-2-2` 授予不含 `WRITE_DAC`/`WRITE_OWNER` 的 Modify/RWXD 權限——省略中等完整性 `{user_sid}`——且每次啟動皆執行無修改的子樹重新剖析點／連接點／符號連結檢查），同時將提權桌面端日誌導向系統管理員專用的 `C:\ProgramData\NetworkHelper\desktop-logs`、將提權更新暫存導向 `C:\ProgramData\NetworkHelper\updates`，讓 `C:\ProgramData\NetworkHelper`（`core`、`service`、`desktop-logs`、`updates`）維持嚴格僅限 `SY`/`BA` 存取，並將任何提權回退 Sidecar 嚴格限制為 `--mode service --data-dir <ProgramData\NetworkHelper\core>`。
- **經驗證的軟體更新**：更新檢查與自動安裝程式下載嚴格寫死指向官方 GitHub Releases（`Codfish789/NetworkHelper-Desktop`）並強制使用 HTTPS，搭配明確的 GitHub 主機白名單（`api.github.com`、`github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`）、受限的重新導向次數、200 MiB 容量上限、禁止重新剖析點／硬連結的本機暫存區（Windows 提權執行時使用系統管理員專用的 `C:\ProgramData\NetworkHelper\updates`，且 `.part` 檔案採獨佔共用模式）、過期安裝檔自動清理、經驗證快取安裝檔重複使用與取消下載支援；在啟動任何安裝程式前直接於唯讀鎖定控制代碼（`FILE_SHARE_READ`）上依據官方 `SHA256SUMS*.txt` 執行失敗即中止的常數時間 SHA-256 驗證並於整個 `ShellExecuteW` 期間保持該控制代碼開啟；當建置期鎖定了 `NH_UPDATE_PUBKEY`（32 位元組十六進位或 Base64 公鑰）且發行流程透過 `secrets.RELEASE_SIGNING_KEY`（`openssl pkeyutl -sign -rawin`）簽署時，亦會對 `SHA256SUMS*.txt.sig` 執行失敗即中止的 Ed25519 簽章驗證；同時將啟動工作目錄固定為 `%SystemRoot%\System32`。
- **全機安裝程式與乾淨生命週期**：
  - Windows 安裝程式以 `perMachine` 模式安裝至 `%ProgramFiles%`，防止非特權中等完整性處理程序在權限提升前竄改內建 Sidecar 執行檔。
  - 原生作業系統安裝程式（Windows NSIS `NSIS_HOOK_POSTINSTALL` / `NSIS_HOOK_PREUNINSTALL`、Linux `.deb`/`.rpm` `postinst` / `prerm`）會在安裝或升級時自動部署內建的 `networkhelper-service` 與 `networkhelper-core`，並於移除套件時徹底解除安裝 `networkhelper-service`，不遺留孤立的 `SYSTEM`/`root` 背景服務。
  - 桌面端發行版本僅將 `networkhelper-core` 與 `networkhelper-service` 封裝於各平台安裝程式內部（不另行發布獨立服務執行檔）。
- **強化的 SYSTEM 服務（`networkhelper-service`）**：
  - **零 TCP 連接埠暴露**：僅透過經作業系統驗證的本機 IPC 通訊（Windows 為 `\\.\pipe\networkhelper-service`，Linux 為 `/run/networkhelper-service/service.sock`，macOS 為 `/var/run/networkhelper-service/service.sock`）。
  - 強制執行作業系統層級對端身分驗證：Windows 採用具中等強制完整性標籤（`S:(ML;;NWNR;;;ME)`）的受保護 SDDL DACL，嚴格驗證本機／網域（`S-1-5-21-...`）或 Entra ID（`S-1-12-1-...`）使用者 SID（驗證失敗即收緊為僅限 `SY`/`BA`），並於管道用戶端啟用 `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION`；Unix 採用 `0750`/`0660` 權限搭配核心 `SO_PEERCRED` / `LOCAL_PEERPID` UID 驗證。
  - 針對 `NetworkHelper` 目錄樹下的每一個自有區段（`C:\ProgramData\NetworkHelper` 及其子目錄、`C:\Program Files\NetworkHelper` 及其子目錄）收回擁有權並套用受保護的僅 `SY`/`BA` DACL，在路徑正規化前檢查完整上層目錄鏈並確認無重新剖析點／符號連結，透過禁止重新剖析點的唯讀控制代碼與 ACL 檢查驗證 `core-endpoint.json`，並於啟動 `networkhelper-core --mode service` 前在同一開啟的控制代碼上執行常數時間 SHA-256 完整性驗證。
  - 僅開放嚴格受限的生命週期操作指令（`healthz`、`status`、`start`、`stop`、`restart`、`endpoint`），拒絕 `Origin` 標頭，回傳 `no-store`/`nosniff`/`DENY` 標頭，且不接受任何由用戶端傳入的執行檔路徑或命令旗標。
- **系統管理員專用的核心日誌**：核心的 SYSTEM/root 日誌目錄（`C:\ProgramData\NetworkHelper\core\logs`、`/var/lib/networkhelper-core/logs`）一律維持僅系統管理員可存取。當非特權桌面端在服務模式下要求檢視核心日誌資料夾時，會透過經驗證的 Control API 將近期日誌匯出至使用者專用的 `<desktop_logs_dir>/core-exports/`，而不會在檔案總管中直接開啟系統管理員專用目錄。
- **僅透過安裝程式佈建服務與 AppImage 防護**：桌面端執行階段本身不會暴露或呼叫應用程式內作業系統提權工具（`ShellExecuteExW runas`、`pkexec` 或 `osascript`）；`NetworkHelperService` 的安裝、升級與解除安裝嚴格交由全機原生作業系統安裝程式（Windows NSIS、Linux `.deb`/`.rpm` 套件指令碼，或由系統管理員明確執行 CLI `networkhelper-service install` / `uninstall`）處理。Linux `APPIMAGE` FUSE 掛載點會被正確偵測，用於套件類型偏好選擇與使用者 Sidecar 模式運作。
- **WebView 零機密與零特權生命週期暴露**：核心 Bearer 權杖嚴格留存於 Rust 後端，未使用的特權服務／Sidecar／端點管理指令不會暴露至 WebView IPC 介面；明文 `http://` 端點僅限本機迴環來源（遠端主機必須使用 `https://`，並停用 HTTP 重新導向與環境代理、回應大小上限為 16 MiB，且僅限本機的 IPC 路徑驗證會阻擋遠端 UNC 管道）。

## 服務 IPC 威脅邊界

- **本機同使用者邊界**：由於 `networkhelper-service` 會授權互動式桌面使用者（Windows 為 `allowedClientSid`，Unix 為 `allowedClientUid`），讓非特權桌面介面無須反覆觸發 UAC/sudo 提示即可管理核心，因此以*同一作業系統使用者*身分執行的其他中等完整性處理程序同樣能連線至本機服務 IPC，並查詢 `GET /service/v1/core/endpoint` 以取得核心的本機 Bearer 權杖（從而在不再次跳出提權提示的情況下執行 Hosts 更新或 CA 管理等核心控制面作業）。
- **緩解措施**：Windows 強制完整性標籤 `S:(ML;;NWNR;;;ME)` 會阻擋低完整性與 AppContainer／瀏覽器沙箱處理程序；`reject_remote_clients(true)` 與僅限本機的 IPC 驗證會阻擋遠端用戶端；嚴格的 `Origin` 拒絕機制可防範瀏覽器 CSRF；依使用者 SID/UID 隔離的 ACL 則會阻擋本機其他作業系統使用者。此外，`networkhelper-service` 也會檢查已連線對端的 PID 與執行檔路徑（Windows 使用 `GetNamedPipeClientProcessId` + `QueryFullProcessImageNameW`；Linux 讀取 `/proc/<pid>/exe`；macOS 使用 `proc_pidpath`）。需要嚴格執行檔位置控管的部署環境可在服務環境中設定 `NETWORKHELPER_SERVICE_STRICT_PEER_EXE=1`，以拒絕位於已安裝 NetworkHelper 目錄之外的對端處理程序（針對同使用者攻擊者的作業系統層級處理程序注入防禦，仍屬主機作業系統與端點防護軟體的職責）。

## 已知間接相依性安全公告

- **目前無未解決公告（`tauri 2.13.0` / `glib 0.22.11`）**：先前追蹤的僅限 Linux 間接相依性公告 **`glib 0.18.5`（`GHSA-wrw7-89jp-8q8g` / `RUSTSEC-2024-0429`）** 已透過升級至 `tauri 2.13.0`（`glib 0.22.11`、`gtk 0.19.0`、`webkit2gtk 3.1.0`、`tao 0.38.0`、`wry 0.58.2`、`tray-icon 0.27.0`）解決。`Cargo.lock` 中已不再包含 `glib 0.18.5`，且 CI 與發行工作流程皆會執行 `cargo audit`。

## 回報安全性漏洞

請透過本儲存庫的 GitHub Security Advisories 私下回報安全性問題，並隨附重現步驟、作業系統／架構與受影響版本。在完成修補前，請勿公開揭露漏洞細節。
