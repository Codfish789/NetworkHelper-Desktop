# NetworkHelper-Desktop アーキテクチャ

[English](../../../ARCHITECTURE.md) | [简体中文](../zh-CN/ARCHITECTURE.md) | [繁體中文](../zh-TW/ARCHITECTURE.md) | **日本語**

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

## ワークスペース Crates

- `crates/networkhelper-service-protocol`: サービス定数、OS IPC パス、動的な特権インストール／データディレクトリ（Windows の `%ProgramFiles%` / `%ProgramData%`）、Windows ACL・ディレクトリ強化ヘルパー、および `networkhelper-service` と `src-tauri` 間で共有される型付き IPC DTO の単一情報源（Single Source of Truth）。
- `crates/networkhelper-service`: ネイティブの `LocalSystem` / `root` デーモン。短時間の連続クラッシュを抑止するサーキットブレーカー、Windows Job Object / Linux `PR_SET_PDEATHSIG` による子プロセス封じ込め、定数時間 SHA-256 バイナリ検証、および TUI 管理サービスとの排他制御チェックを実装します。
- `src-tauri`: 非特権（`asInvoker`）の Tauri 2 デスクトップシェル。型付き Control API v1 クライアント、再接続耐性を備えた SSE イベントフォワーダー、サービス／サイドカーのライフサイクルブリッジ、構造化ログ管理、および SHA-256 検証付き GitHub Release アップデーターを担います。

## 主要な不変条件

- **厳格な責務分離**: ネットワーク通信、DNS 計測、TLS/SNI プロキシ、Hosts ファイル解析といったロジックは `NetworkHelper-Desktop` 内に一切持たず、すべてのコアエンジン処理を Control API v1 経由で `NetworkHelper-Core` に委譲します。
- **WebView への機密情報非公開**: コアの Bearer トークンは Rust バックエンド内部のみに保持し、特権サービス／サイドカーの導入やエンドポイント上書きコマンドは WebView の IPC サーフェスに公開しません。
- **ミニマルな 5 ページ構成**: UI は**ホーム**（`Home`）、**ルール**（`Rules`）、**プロキシ**（`Proxy`）、**アクティビティ**（`Activity`）、**設定**（`Settings`）の 5 画面に厳格に限定し、プラットフォームインストーラーと `ServiceBridge` が同梱の `networkhelper-service` とサイドカーのライフサイクルを透過的に管理します。
- **サービス優先および昇格サイドカーの隔離**: `ServiceBridge::ensure_engine_ready` は、ファイル経由で検出されるユーザーモードエンドポイントよりも先に、OS 認証済みの SYSTEM/root サービスを優先して接続します。Windows 上でデスクトップアプリが管理者権限で起動された場合、WebView2 のブラウザプロファイルをユーザー単位で `C:\ProgramData\NetworkHelper-WebView\<user_sid>` へ隔離し、デスクトップログおよびアップデートステージングを管理者専用の `C:\ProgramData\NetworkHelper\desktop-logs` と `C:\ProgramData\NetworkHelper\updates` へ分離したうえで、フォールバックサイドカーの起動を `--mode service --data-dir <ProgramData\NetworkHelper\core>` に厳格に制限します（`%APPDATA%` に対する `--mode user` は決して使用しません）。
- **クリーンなトレイおよびデーモン管理**: デスクトップ GUI を閉じてもシステムトレイに格納されるだけで、サービス管理下の `NetworkHelper-Core` インスタンスは終了しません。一方、ユーザーサイドカーモードで起動した子プロセスはアプリケーション終了時にクリーンに停止します。
