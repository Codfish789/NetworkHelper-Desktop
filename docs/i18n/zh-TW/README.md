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
- **macOS（Apple Silicon 與 Intel）**：開啟 `.dmg` 並將 `NetworkHelper Desktop.app` 拖放至 `/Applications`（預設以使用者 Sidecar 模式執行）。若要透過 `launchd` 啟用常駐 root 服務模式，請執行：
  ```bash
  sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"
  ```
  若要在 macOS 上徹底解除安裝（停止 LaunchDaemon、還原 `/etc/hosts` 受管區塊、移除系統鑰匙圈中的本機根憑證並移除應用程式套件）：
  ```bash
  sudo ./scripts/uninstall-macos.sh          # 加上 --purge-data 可一併清除設定與狀態資料
  ```

### 操作流程

`NetworkHelper-Desktop` 提供精簡專注的 5 頁式桌面介面與首次啟動**新手引導精靈**（環境檢查、情境預設與零 MITM 模式選擇）：

- **首頁**：切換運作模式、直接執行**開始 / 更新 / 停止**、檢視**目前對映**、透過**手動 Hosts 編輯器**編輯系統 Hosts 檔案，並可自**歷史備份**還原。
- **規則**：管理可摺疊的內建與自訂規則群組（狀態篩選標籤、延遲／名稱排序、群組自動補全、受控 `*.domain` 萬用字元、單筆規則測速與模式／SNI／CDN／TLS 覆寫、規則重設），支援多格式匯入（**YAML/JSON 雲端規則包、Hosts 檔案、純網域清單、Clash/geosite 規則集**），以及遠端雲端規則訂閱（支援乾跑差異預覽與 SHA-256 / Ed25519 簽章驗證）。
- **代理**：控制本機 SNI 防護代理（含原生 **`ech`** 與**零 MITM `passthrough`**）、本機迴環**正向 HTTP/SOCKS5 代理**、**額外迴環連接埠**與**封鎖本機 UDP/443 QUIC**；支援一鍵套用／移除 **Firefox 企業原則（`policies.json`）** 與 **Git CA 信任**，以及管理 **8 家內建 CDN + 自訂 CDN**。
- **活動**：檢視**診斷**（含原生 **`ech`** 的 6 策略矩陣、**即時網域流量**、**延遲與速度趨勢圖**、**可展開測速明細**、環境健檢一鍵修復與 VPN/TUN 衝突偵測）、**稽核紀錄**、**工作清單**與**即時日誌**。
- **設定**：設定排程任務、**本機 DNS 轉發器**（迴環 `:53` **自動接管系統 DNS**、一鍵還原與**私網域名直通**）、上游 DNS 解析器、探測與評分調校、警報與通知、備份還原以及**軟體與核心引擎一鍵熱更新**。

預設情況下，關閉主視窗會將應用程式隱藏至帶有即時狀態徽章（啟用中／警告／已停止）的系統匣，不會中止由系統服務監管的 `NetworkHelper-Core` 執行個體。支援應用內快捷鍵（`Ctrl/Cmd+Shift+S` 開始／停止、`Ctrl/Cmd+K` 跳至規則搜尋、`Ctrl/Cmd+Shift+D` 跳至網域診斷）。以 `--minimized` 參數啟動時會直接最小化至系統匣，最小化期間亦可接收更新或健康警告的原生桌面通知。應用程式會在啟動時自動檢查更新（可於設定中調整），偵測到新版本時會在左下角側邊欄顯示下載更新按鈕；手動檢查更新位於**設定 → 軟體更新**中。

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
