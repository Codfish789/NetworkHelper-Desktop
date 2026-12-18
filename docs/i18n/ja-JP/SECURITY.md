# セキュリティポリシー

[English](../../../SECURITY.md) | [简体中文](../zh-CN/SECURITY.md) | [繁體中文](../zh-TW/SECURITY.md) | **日本語**

## セキュリティアーキテクチャと境界

- **最小権限実行（`asInvoker`）と昇格時の隔離**: デスクトップアプリは非特権権限（Windows では `asInvoker`、Linux/macOS では非 root ユーザー）で実行され、特権を要する処理（システム Hosts の更新、ルート CA 信頼管理、ローカル SNI プロキシのバインド）は、OS 認証済みローカル IPC を介して同梱の `LocalSystem`/`root` デーモン `NetworkHelperService` に委譲します。WebView には最小権限のケイパビリティマニフェスト（`src-tauri/capabilities/default.json`、イベント購読のみ許可）と強化された Content Security Policy（`object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`）を強制適用します。Windows 上でデスクトップアプリが明示的に昇格起動（「管理者として実行」）された場合、WebView2 のブラウザプロファイルをユーザー単位で `C:\ProgramData\NetworkHelper-WebView\<user_sid>` へ隔離し（親ディレクトリ `C:\ProgramData\NetworkHelper-WebView` は `SY`/`BA` 所有・`SE_DACL_PROTECTED` 有効で AppContainer には非継承の通過権限 `FX` のみを付与、ユーザー別プロファイルは `SY`/`BA` 所有・`SE_DACL_PROTECTED` 有効で AppContainer `AC`/`S-1-15-2-2` のみに `WRITE_DAC`/`WRITE_OWNER` を除いた Modify/RWXD を付与し中整合性 `{user_sid}` を除外、さらに毎起動時に非変更のサブツリー検証でリパースポイント・ジャンクション・シンボリックリンクを拒否）、昇格時のデスクトップログは管理者専用の `C:\ProgramData\NetworkHelper\desktop-logs`、昇格時のアップデートステージングは `C:\ProgramData\NetworkHelper\updates` へ分離し、`C:\ProgramData\NetworkHelper`（`core`、`service`、`desktop-logs`、`updates`）を厳格に `SY`/`BA` 専用に保ったうえで、昇格時のフォールバックサイドカーを `--mode service --data-dir <ProgramData\NetworkHelper\core>` に限定します。
- **検証済みソフトウェア更新**: アップデート確認とインストーラーの自動ダウンロードは、公式 GitHub Releases（`Codfish789/NetworkHelper-Desktop`）のみに HTTPS でハードコードされており、明示的な GitHub ホスト許可リスト（`api.github.com`、`github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`）、リダイレクト回数の上限、200 MiB のサイズ制限、リパースポイント・ハードリンクを禁止したローカルステージング（Windows 昇格時は管理者専用の `C:\ProgramData\NetworkHelper\updates` を使用し、`.part` ファイルは排他共有モードで保護）、古いインストーラーの自動削除、検証済みキャッシュの再利用、ダウンロードキャンセルに対応しています。起動前には読み取りロック済みハンドル（`FILE_SHARE_READ`）上で公開済み `SHA256SUMS*.txt` と照合するフェイルクローズ方式の定数時間 SHA-256 検証（`ShellExecuteW` 完了まで同ハンドルを保持）を行い、ビルド時に `NH_UPDATE_PUBKEY`（32 バイトの 16 進数または Base64 公開鍵）が固定され、かつリリースが `secrets.RELEASE_SIGNING_KEY`（`openssl pkeyutl -sign -rawin`）で署名されている場合は `SHA256SUMS*.txt.sig` に対するフェイルクローズ Ed25519 署名検証も実施します。起動時の作業ディレクトリは `%SystemRoot%\System32` に固定されます。
- **マシン単位インストーラーとクリーンなライフサイクル**:
  - Windows インストーラーは `perMachine` モード（`%ProgramFiles%`）で動作し、昇格前に非特権の中整合性プロセスが同梱サイドカーを改ざんすることを防ぎます。
  - ネイティブ OS インストーラー（Windows NSIS の `NSIS_HOOK_POSTINSTALL` / `NSIS_HOOK_PREUNINSTALL`、Linux `.deb`/`.rpm` の `postinst` / `prerm`）は、同梱の `networkhelper-service` と `networkhelper-core` を自動で導入・更新し、パッケージ削除時には `networkhelper-service` を完全にアンインストールして孤立した `SYSTEM`/`root` デーモンを残しません。
  - デスクトップリリースでは、`networkhelper-core` と `networkhelper-service` を各プラットフォーム向けインストーラー内にのみ同梱します（単体のサービスバイナリは公開しません）。
