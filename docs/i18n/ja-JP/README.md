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
- **macOS（Apple Silicon ＆ Intel）**: `.pkg` インストーラーを実行すると `/Applications` への導入と常駐 `launchd` サービス登録が自動完了します（`.dmg` によるドラッグ＆ドロップ導入にも対応）。クリーンアンインストールは `sudo ./scripts/uninstall-macos.sh`（`--purge-data` で設定データも削除）。

### 基本操作

`NetworkHelper-Desktop` は、目的に絞った 5 ページのデスクトップ UI と初回起動時の**セットアップウィザード**（環境チェック、利用シナリオ選択、ゼロ MITM モード設定）を提供します。

- **ホーム**: 動作モードを切り替え、直接**開始 / 更新 / 停止**を実行でき、**有効なマッピング**の確認、**手動 Hosts エディタ**によるシステム Hosts ファイルの編集、**バックアップ履歴**からの復元も行えます。
- **ルール**: 折りたたみグループ、カスタムシナリオプリセット、フィルタ／ソート、完全一致・`*.domain`・中間ワイルドカード `cdn-*.example.com`・線形時間 RE2 `re:...` 照合、マルチフォーマット取り込み、クラウド購読を管理します。
- **プロキシ**: SNI 保護（ネイティブ **`ech`** ＆ **ゼロ MITM `passthrough`**）と HTTPS ルート証明書を簡潔に表示し、**Firefox ポリシー＆開発ツール（Git / Node.js / Python / Cargo）ワンクリック CA 信頼**・**フォワードプロキシ／追加ポート／QUIC**・**8+ CDN** を折りたたみパネルに整理しています。
- **アクティビティ**: **診断**（6 戦略マトリクス、ライブ流量、トレンドチャート、展開可能な計測結果、VPN/TUN 検出）、**監査**、**ジョブ**、**ライブログ**を確認できます。
- **設定**: 自動化、**物理 NIC 送信バインド**（`outboundInterface`）、**ローカル DNS システム自動切替＆プライベート転送**、折りたたみ式詳細設定、バックアップ／復元（カスタムプリセット含む）、**ソフトウェア＆Core エンジン即時更新**（Win NSIS / macOS `.pkg` / Linux `.AppImage` 原地置換）を構成します。

ウィンドウを閉じると状態バッジ付きのミニマルなシステムトレイ（`開く`・`開始/更新`・`停止`・`モード ▸`・`DNS フラッシュ`・`終了`）へ格納されます。

### 設定の編集と復元

- バージョン付き編集とプリセットの一括適用には対応する Core が必要です。Desktop リポジトリで `npm run stage:sidecars -- --core-dir ../NetworkHelper-Core` を実行すると、隣の Core ソースからビルドできます。
- 除外ドメインを含め、`re:` は 1 行に 1 件ずつ入力します。TLS 検証で「継承」を選ぶと上書きが解除されます。プリセットには全件有効なグループと、一部だけ有効なグループの個別 ID を保存します。適用時に選択外のルールは無効になります。一致するルールがない場合は適用できません。
- 「マッピングを解除」は静的 hosts エントリと動的 DNS マッピングを解除します。プロキシ、DNS リスナー、スケジュールは引き続き動作します。
- Desktop と WebUI は `networkhelper-backup.json` 形式のバージョン 1 を共有します。インポート前にプレビューを確認してください。プリセット一覧があれば現在の一覧が置き換わります。保護されたルールと認証情報は除外されます。認証情報は別途入力してください。
- `POST /api/v1/rules/restore` に対応する Core を使用してください。バックアップは 5 MiB までです。カスタムルールをバージョン付きで一括保存し、競合時には復元を中止します。先に保存した設定は維持されます。
- 開発ツールの証明書設定では既存のカスタムパスを保持します。シェル設定の `networkhelper-ca` マーカーが壊れている場合は修復してから適用または削除してください。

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
