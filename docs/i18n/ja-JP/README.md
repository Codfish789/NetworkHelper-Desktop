# NetworkHelper-Desktop

[English](../../../README.md) | [简体中文](../zh-CN/README.md) | [繁體中文](../zh-TW/README.md) | **日本語**

## 概要

`NetworkHelper-Desktop` は、**Tauri 2**・**Rust**・**React 19** で構築された [`NetworkHelper-Core`](https://github.com/Codfish789/NetworkHelper-Core) 向けのクロスプラットフォーム・デスクトップアプリケーションです。各プラットフォーム向けインストーラーは自己完結型であり、`networkhelper-core` と特権デーモン `networkhelper-service` の両方を Tauri サイドカーとして同梱しているため（`src-tauri/tauri.release.conf.json`）、コアやサービスを別途ダウンロードする必要はありません。

## 動作原理

- **3 層権限分離アーキテクチャ**:
  1. **非特権デスクトップ UI ＆シェル（`src/`、`src-tauri/`）**: 標準ユーザー権限で動作します（Windows は `asInvoker`、Linux/macOS は非 root）。GUI 側にはネットワーク通信、DNS 計測、Hosts 編集ロジックを一切含みません。
  2. **OS 認証済みローカル IPC（`crates/networkhelper-service-protocol/`）**: ローカルの Windows 名前付きパイプ（`\\.\pipe\networkhelper-service`）または Unix ドメインソケット（Linux は `/run/networkhelper-service/service.sock`、macOS は `/var/run/networkhelper-service/service.sock`）経由で通信し、TCP ポートは一切公開しません。
  3. **特権サービス＆コア監視（`crates/networkhelper-service/`）**: `LocalSystem`（Windows SCM）または `root`（`systemd` / `launchd`）として常駐し、起動前に固定バージョンの `networkhelper-core` バイナリを SHA-256 で検証したうえで継続的に監視します。これにより、Hosts の更新、DNS キャッシュのフラッシュ、ルート CA の信頼設定、`127.0.0.1:443` のバインドを、UAC/sudo プロンプトを毎回表示することなく実行できます。システムサービスが未インストールの場合（Linux の `.AppImage` やドラッグ＆ドロップ導入した macOS の `.dmg` など）、デスクトップシェルは自動的に**ユーザーサイドカーモード（User Sidecar Mode）**へフォールバックします。
- **動作モード**:
  - **Hosts 最適化のみ**: 候補 IP のレイテンシを計測し、検証済みの最速 IP へドメインをルーティングするようシステムの Hosts ファイルを直接更新します。
  - **SNI 保護のみ**: レイテンシ計測や IP 最適化を行わず、ローカルのループバック TLS プロキシを通じて SNI 遮断を回避します。
  - **Hosts 最適化 + SNI 保護（`combined`）**: 最速エッジ IP による最適化と、ローカルのループバック TLS プロキシによる SNI 遮断対策を組み合わせて適用します。
- **検証済みソフトウェア更新**:
  - 内蔵のアップデート確認および自動更新機能は、公式 GitHub Releases（`Codfish789/NetworkHelper-Desktop`）のみを HTTPS で参照します。厳格な GitHub ホスト許可リストを適用し、インストーラー起動前に公開済みの `SHA256SUMS-*.txt` ファイルと照合してフェイルクローズ方式の SHA-256 検証を行います。SHA-256 が一致する場合のキャッシュ済みインストーラー再利用、古いインストーラーの自動削除、ダウンロードのキャンセル、およびオプションのフェイルクローズ Ed25519 署名検証（CI で `secrets.RELEASE_SIGNING_KEY` により `.sig` を生成し、ビルド時に固定された `NH_UPDATE_PUBKEY` 変数／環境変数で検証）にも対応しています。

## 使い方

### インストール

- **Windows（x64 ＆ ARM64）**: マシン全体（per-machine）向けの NSIS インストーラー（`.exe`）を実行します。`%ProgramFiles%` 配下に `NetworkHelper-Desktop` がインストールされ、`NetworkHelperService` Windows サービスが自動的に登録・起動されます。
- **Linux（x64 ＆ ARM64）**:
  - `.deb` または `.rpm` パッケージをインストールすると、システム全体の `systemd` ユニット（`networkhelper-service.service`）が自動的に登録・起動されます。
  - または `.AppImage` を直接実行し、非特権のユーザーサイドカーモードで利用できます。
- **macOS（Apple Silicon ＆ Intel）**: `.dmg` を開き、`NetworkHelper Desktop.app` を `/Applications` にドラッグ＆ドロップします（既定ではユーザーサイドカーモードで動作します）。`launchd` による常駐 root サービスモードを有効にするには、次を実行してください:
  ```bash
  sudo "/Applications/NetworkHelper Desktop.app/Contents/MacOS/networkhelper-service" install --allowed-uid "$(id -u)"
  ```

### 基本操作

`NetworkHelper-Desktop` は、目的に絞った 5 ページのデスクトップ UI を提供します。

- **ホーム**: 動作モードを切り替え、直接**開始 / 更新 / 停止**を実行するか、**変更をプレビュー（Preview Changes）**をクリックして差分を確認してから適用できます。**有効なマッピング**の確認、**手動 Hosts エディタ**によるシステム Hosts ファイルの編集、**バックアップ履歴**からの復元も行えます。
- **ルール**: 折りたたみ可能な内蔵・カスタムルールグループ（個別ルールおよび内蔵ルールのリセットを含む）や、リモートクラウドのルール購読（ドライラン差分確認および SHA-256 / Ed25519 署名検証に対応）を管理します。
- **プロキシ**: ローカル SNI 保護プロキシの制御、HTTPS ルート証明書の管理・エクスポート、稼働中のアップストリームと SNI キャッシュの確認、DNS 解決診断、および 6 社の CDN プロバイダー向けエッジ IP プールの確認・更新を行います。
- **アクティビティ**: **診断**（計測結果、ヘルスチェック、環境チェック、DNS リゾルバ）、**監査履歴**、**ジョブ一覧**を確認し、コアおよびデスクトップ双方の**ライブログ**をフィルタリング・エクスポートします。
- **設定**: 定期自動最適化、エッジ IP 自動更新、ライト／ダーク外観、表示言語（`en-US`、`zh-CN`、`zh-TW`、`ja-JP`）、デスクトップ設定（**ログイン時に自動起動**、`--minimized` による**最小化起動**、**閉じるときトレイへ格納**、**自動アップデート確認**、**デスクトップログレベル**）、**ソフトウェア更新**を構成します。

既定では、メインウィンドウを閉じるとアプリはシステムトレイに格納され、サービス管理下の `NetworkHelper-Core` インスタンスは停止せずに稼働し続けます（ウィンドウの再表示や完全終了はトレイメニューから操作できるほか、設定で**閉じるときトレイへ格納**を無効にするとそのまま終了します）。`--minimized` を指定して起動するとシステムトレイに直接格納されます。起動時に自動でアップデートを確認し（設定で変更可能）、新しいリリースが利用可能な場合は左下のサイドバーに赤い**ダウンロード**ボタンを表示します。手動でのアップデート確認は**設定 → ソフトウェア更新**から行えます。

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
