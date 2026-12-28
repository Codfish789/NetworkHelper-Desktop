# Tauri single-instance plugin for NetworkHelper

This copy of [tauri-plugin-single-instance 2.5.5](https://crates.io/crates/tauri-plugin-single-instance/2.5.5) comes from [Tauri commit 1281906](https://github.com/tauri-apps/plugins-workspace/tree/128190689dbe59b59d344e01bf07b00862aa3791/plugins/single-instance). The original crate's SHA-256 is `726b6da0dd5bd1344f84f4108a622c07d01923baacb5c803a605189672c5352f`. Its MIT and Apache-2.0 license texts are included here.

The upstream release depends on zbus 5.x. NetworkHelper uses zbus 6.9 or later in the 6.x series to address [RUSTSEC-2026-0724](https://github.com/RustSec/advisory-db/blob/main/crates/zbus/RUSTSEC-2026-0724.md). The Linux adapter uses the async API through `zbus::block_on` and validates identifiers before connecting. The Windows and macOS implementations are unchanged.

The crate is a non-publishable path dependency. Desktop registers the Linux process tests from this directory so they use the application's Cargo.lock and Tauri version. Test the plugin on a private session bus with the following command from the repository root.

```sh
dbus-run-session -- cargo test --locked -p networkhelper-desktop --test dbus_errors --test instance_lock -- --ignored --test-threads=1
```

When a stable upstream plugin supports a patched zbus 6 release, restore the registry dependency in `src-tauri/Cargo.toml`, remove the workspace exclusion and this copy, and update the lockfile. Retain Linux session-bus coverage when switching back.
