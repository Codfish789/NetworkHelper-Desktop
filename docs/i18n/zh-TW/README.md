# NetworkHelper-Desktop

[English](../../../README.md) | [简体中文](../zh-CN/README.md) | **繁體中文** | [日本語](../ja-JP/README.md)

## 概覽

`NetworkHelper-Desktop` 是 [`NetworkHelper-Core`](https://github.com/Codfish789/NetworkHelper-Core) 的跨平台桌面應用程式，採用 **Tauri 2**、**Rust** 與 **React 19** 建置。各平台安裝程式皆為獨立完整封裝，已透過 Tauri sidecar 內建 `networkhelper-core` 與高權限 `networkhelper-service` 背景服務（`src-tauri/tauri.release.conf.json`），無須另外下載核心或服務元件。

## 運作原理

- **三層權限隔離架構**：
  1. **非特權桌面介面與外殼（`src/`、`src-tauri/`）**：以標準使用者權限執行（Windows 為 `asInvoker`，Linux/macOS 為非 root 使用者），GUI 處理程序內完全不含任何網路連線、DNS 探測或 Hosts 檔案編輯邏輯。
  2. **作業系統驗證本機 IPC（`crates/networkhelper-service-protocol/`）**：透過本機 Windows 具名管道（`\\.\pipe\networkhelper-service`）或 Unix Domain Socket（Linux 為 `/run/networkhelper-service/service.sock`，macOS 為 `/var/run/networkhelper-service/service.sock`）通訊，不對外開啟任何 TCP 連接埠。
  3. **特權服務與核心監管（`crates/networkhelper-service/`）**：以 `LocalSystem`（Windows SCM）或 `root`（`systemd` / `launchd`）身分執行，啟動前會對鎖定版本的 `networkhelper-core` 執行檔進行 SHA-256 完整性驗證並持續監管，讓 Hosts 更新、DNS 快取清除、根憑證信任與 `127.0.0.1:443` 連接埠繫結無須反覆跳出 UAC/sudo 授權提示。若尚未安裝系統服務（例如 Linux `.AppImage` 或拖放安裝的 macOS `.dmg`），桌面外殼會自動切換為**使用者 Sidecar 模式（User Sidecar Mode）**。
- **運作模式與 SNI 策略**：
  - **僅 Hosts 最佳化**：對候選 IP 進行延遲測速，並直接更新系統 Hosts 檔案，將網域導向經驗證的最快 IP。
  - **僅 SNI 防護**：透過本機迴環 TLS 代理緩解 SNI 阻斷，不執行延遲測速或 IP 加速。
  - **Hosts 最佳化 + SNI 防護（`combined`）**：結合最快邊緣 IP 最佳化與本機迴環 TLS 代理的抗 SNI 阻斷能力。
  - **原生 TLS 1.3 `ech` 與零 MITM 透傳（`passthrough`）**：支援基於 DNS `HTTPS`(65) ECHConfigList 的原生 RFC 9460 加密 ClientHello（`ech`）與免本地根憑證的零 MITM 分片（`passthrough`），另支援 `auto`、`random`、`empty`、`fragment`、`real`。
- **經驗證的軟體更新與 Core 引擎熱更新**：
  - 內建軟體更新嚴格透過 HTTPS 與 GitHub 白名單進行 SHA-256 及 Ed25519 簽章驗證（`NH_UPDATE_PUBKEY`）；設定頁亦支援透過 `POST /service/v1/core/upgrade` 執行**應用內核心引擎一鍵熱更新**（強制 Ed25519 驗簽、SHA-256 校驗、原子替換及 `/api/v1/healthz` 異常自動回滾）。

## 使用說明

### 安裝與乾淨解除安裝

- **Windows（x64 與 ARM64）**：執行全機（per-machine）模式的 NSIS 安裝程式（`.exe`）。安裝程式會將 `NetworkHelper-Desktop` 安裝至 `%ProgramFiles%`，並自動註冊與啟動 `NetworkHelperService` Windows 服務。最終解除安裝時會自動還原受管 Hosts、清理登入啟動並移除本機 NetworkHelper 根憑證信任（就地升級時保留狀態）。
- **Linux（x64 與 ARM64）**：
  - 安裝 `.deb` 或 `.rpm` 套件即可自動註冊並啟動系統層級的 `systemd` 服務單元（`networkhelper-service.service`）。最終移除套件時會自動還原受管 Hosts、清理本機根憑證信任與迴環防火牆重新導向規則。
  - 亦可直接執行 `.AppImage`，以非特權的使用者 Sidecar 模式運作。
- **macOS（Apple Silicon 與 Intel）**：執行 `.pkg` 安裝程式（自動安裝並註冊常駐 `launchd` 服務），或開啟 `.dmg` 拖放至 `/Applications`。徹底解除安裝請執行 `sudo ./scripts/uninstall-macos.sh`（加 `--purge-data` 一併清除資料）。

### 操作流程

`NetworkHelper-Desktop` 提供精簡專注的 5 頁式桌面介面與首次啟動**新手引導精靈**（環境檢查、情境預設與零 MITM 模式選擇）：

- **首頁**：切換運作模式、直接執行**開始 / 更新 / 停止**、檢視**目前對映**、透過**手動 Hosts 編輯器**編輯系統 Hosts 檔案，並可自**歷史備份**還原。
- **規則**：管理可摺疊群組（支援自訂情境預設、狀態篩選、排序、精確／`*.domain`／中間萬用字元 `cdn-*.example.com`／RE2 `re:...` 比對、單筆覆寫）、多格式匯入與雲端訂閱。
- **代理**：精簡呈現 SNI 代理（原生 **`ech`** 與**零 MITM `passthrough`**）與 HTTPS 根憑證，預設摺疊 **Firefox 原則與開發工具（Git / Node.js / Python / Cargo）一鍵 CA 信任**、**正向代理／額外連接埠／QUIC** 及 **8+ CDN**。
- **活動**：檢視**診斷**（6 策略矩陣、即時網域流量、趨勢圖、可展開明細、健康與 VPN/TUN 健檢，預設摺疊次級工具）、**稽核**、**工作**與**即時日誌**。
- **設定**：排程自動化、**實體網卡出站繫結**（`outboundInterface`）、**本機 DNS 自動接管系統 DNS 與私網直通**、可摺疊進階選項、設定備份還原（含自訂預設）及**軟體與核心引擎熱更新**（Win NSIS／macOS `.pkg`／Linux `.AppImage` 原子替換）。

關閉視窗會最小化至極簡系統匣（狀態徽章 + `開啟`、`開始/更新`、`停止`、`模式 ▸`、`清除 DNS`、`結束`），並支援快捷鍵與原生系統通知。

### 編輯與還原設定

- 規則版本檢查和預設的一次性套用需要配套的 Core。在 Desktop 儲存庫中執行 `npm run stage:sidecars -- --core-dir ../NetworkHelper-Core` 可從相鄰的 Core 原始碼建置。
- 網域和排除網域的每條 `re:` 正規表示式應單獨一行。TLS 驗證選擇「繼承」會清除覆寫值。預設保留完整啟用的群組和部分啟用群組中的個別規則 ID。套用時會停用範圍外的規則，完全沒有相符項目的預設無法套用。
- 「還原對應」會清除靜態 hosts 項目和動態 DNS 對應。代理、DNS 監聽器和排程可以繼續執行。
- Desktop 與 WebUI 共用 `networkhelper-backup.json` 格式版本 1。匯入前請核對預覽。備份含預設清單時會取代目前清單。受保護的規則和認證資訊將略過，認證資訊需另行輸入。
- 請搭配支援 `POST /api/v1/rules/restore` 的 Core。備份檔案上限為 5 MiB。自訂規則依版本整批儲存，發生衝突時停止還原，先前成功寫入的設定仍然生效。
- 設定開發工具的憑證信任時會保留自訂路徑。若 shell 設定檔中的 `networkhelper-ca` 標記損壞，請先修復再套用或移除。

## 從原始碼建置

### 前置需求

- **Node.js 22+**
- **Rust stable**（須含 `rustfmt` 與 `clippy`）
- **Go 1.27+**（僅在從同層目錄 `../NetworkHelper-Core` 建置 `NetworkHelper-Core` 時需要；否則 `npm run stage:sidecars` 會自動下載並以 SHA-256 驗證鎖定版本的 `NetworkHelper-Core` GitHub Release）
- **Linux Tauri 系統相依套件**（Debian/Ubuntu）：
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libxdo-dev libssl-dev
  ```

### 建置與驗證指令

```bash
# 安裝前端相依套件、執行測試並進行型別檢查與介面建置
npm install
npm test
npm run build

# 執行 Rust 工作區測試與嚴格靜態檢查
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings

# 整備並驗證 networkhelper-service 與 networkhelper-core sidecar 執行檔
npm run stage:sidecars

# 建置同時內建核心與服務的獨立平台安裝程式
npm run tauri:build:bundled
```

## 文件與授權條款

- [架構總覽](ARCHITECTURE.md)
- [安全性原則](SECURITY.md)
- [授權條款](../../../LICENSE) — 採用 **MIT + NO CLAUDE License**（`MITNC-1.0` / `LicenseRef-MITNC-1.0`）授權條款。