- **強化された SYSTEM サービス（`networkhelper-service`）**:
  - **TCP ポートを一切公開しない**: OS 認証済みローカル IPC（Windows は `\\.\pipe\networkhelper-service`、Linux は `/run/networkhelper-service/service.sock`、macOS は `/var/run/networkhelper-service/service.sock`）のみで通信します。
  - OS レベルのピア認証を強制: Windows では中必須整合性ラベル（`S:(ML;;NWNR;;;ME)`）付きの保護済み SDDL DACL、厳格に検証されたローカル／ドメイン（`S-1-5-21-...`）または Entra ID（`S-1-12-1-...`）のユーザー SID（検証失敗時は `SY`/`BA` 専用へフェイルクローズ）、およびパイプクライアントの `SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION` を適用します。Unix では `0750`/`0660` パーミッションとカーネルの `SO_PEERCRED` / `LOCAL_PEERPID` による UID 検証を実施します。
  - `NetworkHelper` ディレクトリツリー内の所有対象セグメントすべて（`C:\ProgramData\NetworkHelper` およびその配下、`C:\Program Files\NetworkHelper` およびその配下）について所有権を回収し保護済み `SY`/`BA` 専用 DACL を適用します。正規化前に完全な親ディレクトリチェーンとリパースポイント／シンボリックリンク不在を確認し、リパースポイント無効の読み取り専用ハンドルと ACL 検査で `core-endpoint.json` を検証したうえで、`networkhelper-core --mode service` の起動前に単一のオープン済みハンドルに対して定数時間 SHA-256 整合性検証を行います。
  - 公開する操作は厳格に制約されたライフサイクル操作（`healthz`、`status`、`start`、`stop`、`restart`、`endpoint`）のみとし、`Origin` ヘッダーの拒否、`no-store`/`nosniff`/`DENY` レスポンスヘッダーの付与を行い、クライアント指定のバイナリパスやコマンドフラグは一切受け付けません。
- **管理者限定のコアログ**: コアの SYSTEM/root ログディレクトリ（`C:\ProgramData\NetworkHelper\core\logs`、`/var/lib/networkhelper-core/logs`）は常に管理者専用に保たれます。サービスモードで非特権デスクトップからコアのログフォルダが要求された場合、エクスプローラーで管理者専用ディレクトリを開く代わりに、認証済み Control API 経由で直近のログをユーザー専用の `<desktop_logs_dir>/core-exports/` へエクスポートします。
- **インストーラー専用のサービス導入と AppImage 保護**: デスクトップランタイム自体はアプリ内からの OS 昇格ヘルパー（`ShellExecuteExW runas`、`pkexec`、`osascript`）を公開・呼び出しません。`NetworkHelperService` の導入・更新・削除はマシン単位の OS インストーラー（Windows NSIS、Linux `.deb`/`.rpm` パッケージスクリプト、または管理者による明示的な CLI `networkhelper-service install` / `uninstall`）のみで実施されます。Linux の `APPIMAGE` FUSE マウントはパッケージ選択およびユーザーサイドカーモード運用のために正確に検出されます。
- **WebView への機密情報および特権ライフサイクル操作の非公開**: コアの Bearer トークンは Rust バックエンド内部のみに留め、未使用の特権サービス／サイドカー／エンドポイント管理コマンドは WebView の IPC サーフェスに公開しません。平文 `http://` エンドポイントはオリジンのみのループバックに制限し（リモートホストには `https://` を必須とし、HTTP リダイレクトと環境プロキシを無効化、レスポンスサイズ上限 16 MiB）、ローカル限定 IPC パス検証によってリモート UNC パイプを遮断します。

## サービス IPC の脅威境界

- **ローカル同一ユーザー境界**: 非特権デスクトップ UI が毎回の UAC/sudo プロンプトなしでコアを管理できるよう、`networkhelper-service` は対話型デスクトップユーザー（Windows は `allowedClientSid`、Unix は `allowedClientUid`）を認可します。このため、*同じ OS ユーザー*として実行されている他の中整合性プロセスもローカルのサービス IPC に接続し、`GET /service/v1/core/endpoint` を照会してコアのローカル Bearer トークンを取得できます（これにより、追加の昇格プロンプトなしに Hosts 更新や CA 管理などのコア制御プレーン操作が可能になります）。
- **緩和策**: 低整合性および AppContainer／ブラウザサンドボックスプロセスは Windows 必須整合性ラベル `S:(ML;;NWNR;;;ME)` によって遮断され、リモートクライアントは `reject_remote_clients(true)` とローカル限定 IPC 検証で遮断され、ブラウザ CSRF は厳格な `Origin` 拒否で防止され、同一マシン上の他 OS ユーザーはユーザー単位の SID/UID ACL で遮断されます。さらに `networkhelper-service` は、接続元ピアの PID と実行ファイルパスを検査します（Windows は `GetNamedPipeClientProcessId` + `QueryFullProcessImageNameW`、Linux は `/proc/<pid>/exe`、macOS は `proc_pidpath`）。厳格なバイナリ配置制限が必要な環境では、サービス環境変数に `NETWORKHELPER_SERVICE_STRICT_PEER_EXE=1` を設定することで、インストール済みの NetworkHelper ディレクトリ外のピアを拒否できます（同一ユーザー攻撃者に対する OS レベルのプロセスインジェクション防御は、ホスト OS およびエンドポイント保護製品の責務となります）。

## 既知の推移的依存関係アドバイザリ

- **現在アクティブなものはありません（`tauri 2.13.0` / `glib 0.22.11`）**: 以前追跡していた Linux 限定の推移的アドバイザリ **`glib 0.18.5`（`GHSA-wrw7-89jp-8q8g` / `RUSTSEC-2024-0429`）** は、`tauri 2.13.0`（`glib 0.22.11`、`gtk 0.19.0`、`webkit2gtk 3.1.0`、`tao 0.38.0`、`wry 0.58.2`、`tray-icon 0.27.0`）へのアップグレードにより解消されました。`glib 0.18.5` は `Cargo.lock` から完全に除去されており、CI およびリリースワークフローで `cargo audit` を実行しています。

## 脆弱性の報告

セキュリティ上の問題を発見された場合は、このリポジトリの GitHub Security Advisories から非公開でご報告ください。再現手順、OS／アーキテクチャ、影響を受けるバージョンを併せてお知らせください。修正が完了する前の公開はご遠慮ください。
