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
  - **ゼロ MITM パススルー（`passthrough`）**: ローカル HTTPS ルート CA のインストールを必要とせず、TCP レイヤーで TLS ClientHello を分割して SNI 検査を回避します（`auto`、`random`、`empty`、`fragment`、`real` の各戦略も利用可能）。
- **検証済みソフトウェア更新**:
  - 内蔵のアップデート確認および自動更新機能は、公式 GitHub Releases（`Codfish789/NetworkHelper-Desktop`）のみを HTTPS で参照します。厳格な GitHub ホスト許可リストを適用し、インストーラー起動前に公開済みの `SHA256SUMS-*.txt` ファイルと照合してフェイルクローズ方式の SHA-256 検証を行います。SHA-256 が一致する場合のキャッシュ済みインストーラー再利用、古いインストーラーの自動削除、ダウンロードのキャンセル、およびオプションのフェイルクローズ Ed25519 署名検証（CI で `secrets.RELEASE_SIGNING_KEY` により `.sig` を生成し、ビルド時に固定された `NH_UPDATE_PUBKEY` 変数／環境変数で検証）にも対応しています。設定画面からは実行中の `NetworkHelper-Core` バージョンと最新の公式リリースとの比較確認も可能です。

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
- **プロキシ**: ローカル SNI 保護プロキシ（**ゼロ MITM `passthrough`** を含む）の制御、ループバック限定の**フォワード HTTP/SOCKS5 プロキシ**（`HTTP_PROXY` / `SOCKS5` 設定スニペットのコピー対応）、**追加ループバックポート**、**ローカル UDP/443 QUIC ブロック**、HTTPS ルート証明書の管理とランタイム信頼スニペット（PowerShell/POSIX、Git/Node/Python/Cargo/Docker、**Firefox エンタープライズポリシー `policies.json`**）、アップストリームと SNI キャッシュの確認、DNS 解決診断、**8 社の内蔵 CDN プロバイダー**（`Cloudflare`、`Fastly`、`AWS CloudFront`、`Akamai`、`Gcore`、`Bunny CDN`、`Google GFE`、`Azure Front Door`）と**カスタム CDN プロバイダー／HTTPS フィード**を管理します。
- **アクティビティ**: **診断**（URL ホスト抽出・5 戦略 SNI マトリクス・**ECH** 検出・ワンクリック修正を備えた**ドメイン診断**、ホスト別の通信量／レイテンシ／エラーを表示する**ライブドメイントラフィック**、インラインの**レイテンシ＆速度トレンドチャート**、各ドメイン選定と候補 IP 詳細を展開できる**計測結果**、ヘルスチェック、ワンクリック修正と VPN/TUN 競合検出を備えた環境チェック、DNS リゾルバ）、**監査履歴**、**ジョブ一覧**を確認し、コアおよびデスクトップ双方の**ライブログ**をフィルタリング・エクスポートします。
- **設定**: 定期自動最適化、定期速度テスト、エッジ IP 自動更新、折りたたみ式の**アップストリーム DNS リゾルバ**（`doh`/`dot`/`udp`）、**プローブ＆スコア調整**（デュアルスタックループバック Hosts を含む）、**アラート＆通知**（ネイティブデスクトップ通知および Webhook / Telegram / Gotify / Bark 通知とテスト送信）、設定のバックアップ／復元、ライト／ダーク外観、表示言語（`en-US`、`zh-CN`、`zh-TW`、`ja-JP`）、デスクトップ設定（**ログイン時に自動起動**、`--minimized` による**最小化起動**、**閉じるときトレイへ格納**、**自動アップデート確認**、**デスクトップ通知**、**デスクトップログレベル**）、**ソフトウェア＆コア更新**を構成します。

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
