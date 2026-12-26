# NetworkHelper-Desktop

[English](../../../README.md) | [简体中文](../zh-CN/README.md) | [繁體中文](../zh-TW/README.md) | **日本語**

## 概要

`NetworkHelper-Desktop` は、**Tauri 2**・**Rust**・**React 19** で構築された [`NetworkHelper-Core`](https://github.com/Codfish789/NetworkHelper-Core) 向けのクロスプラットフォーム・デスクトップアプリケーションです。各プラットフォーム向けインストーラーは自己完結型であり、`networkhelper-core` と特権デーモン `networkhelper-service` の両方を Tauri サイドカーとして同梱しているため（`src-tauri/tauri.release.conf.json`）、コアやサービスを別途ダウンロードする必要はありません。

## 動作原理

- **3 層権限分離アーキテクチャ**:
  1. **非特権デスクトップ UI ＆シェル（`src/`、`src-tauri/`）**: 標準ユーザー権限で動作します（Windows は `asInvoker`、Linux/macOS は非 root）。GUI 側にはネットワーク通信、DNS 計測、Hosts 編集ロジックを一切含みません。
  2. **OS 認証済みローカル IPC（`crates/networkhelper-service-protocol/`）**: ローカルの Windows 名前付きパイプ（`\\.\pipe\networkhelper-service`）または Unix ドメインソケット（Linux は `/run/networkhelper-service/service.sock`、macOS は `/var/run/networkhelper-service/service.sock`）経由で通信し、TCP ポートは一切公開しません。
  3. **特権サービス＆コア監視（`crates/networkhelper-service/`）**: `LocalSystem`（Windows SCM）または `root`（`systemd` / `launchd`）として常駐し、起動前に固定バージョンの `networkhelper-core` バイナリを SHA-256 で検証したうえで継続的に監視します。これにより、Hosts の更新、DNS キャッシュのフラッシュ、ルート CA の信頼設定、`127.0.0.1:443` のバインドを、UAC/sudo プロンプトを毎回表示することなく実行できます。システムサービスが未インストールの場合（Linux の `.AppImage` やドラッグ＆ドロップ導入した macOS の `.dmg` など）、デスクトップシェルは自動的に**ユーザーサイドカーモード（User Sidecar Mode）**へフォールバックします。
- **動作モードと SNI 戦略**:
  - **Hosts 最適化のみ**: 候補 IP のレイテンシを計測し、検証済みの最速 IP へドメインをルーティングするようシステムの Hosts ファイルを直接更新します。
  - **SNI 保護のみ**: レイテンシ計測や IP 最適化を行わず、ローカルのループバック TLS プロキシを通じて SNI 遮断を回避します。
  - **Hosts 最適化 + SNI 保護（`combined`）**: 最速エッジ IP による最適化と、ローカルのループバック TLS プロキシによる SNI 遮断対策を組み合わせて適用します。
  - **ネイティブ TLS 1.3 `ech` ＆ ゼロ MITM（`passthrough`）**: DNS `HTTPS`(65) ECHConfigList を用いる RFC 9460 暗号化 ClientHello（`ech`）およびローカル Root CA 不要のゼロ MITM 分割（`passthrough`）に対応（`auto` / `random` / `empty` / `fragment` / `real` も併用可能）。
- **検証済みアップデート＆Core エンジン・ホットアップデート**:
  - 公式 GitHub Releases に対する HTTPS＋SHA-256＋Ed25519 署名検証（`NH_UPDATE_PUBKEY`）に加え、設定画面から `POST /service/v1/core/upgrade` 経由で**アプリ内 Core エンジン即時更新**（Ed25519＋SHA-256 検証・アトミック置換・ヘルスチェック失敗時の自動ロールバック）を実行できます。

## 使い方

### インストールとクリーンアンインストール

- **Windows（x64 ＆ ARM64）**: マシン全体（per-machine）向けの NSIS インストーラー（`.exe`）を実行します。`%ProgramFiles%` 配下に `NetworkHelper-Desktop` がインストールされ、`NetworkHelperService` Windows サービスが自動的に登録・起動されます。アンインストール時は管理下の Hosts 復元、自動起動の削除、ローカル NetworkHelper ルート CA 信頼の解除を自動で行います（アップグレード時は設定を保持）。
- **Linux（x64 ＆ ARM64）**:
  - `.deb` または `.rpm` パッケージをインストールすると、システム全体の `systemd` ユニット（`networkhelper-service.service`）が自動的に登録・起動されます。完全アンインストール時は管理下 Hosts の復元、ローカルルート CA 信頼アンカー削除、ループバック向けファイアウォールリダイレクト規則のクリーンアップを自動で実行します。
  - または `.AppImage` を直接実行し、非特権のユーザーサイドカーモードで利用できます。
- **macOS（Apple Silicon ＆ Intel）**: `.dmg` を開き、`NetworkHelper Desktop.app` を `/Applications` にドラッグ＆ドロップします（既定ではユーザーサイドカーモードで動作します）。`launchd` による常駐 root サービスモードを有効にするには、次を実行してください:
  ```bash
  sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"
  ```
  macOS でクリーンアンインストールを行う場合（LaunchDaemon 停止、`/etc/hosts` 管理ブロック復元、ローカルルート CA の削除、アプリ本体の削除）:
  ```bash
  sudo ./scripts/uninstall-macos.sh          # --purge-data を付けると設定・状態データも削除
  ```

### 基本操作

`NetworkHelper-Desktop` は、目的に絞った 5 ページのデスクトップ UI と初回起動時の**セットアップウィザード**（環境チェック、利用シナリオ選択、ゼロ MITM モード設定）を提供します。

- **ホーム**: 動作モードを切り替え、直接**開始 / 更新 / 停止**を実行でき、**有効なマッピング**の確認、**手動 Hosts エディタ**によるシステム Hosts ファイルの編集、**バックアップ履歴**からの復元も行えます。
- **ルール**: 折りたたみ可能な内蔵・カスタムルールグループ（状態フィルタ、レイテンシ／名前ソート、グループ補完、制御された `*.domain` ワイルドカード、個別ルール計測およびモード／SNI／CDN／TLS 上書き、リセット）を管理し、複数形式のルールインポート（**YAML/JSON CloudPack、Hosts ファイル、ドメイン一覧、Clash/geosite ルールセット**）やリモートクラウド購読（ドライラン差分確認・SHA-256 / Ed25519 署名検証）に対応します。
- **プロキシ**: ローカル SNI 保護プロキシ（ネイティブ **`ech`** ＆ **ゼロ MITM `passthrough`**）、ループバック限定**フォワード HTTP/SOCKS5**、**追加ポート**、**QUIC ブロック**、**Firefox エンタープライズポリシー（`policies.json`）** および **Git CA 信頼**のワンクリック適用／解除、**8 社＋カスタム CDN** を管理します。
- **アクティビティ**: **診断**（ネイティブ **`ech`** を含む 6 戦略マトリクス、**ライブドメイントラフィック**、**トレンドチャート**、**展開可能な計測結果**、VPN/TUN 競合検出）、**監査履歴**、**ジョブ**、**ライブログ**を確認できます。
- **設定**: スケジュール、**ローカル DNS フォワーダ**（ループバック `:53` **OS システム DNS 自動切替・ワンクリック復元**＆**プライベート/LAN ドメイン転送**）、アップストリーム DNS、プローブ調整、通知／アラート、および**ソフトウェア＆Core エンジン即時更新**を構成します。

既定では、メインウィンドウを閉じるとアプリはライブ状態バッジ（稼働中／警告／停止）付きのシステムトレイに格納され、サービス管理下の `NetworkHelper-Core` インスタンスは稼働し続けます。アプリ内ショートカット（`Ctrl/Cmd+Shift+S` で開始／停止、`Ctrl/Cmd+K` でルール検索、`Ctrl/Cmd+Shift+D` でドメイン診断）も利用できます。`--minimized` を指定して起動するとシステムトレイに直接格納され、最小化中の更新検出やヘルス異常をネイティブ通知で受け取れます。起動時に自動でアップデートを確認し（設定で変更可能）、新しいリリースが利用可能な場合は左下のサイドバーにダウンロードボタンを表示します。手動でのアップデート確認は**設定 → ソフトウェア更新**から行えます。

## ソースからのビルド

### 前提条件

- **Node.js 22+**
- **Rust stable**（`rustfmt` および `clippy` を含む）
- **Go 1.27+**（隣接する `../NetworkHelper-Core` チェックアウトから `NetworkHelper-Core` をビルドする場合のみ必要です。それ以外の場合、`npm run stage:sidecars` が固定バージョンの `NetworkHelper-Core` GitHub Release を自動的にダウンロードし、SHA-256 検証を行います）
- **Linux Tauri システムパッケージ**（Debian/Ubuntu）:
  ```bash
  sudo apt-get install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf libxdo-dev libssl-dev
  ```

### ビルドおよび検証コマンド

```bash
# フロントエンド依存関係のインストール、テスト実行、型チェックおよび UI ビルド
npm install
npm test
npm run build

# Rust ワークスペースのテストおよび厳格な lint チェックを実行
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings

# networkhelper-service および networkhelper-core サイドカーを配置・検証
npm run stage:sidecars

# コアとサービスの両方を同梱した自己完結型インストーラーをビルド
npm run tauri:build:bundled
```

## ドキュメントとライセンス

- [アーキテクチャ概要](ARCHITECTURE.md)
- [セキュリティポリシー](SECURITY.md)
- [ライセンス](../../../LICENSE) — **MIT + NO CLAUDE License**（`MITNC-1.0` / `LicenseRef-MITNC-1.0`）の下で公開されています。
