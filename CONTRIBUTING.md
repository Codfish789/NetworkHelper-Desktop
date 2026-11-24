# Contributing to NetworkHelper-Desktop

## Architecture Rules
- `NetworkHelper-Desktop` communicates with `NetworkHelper-Core` strictly via Control API v1 (`api/openapi-v1.yaml`).
- `crates/networkhelper-service` runs with SYSTEM/root privileges and MUST only execute root-pinned binaries verified by SHA-256 manifest over OS-authenticated local IPC (Windows Named Pipe / Unix Domain Socket).
- Never accept arbitrary executable paths, data directories, or listen addresses from unprivileged IPC callers.
- All user-visible UI strings must maintain exact key parity across `en-US`, `zh-CN`, `zh-TW`, and `ja-JP`.

## Verification Checklist
1. `npm test && npm run build`
2. `cargo test --workspace`
3. `cargo clippy --workspace --all-targets -- -D warnings`
4. Keep commits atomic and use Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `chore:`).
