#[cfg(target_os = "windows")]
use crate::logging::reject_unsafe_path_prefix;
use crate::logging::{desktop_app_local_data_dir, format_unix_millis, format_utc_timestamp};
use futures_util::StreamExt;
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};
use tokio::sync::watch;
use tracing::{info, warn};
use url::{Host, Url};

pub const OFFICIAL_GITHUB_REPO: &str = "Codfish789/NetworkHelper-Desktop";
const LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/Codfish789/NetworkHelper-Desktop/releases/latest";
const OFFICIAL_RELEASES_PAGE_URL: &str =
    "https://github.com/Codfish789/NetworkHelper-Desktop/releases";
const OFFICIAL_REPO_PAGE_PREFIX: &str = "https://github.com/Codfish789/NetworkHelper-Desktop/";

pub const OFFICIAL_CORE_GITHUB_REPO: &str = "Codfish789/NetworkHelper-Core";
const CORE_LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/Codfish789/NetworkHelper-Core/releases/latest";
const CORE_RELEASES_PAGE_URL: &str = "https://github.com/Codfish789/NetworkHelper-Core/releases";
const CORE_REPO_PAGE_PREFIX: &str = "https://github.com/Codfish789/NetworkHelper-Core/";

/// Optional compile-time pinned 32-byte Ed25519 release-signing public key (64-char hex or base64).
/// When configured (non-empty), `SHA256SUMS*.txt` manifests MUST carry a valid `.sig` file signed
/// by the corresponding private key (fail-closed). When unset, unsigned dev/release builds are
/// accepted with `signatureVerified: false`.
pub const PINNED_UPDATE_PUBKEY: Option<&str> = option_env!("NH_UPDATE_PUBKEY");

const ALLOWED_GITHUB_HOSTS: &[&str] = &[
    "api.github.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

const MAX_REDIRECT_HOPS: usize = 5;
const MAX_API_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_CHECKSUM_FILE_BYTES: usize = 256 * 1024;
const MAX_SIGNATURE_FILE_BYTES: usize = 4 * 1024;
const MAX_INSTALLER_BYTES: u64 = 200 * 1024 * 1024;
const MAX_RELEASE_NOTES_BYTES: usize = 16 * 1024;
const API_REQUEST_TIMEOUT_SECS: u64 = 20;
const DOWNLOAD_CHUNK_TIMEOUT_SECS: u64 = 45;

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);
static ACTIVE_UPDATE_CANCEL: OnceLock<Mutex<Option<watch::Sender<bool>>>> = OnceLock::new();

fn active_cancel_slot() -> &'static Mutex<Option<watch::Sender<bool>>> {
    ACTIVE_UPDATE_CANCEL.get_or_init(|| Mutex::new(None))
}

/// Signals any in-flight update download to cancel immediately.
/// Returns `true` if an active update download was signaled, or `false` if none is running.
pub fn cancel_update_download() -> bool {
    if let Ok(guard) = active_cancel_slot().lock() {
        if let Some(ref tx) = *guard {
            let _ = tx.send(true);
            return true;
        }
    }
    false
}

pub(crate) struct UpdateBusyGuard {
    /// Optional read-locked handle (`FILE_SHARE_READ`-only on Windows) kept open through the
    /// delayed shutdown window so the verified installer `.exe` cannot be overwritten or deleted
    /// while `ShellExecuteW` / Windows UAC / NSIS is initializing.
    _verified_handle: Option<std::fs::File>,
}

impl UpdateBusyGuard {
    #[cfg(test)]
    fn acquire() -> Result<Self, String> {
        Self::acquire_with_cancel().map(|(guard, _rx)| guard)
    }

    fn acquire_with_cancel() -> Result<(Self, watch::Receiver<bool>), String> {
        UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| "An update download or installation is already in progress".to_string())?;
        let (tx, rx) = watch::channel(false);
        if let Ok(mut slot) = active_cancel_slot().lock() {
            *slot = Some(tx);
        }
        Ok((
            Self {
                _verified_handle: None,
            },
            rx,
        ))
    }

    fn retain_verified_handle(&mut self, handle: std::fs::File) {
        self._verified_handle = Some(handle);
    }
}

impl Drop for UpdateBusyGuard {
    fn drop(&mut self) {
        self._verified_handle = None;
        if let Ok(mut slot) = active_cancel_slot().lock() {
            *slot = None;
        }
        UPDATE_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub release_name: Option<String>,
    pub release_notes: Option<String>,
    pub published_at: Option<String>,
    pub release_url: Option<String>,
    pub asset_name: Option<String>,
    pub asset_size: Option<u64>,
    pub sha256: Option<String>,
    pub checksum_provided: bool,
    pub checksum_verified: bool,
    pub signature_verified: bool,
    pub can_download: bool,
    pub can_auto_install: bool,
    pub checked_at: String,
    pub no_release_yet: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub stage: String, // "downloading" | "verifying" | "installing" | "canceled"
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreUpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub update_available: bool,
    pub can_hot_update: bool,
    pub release_name: Option<String>,
    pub published_at: Option<String>,
    pub release_url: Option<String>,
    pub checked_at: String,
    pub no_release_yet: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub version: String,
    pub asset_name: String,
    pub sha256: String,
    pub installer_path: String,
    pub launched: bool,
    pub should_exit: bool,
    pub checksum_verified: bool,
    pub signature_verified: bool,
    pub reused_cached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub guidance: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GitHubReleaseAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GitHubReleaseAsset {
    name: String,
    #[serde(default)]
    label: Option<String>,
    #[serde(default)]
    size: u64,
    browser_download_url: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
enum LinuxPkgPref {
    AppImage,
    Deb,
    Rpm,
}

pub fn current_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Parses a strict stable SemVer `major.minor.patch` string (optional leading `v`/`V`).
/// Rejects prerelease tags (`-alpha`, `-rc.1`), build metadata, and non-numeric segments.
pub fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    let mut parts = stripped.split('.');
    let major_s = parts.next()?;
    let minor_s = parts.next()?;
    let patch_s = parts.next()?;
    if parts.next().is_some() {
        return None;
    }
    if major_s.is_empty()
        || minor_s.is_empty()
        || patch_s.is_empty()
        || !major_s.bytes().all(|b| b.is_ascii_digit())
        || !minor_s.bytes().all(|b| b.is_ascii_digit())
        || !patch_s.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    Some((
        major_s.parse().ok()?,
        minor_s.parse().ok()?,
        patch_s.parse().ok()?,
    ))
}

pub fn normalize_semver_str(raw: &str) -> Option<String> {
    let (maj, min, pat) = parse_semver(raw)?;
    Some(format!("{}.{}.{}", maj, min, pat))
}

pub fn is_newer_version(current: &str, latest: &str) -> bool {
    match (parse_semver(current), parse_semver(latest)) {
        (Some(cur), Some(lat)) => lat > cur,
        _ => false,
    }
}

pub fn is_allowed_github_host(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_GITHUB_HOSTS.iter().any(|allowed| *allowed == lower)
}

/// Strictly validates that a URL is HTTPS-only, contains no embedded credentials,
/// targets port 443 (or implicit default), and resolves to an explicit allowlisted
/// GitHub domain (rejecting HTTP, IP literals, and arbitrary hosts).
pub fn validate_github_https_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|e| format!("invalid update URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "refusing non-HTTPS update URL scheme '{}'",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("refusing update URL with embedded credentials".into());
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(format!("refusing non-443 port {} on update URL", port));
        }
    }
    match parsed.host() {
        Some(Host::Domain(domain)) if is_allowed_github_host(domain) => Ok(parsed),
        Some(Host::Domain(domain)) => {
            Err(format!("refusing non-allowlisted update host '{}'", domain))
        }
        Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) => {
            Err("refusing IP-literal host in update URL".into())
        }
        None => Err("update URL missing host".into()),
    }
}

fn validate_release_page_url_with_prefix(raw: Option<&str>, prefix: &str) -> Option<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let parsed = validate_github_https_url(trimmed).ok()?;
    let serialized = parsed.as_str();
    if serialized.starts_with(prefix) {
        Some(serialized.to_string())
    } else {
        None
    }
}

fn validate_release_page_url(raw: Option<&str>) -> Option<String> {
    validate_release_page_url_with_prefix(raw, OFFICIAL_REPO_PAGE_PREFIX)
}

fn build_github_client() -> Result<reqwest::Client, String> {
    // Use standard system/environment proxy (do NOT disable proxies via `.no_proxy()`) so
    // users behind corporate proxies or VPNs can reach GitHub cleanly, while strictly
    // enforcing our HTTPS-only allowlisted-host redirect policy (max 5 hops, zero auth leakage).
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECT_HOPS {
            return attempt.error("update request exceeded maximum redirect hops");
        }
        if let Err(reason) = validate_github_https_url(attempt.url().as_str()) {
            return attempt.error(reason);
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .redirect(redirect_policy)
        .user_agent(format!("NetworkHelper-Desktop/{}", current_app_version()))
        .build()
        .map_err(|e| format!("failed to initialize updater HTTP client: {}", e))
}

pub fn target_triple_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("windows", "x86_64") => Some("x86_64-pc-windows-msvc"),
        ("windows", "aarch64") => Some("aarch64-pc-windows-msvc"),
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("linux", "x86_64") => Some("x86_64-unknown-linux-gnu"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-gnu"),
        _ => None,
    }
}

fn current_linux_pkg_pref() -> LinuxPkgPref {
    #[cfg(target_os = "linux")]
    {
        if crate::service_bridge::ServiceBridge::is_running_in_appimage() {
            return LinuxPkgPref::AppImage;
        }
        if Path::new("/usr/bin/dpkg").exists() || Path::new("/bin/dpkg").exists() {
            return LinuxPkgPref::Deb;
        }
        if Path::new("/usr/bin/rpm").exists() || Path::new("/bin/rpm").exists() {
            return LinuxPkgPref::Rpm;
        }
        LinuxPkgPref::AppImage
    }
    #[cfg(not(target_os = "linux"))]
    {
        LinuxPkgPref::Deb
    }
}

fn asset_matches_arch(lower_name: &str, arch: &str) -> bool {
    let mentions_arm64 = lower_name.contains("aarch64") || lower_name.contains("arm64");
    let mentions_x64 = lower_name.contains("x86_64")
        || lower_name.contains("amd64")
        || lower_name.contains("x64")
        || lower_name.contains("x86-64");
    let mentions_x86 = lower_name.contains("i686") || lower_name.contains("x86_32");
    let mentions_universal = lower_name.contains("universal");

    match arch {
        "x86_64" => {
            if mentions_arm64 && !mentions_universal {
                return false;
            }
            if mentions_x86 && !mentions_x64 {
                return false;
            }
            true
        }
        "aarch64" => {
            if mentions_x64 && !mentions_universal {
                return false;
            }
            if mentions_x86 {
                return false;
            }
            true
        }
        _ => false,
    }
}

fn select_installer_asset<'a>(
    assets: &'a [GitHubReleaseAsset],
    os: &str,
    arch: &str,
    linux_pref: LinuxPkgPref,
) -> Option<&'a GitHubReleaseAsset> {
    let is_desktop_installer = |a: &GitHubReleaseAsset| -> bool {
        let lower = a.name.to_ascii_lowercase();
        if lower.starts_with("sha256sums") || lower.ends_with(".txt") || lower.ends_with(".sig") {
            return false;
        }
        if lower.contains("networkhelper-core")
            || lower.contains("networkhelper-service")
            || lower.starts_with("linuxdeploy")
        {
            return false;
        }
        if sanitize_download_filename(&a.name).is_err() {
            return false;
        }
        validate_github_https_url(&a.browser_download_url).is_ok()
    };

    match os {
        "windows" => {
            let candidates: Vec<&GitHubReleaseAsset> = assets
                .iter()
                .filter(|a| {
                    let l = a.name.to_ascii_lowercase();
                    is_desktop_installer(a) && l.ends_with(".exe") && asset_matches_arch(&l, arch)
                })
                .collect();
            candidates
                .iter()
                .copied()
                .find(|a| a.name.to_ascii_lowercase().contains("setup"))
                .or_else(|| candidates.first().copied())
        }
        "macos" => {
            let pick_arch_preferred = |ext: &str| -> Option<&'a GitHubReleaseAsset> {
                let candidates: Vec<&GitHubReleaseAsset> = assets
                    .iter()
                    .filter(|a| {
                        let l = a.name.to_ascii_lowercase();
                        is_desktop_installer(a) && l.ends_with(ext) && asset_matches_arch(&l, arch)
                    })
                    .collect();
                candidates
                    .iter()
                    .copied()
                    .find(|a| {
                        let l = a.name.to_ascii_lowercase();
                        match arch {
                            "aarch64" => l.contains("aarch64") || l.contains("arm64"),
                            "x86_64" => l.contains("x64") || l.contains("x86_64"),
                            _ => false,
                        }
                    })
                    .or_else(|| candidates.first().copied())
            };
            pick_arch_preferred(".pkg").or_else(|| pick_arch_preferred(".dmg"))
        }
        "linux" => {
            let order: &[&str] = match linux_pref {
                LinuxPkgPref::AppImage => &[".appimage", ".deb", ".rpm"],
                LinuxPkgPref::Deb => &[".deb", ".appimage", ".rpm"],
                LinuxPkgPref::Rpm => &[".rpm", ".appimage", ".deb"],
            };
            for ext in order {
                if let Some(found) = assets.iter().find(|a| {
                    let l = a.name.to_ascii_lowercase();
                    is_desktop_installer(a) && l.ends_with(ext) && asset_matches_arch(&l, arch)
                }) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

fn select_checksum_asset<'a>(
    assets: &'a [GitHubReleaseAsset],
    triple: Option<&str>,
) -> Option<&'a GitHubReleaseAsset> {
    if let Some(t) = triple {
        let target_name = format!("sha256sums-{}.txt", t.to_ascii_lowercase());
        if let Some(a) = assets.iter().find(|a| {
            a.name.to_ascii_lowercase() == target_name
                && validate_github_https_url(&a.browser_download_url).is_ok()
        }) {
            return Some(a);
        }
    }
    assets.iter().find(|a| {
        a.name.eq_ignore_ascii_case("SHA256SUMS.txt")
            && validate_github_https_url(&a.browser_download_url).is_ok()
    })
}

fn configured_update_pubkey() -> Option<&'static str> {
    PINNED_UPDATE_PUBKEY
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn platform_supports_auto_install(os: &str) -> bool {
    os == "windows"
}

fn select_signature_asset<'a>(
    assets: &'a [GitHubReleaseAsset],
    sums_asset_name: &str,
) -> Option<&'a GitHubReleaseAsset> {
    let target = format!("{}.sig", sums_asset_name);
    assets.iter().find(|a| {
        a.name.eq_ignore_ascii_case(&target)
            && validate_github_https_url(&a.browser_download_url).is_ok()
    })
}

fn decode_standard_base64(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let bytes = input.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 == 1 {
        return Err("invalid base64 length".into());
    }
    let pad = if bytes.ends_with(b"==") {
        2
    } else if bytes.ends_with(b"=") {
        1
    } else {
        0
    };
    let core = &bytes[..bytes.len() - pad];
    if core.contains(&b'=') {
        return Err("unexpected base64 padding character".into());
    }
    let mut out = Vec::with_capacity((core.len() * 3) / 4);
    let mut acc: u32 = 0;
    let mut bits: u8 = 0;
    for &b in core {
        let v = val(b).ok_or_else(|| "invalid base64 character".to_string())?;
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(((acc >> bits) & 0xff) as u8);
        }
    }
    if bits > 0 && (acc & ((1u32 << bits) - 1)) != 0 {
        return Err("non-zero trailing base64 bits".into());
    }
    Ok(out)
}

/// Decodes a fixed-size byte array encoded as either hex (`2 * N` chars) or standard base64.
pub fn decode_fixed_hex_or_base64<const N: usize>(raw: &str) -> Result<[u8; N], String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!(
            "expected {}-byte hex or base64 value, got empty",
            N
        ));
    }
    let bytes = if trimmed.len() == N * 2 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        hex::decode(trimmed).map_err(|e| format!("invalid hex encoding: {}", e))?
    } else {
        decode_standard_base64(trimmed)?
    };
    bytes
        .try_into()
        .map_err(|v: Vec<u8>| format!("expected {} bytes, got {}", N, v.len()))
}

/// Verifies a raw Ed25519 signature over `manifest_bytes` (e.g. `SHA256SUMS-*.txt`).
pub fn verify_manifest_signature(
    manifest_bytes: &[u8],
    sig_text: &str,
    pubkey_text: &str,
) -> Result<(), String> {
    let pk = decode_fixed_hex_or_base64::<32>(pubkey_text)
        .map_err(|e| format!("invalid pinned Ed25519 update public key: {}", e))?;
    let sig = decode_fixed_hex_or_base64::<64>(sig_text)
        .map_err(|e| format!("invalid Ed25519 manifest signature: {}", e))?;
    UnparsedPublicKey::new(&ED25519, &pk)
        .verify(manifest_bytes, &sig)
        .map_err(|_| "Ed25519 signature verification failed for SHA256SUMS manifest".to_string())
}

fn format_github_http_error(
    status: u16,
    headers: &reqwest::header::HeaderMap,
    context: &str,
    now_epoch_secs: u64,
) -> String {
    let remaining = headers
        .get("x-ratelimit-remaining")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let reset = headers
        .get("x-ratelimit-reset")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());
    let retry_after = headers
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok());

    if status == 429 || (status == 403 && remaining == Some(0)) {
        if let Some(reset_ts) = reset {
            let utc = format_unix_millis(reset_ts, 0);
            if reset_ts > now_epoch_secs {
                let wait_secs = reset_ts - now_epoch_secs;
                let wait_mins = wait_secs.div_ceil(60);
                return format!(
                    "GitHub API rate limit exceeded while {} (HTTP {}). Please retry after {} (in ~{} min).",
                    context, status, utc, wait_mins
                );
            }
            return format!(
                "GitHub API rate limit exceeded while {} (HTTP {}). Rate limit resets at {}; please retry shortly.",
                context, status, utc
            );
        }
        if let Some(secs) = retry_after {
            return format!(
                "GitHub API rate limit exceeded while {} (HTTP {}). Please retry in ~{}s.",
                context, status, secs
            );
        }
        return format!(
            "GitHub API rate limit exceeded while {} (HTTP {}). Please wait a few minutes and retry.",
            context, status
        );
    }
    format!("GitHub Releases returned HTTP {} while {}", status, context)
}

pub fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Constant-time equality comparison for digests / fixed-length byte slices.
pub fn ct_eq_bytes(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn normalize_github_asset_name(name: &str) -> String {
    name.trim().replace(' ', ".")
}

/// Parses a `SHA256SUMS*.txt` file and returns the exact 64-hex lowercase SHA-256 digest
/// for `asset_name` (matching exact filename first, then unambiguous GitHub space-to-dot
/// normalization because GitHub Releases replaces spaces with `.` in uploaded asset names).
pub fn parse_sha256sums_for_asset(
    sums_text: &str,
    asset_name: &str,
    asset_label: Option<&str>,
) -> Option<String> {
    let mut parsed_entries: Vec<(String, String)> = Vec::new();
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let mut split_idx = None;
        for (idx, b) in trimmed.bytes().enumerate() {
            if b.is_ascii_whitespace() {
                split_idx = Some(idx);
                break;
            }
        }
        let Some(ws) = split_idx else {
            continue;
        };
        let hash = &trimmed[..ws];
        if !is_valid_sha256_hex(hash) {
            continue;
        }
        let rest = trimmed[ws..].trim_start();
        let rest = rest.strip_prefix('*').unwrap_or(rest);
        let rest = rest.strip_prefix("./").unwrap_or(rest).trim();
        if rest.is_empty() {
            continue;
        }
        parsed_entries.push((hash.to_ascii_lowercase(), rest.to_string()));
    }

    // 1. Exact match on asset.name or asset.label.
    let mut exact_matches: Vec<&str> = parsed_entries
        .iter()
        .filter(|(_, fname)| {
            fname == asset_name || asset_label.map(|lbl| fname == lbl).unwrap_or(false)
        })
        .map(|(h, _)| h.as_str())
        .collect();
    exact_matches.sort_unstable();
    exact_matches.dedup();
    if exact_matches.len() == 1 {
        return Some(exact_matches[0].to_string());
    }
    if exact_matches.len() > 1 {
        return None;
    }

    // 2. Unambiguous GitHub space-to-dot normalization fallback.
    let norm_target = normalize_github_asset_name(asset_name);
    let mut norm_matches: Vec<&str> = parsed_entries
        .iter()
        .filter(|(_, fname)| normalize_github_asset_name(fname) == norm_target)
        .map(|(h, _)| h.as_str())
        .collect();
    norm_matches.sort_unstable();
    norm_matches.dedup();
    if norm_matches.len() == 1 {
        return Some(norm_matches[0].to_string());
    }
    None
}

/// Sanitizes an installer filename from GitHub release metadata to a strictly safe
/// single path segment with an allowlisted installer extension.
pub fn sanitize_download_filename(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 180 {
        return Err("installer filename must be 1..180 characters".into());
    }
    if trimmed == "."
        || trimmed == ".."
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.contains("..")
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(format!("refusing unsafe installer filename '{}'", trimmed));
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ' '))
    {
        return Err(format!(
            "installer filename contains disallowed characters: '{}'",
            trimmed
        ));
    }
    let lower = trimmed.to_ascii_lowercase();
    let allowed_ext = lower.ends_with(".exe")
        || lower.ends_with(".pkg")
        || lower.ends_with(".dmg")
        || lower.ends_with(".appimage")
        || lower.ends_with(".deb")
        || lower.ends_with(".rpm");
    if !allowed_ext {
        return Err(format!(
            "refusing unsupported installer extension '{}'",
            trimmed
        ));
    }
    Ok(trimmed.to_string())
}

fn bound_release_notes(raw: Option<&str>) -> Option<String> {
    let text = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let cleaned: String = text
        .chars()
        .filter(|&c| c == '\n' || c == '\r' || c == '\t' || !c.is_control())
        .collect();
    if cleaned.len() <= MAX_RELEASE_NOTES_BYTES {
        return Some(cleaned);
    }
    let mut end = MAX_RELEASE_NOTES_BYTES;
    while end > 0 && !cleaned.is_char_boundary(end) {
        end -= 1;
    }
    Some(format!("{}...", &cleaned[..end]))
}

async fn read_bounded_bytes(resp: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut stream = resp.bytes_stream();
    let mut buf = Vec::new();
    while let Some(chunk_res) =
        tokio::time::timeout(Duration::from_secs(API_REQUEST_TIMEOUT_SECS), stream.next())
            .await
            .map_err(|_| "timed out reading update response body".to_string())?
    {
        let chunk = chunk_res.map_err(|e| format!("failed reading update response: {}", e))?;
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("update response exceeded {} byte limit", max_bytes));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

async fn read_bounded_utf8(resp: reqwest::Response, max_bytes: usize) -> Result<String, String> {
    let buf = read_bounded_bytes(resp, max_bytes).await?;
    String::from_utf8(buf).map_err(|e| format!("update response is not valid UTF-8: {}", e))
}

fn current_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

async fn fetch_latest_release_from(
    client: &reqwest::Client,
    api_url: &str,
) -> Result<Option<GitHubRelease>, String> {
    let url = validate_github_https_url(api_url)?;
    let resp = tokio::time::timeout(
        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
        client
            .get(url)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send(),
    )
    .await
    .map_err(|_| "timed out checking GitHub Releases for updates".to_string())?
    .map_err(|e| format!("failed to contact GitHub Releases: {}", e))?;

    let status = resp.status().as_u16();
    if status == 404 {
        return Ok(None);
    }
    if !(200..300).contains(&status) {
        return Err(format_github_http_error(
            status,
            resp.headers(),
            "checking for updates",
            current_epoch_secs(),
        ));
    }
    let body = read_bounded_utf8(resp, MAX_API_RESPONSE_BYTES).await?;
    let rel: GitHubRelease =
        serde_json::from_str(&body).map_err(|e| format!("parse GitHub release JSON: {}", e))?;
    if rel.draft || rel.prerelease {
        return Ok(None);
    }
    Ok(Some(rel))
}

async fn fetch_latest_release(client: &reqwest::Client) -> Result<Option<GitHubRelease>, String> {
    fetch_latest_release_from(client, LATEST_RELEASE_API_URL).await
}

/// Checks the official `Codfish789/NetworkHelper-Core` GitHub Releases endpoint (read-only)
/// against the running Core instance's version.
pub async fn check_core_update(
    running_version: &str,
    service_mode: bool,
) -> Result<CoreUpdateCheckResult, String> {
    let current = normalize_semver_str(running_version).unwrap_or_else(|| {
        running_version
            .trim()
            .trim_start_matches(['v', 'V'])
            .to_string()
    });
    let checked_at = format_utc_timestamp(SystemTime::now());
    let client = build_github_client()?;

    let Some(release) = fetch_latest_release_from(&client, CORE_LATEST_RELEASE_API_URL).await?
    else {
        return Ok(CoreUpdateCheckResult {
            current_version: current.clone(),
            latest_version: current,
            update_available: false,
            can_hot_update: false,
            release_name: None,
            published_at: None,
            release_url: Some(CORE_RELEASES_PAGE_URL.to_string()),
            checked_at,
            no_release_yet: true,
        });
    };

    let Some(latest) = normalize_semver_str(&release.tag_name) else {
        return Ok(CoreUpdateCheckResult {
            current_version: current.clone(),
            latest_version: current,
            update_available: false,
            can_hot_update: false,
            release_name: None,
            published_at: None,
            release_url: validate_release_page_url_with_prefix(
                release.html_url.as_deref(),
                CORE_REPO_PAGE_PREFIX,
            )
            .or_else(|| Some(CORE_RELEASES_PAGE_URL.to_string())),
            checked_at,
            no_release_yet: true,
        });
    };

    let update_available = is_newer_version(&current, &latest);
    info!(
        repo = OFFICIAL_CORE_GITHUB_REPO,
        current = %current,
        latest = %latest,
        update_available,
        service_mode,
        "Checked official NetworkHelper-Core release status"
    );
    Ok(CoreUpdateCheckResult {
        current_version: current,
        latest_version: latest,
        update_available,
        can_hot_update: service_mode && update_available,
        release_name: release
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        published_at: release
            .published_at
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        release_url: validate_release_page_url_with_prefix(
            release.html_url.as_deref(),
            CORE_REPO_PAGE_PREFIX,
        )
        .or_else(|| Some(CORE_RELEASES_PAGE_URL.to_string())),
        checked_at,
        no_release_yet: false,
    })
}

#[cfg(test)]
pub(crate) fn platform_install_guidance(os: &str, asset_name: &str) -> Option<String> {
    platform_install_guidance_ext(os, asset_name, false)
}

pub(crate) fn platform_install_guidance_ext(
    os: &str,
    asset_name: &str,
    replaced_in_place: bool,
) -> Option<String> {
    match os {
        "macos" => {
            if asset_name.to_ascii_lowercase().ends_with(".pkg") {
                Some(format!(
                    "Verified installer '{}' opened in macOS Installer. Follow the prompts to complete the update.",
                    asset_name
                ))
            } else {
                Some(format!(
                    "Verified disk image '{}' opened. Drag NetworkHelper Desktop.app into Applications to complete the update.",
                    asset_name
                ))
            }
        }
        "linux" => {
            let lower = asset_name.to_ascii_lowercase();
            if lower.ends_with(".deb") {
                Some(format!(
                    "Verified package '{}' saved. Install with: sudo apt install ./{}",
                    asset_name, asset_name
                ))
            } else if lower.ends_with(".rpm") {
                Some(format!(
                    "Verified package '{}' saved. Install with: sudo dnf install ./{}",
                    asset_name, asset_name
                ))
            } else if replaced_in_place {
                Some(format!(
                    "Verified AppImage '{}' replaced your existing AppImage safely. Restart NetworkHelper Desktop to run the new version.",
                    asset_name
                ))
            } else {
                Some(format!(
                    "Verified AppImage '{}' saved. Mark executable (chmod +x) and replace your existing AppImage.",
                    asset_name
                ))
            }
        }
        _ => None,
    }
}

struct VerifiedChecksumManifest {
    sha256: Option<String>,
    signature_verified: bool,
}

async fn fetch_asset_checksum_manifest(
    client: &reqwest::Client,
    release: &GitHubRelease,
    asset: &GitHubReleaseAsset,
    triple: Option<&str>,
    pinned_pubkey: Option<&str>,
) -> Result<VerifiedChecksumManifest, String> {
    let Some(sums_asset) = select_checksum_asset(&release.assets, triple) else {
        return Ok(VerifiedChecksumManifest {
            sha256: None,
            signature_verified: false,
        });
    };
    let sums_url = validate_github_https_url(&sums_asset.browser_download_url)?;
    let resp = tokio::time::timeout(
        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
        client.get(sums_url).send(),
    )
    .await
    .map_err(|_| format!("timed out downloading '{}'", sums_asset.name))?
    .map_err(|e| format!("failed downloading '{}': {}", sums_asset.name, e))?;

    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format_github_http_error(
            status,
            resp.headers(),
            &format!("downloading '{}'", sums_asset.name),
            current_epoch_secs(),
        ));
    }
    let raw_bytes = read_bounded_bytes(resp, MAX_CHECKSUM_FILE_BYTES).await?;

    let signature_verified = if let Some(pk) = pinned_pubkey {
        let sig_asset =
            select_signature_asset(&release.assets, &sums_asset.name).ok_or_else(|| {
                format!(
                    "Release is missing required Ed25519 signature '{}.sig'",
                    sums_asset.name
                )
            })?;
        let sig_url = validate_github_https_url(&sig_asset.browser_download_url)?;
        let sig_resp = tokio::time::timeout(
            Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
            client.get(sig_url).send(),
        )
        .await
        .map_err(|_| format!("timed out downloading '{}'", sig_asset.name))?
        .map_err(|e| format!("failed downloading '{}': {}", sig_asset.name, e))?;
        let sig_status = sig_resp.status().as_u16();
        if !(200..300).contains(&sig_status) {
            return Err(format_github_http_error(
                sig_status,
                sig_resp.headers(),
                &format!("downloading '{}'", sig_asset.name),
                current_epoch_secs(),
            ));
        }
        let sig_text = read_bounded_utf8(sig_resp, MAX_SIGNATURE_FILE_BYTES).await?;
        verify_manifest_signature(&raw_bytes, &sig_text, pk)?;
        true
    } else {
        false
    };

    let text = String::from_utf8(raw_bytes)
        .map_err(|e| format!("'{}' is not valid UTF-8: {}", sums_asset.name, e))?;
    let sha256 = parse_sha256sums_for_asset(&text, &asset.name, asset.label.as_deref());
    Ok(VerifiedChecksumManifest {
        sha256,
        signature_verified,
    })
}

/// Checks the hardcoded official GitHub repository (`Codfish789/NetworkHelper-Desktop`)
/// for a newer stable release and resolves the matching OS/arch installer + SHA-256 checksum.
pub async fn check_desktop_update() -> Result<UpdateCheckResult, String> {
    let current = current_app_version();
    let checked_at = format_utc_timestamp(SystemTime::now());
    let client = build_github_client()?;

    let Some(release) = fetch_latest_release(&client).await? else {
        return Ok(UpdateCheckResult {
            current_version: current.clone(),
            latest_version: current,
            update_available: false,
            release_name: None,
            release_notes: None,
            published_at: None,
            release_url: Some(OFFICIAL_RELEASES_PAGE_URL.to_string()),
            asset_name: None,
            asset_size: None,
            sha256: None,
            checksum_provided: false,
            checksum_verified: false,
            signature_verified: false,
            can_download: false,
            can_auto_install: false,
            checked_at,
            no_release_yet: true,
        });
    };

    let Some(latest) = normalize_semver_str(&release.tag_name) else {
        return Ok(UpdateCheckResult {
            current_version: current.clone(),
            latest_version: current,
            update_available: false,
            release_name: None,
            release_notes: None,
            published_at: None,
            release_url: validate_release_page_url(release.html_url.as_deref())
                .or_else(|| Some(OFFICIAL_RELEASES_PAGE_URL.to_string())),
            asset_name: None,
            asset_size: None,
            sha256: None,
            checksum_provided: false,
            checksum_verified: false,
            signature_verified: false,
            can_download: false,
            can_auto_install: false,
            checked_at,
            no_release_yet: true,
        });
    };

    let update_available = is_newer_version(&current, &latest);
    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let triple = target_triple_for(os, arch);
    let selected = select_installer_asset(&release.assets, os, arch, current_linux_pkg_pref());
    let pinned_pubkey = configured_update_pubkey();
    let (sha256, signature_verified) = match selected {
        Some(asset) if update_available => {
            let manifest =
                fetch_asset_checksum_manifest(&client, &release, asset, triple, pinned_pubkey)
                    .await?;
            (manifest.sha256, manifest.signature_verified)
        }
        _ => (None, false),
    };
    let checksum_provided = sha256.as_deref().map(is_valid_sha256_hex).unwrap_or(false);
    let sig_ok = pinned_pubkey.is_none() || signature_verified;
    let can_download = update_available
        && selected
            .map(|a| a.size <= MAX_INSTALLER_BYTES)
            .unwrap_or(false)
        && checksum_provided
        && sig_ok;
    let can_auto_install = can_download && platform_supports_auto_install(os);

    Ok(UpdateCheckResult {
        current_version: current,
        latest_version: latest,
        update_available,
        release_name: release
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        release_notes: bound_release_notes(release.body.as_deref()),
        published_at: release
            .published_at
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        release_url: validate_release_page_url(release.html_url.as_deref())
            .or_else(|| Some(OFFICIAL_RELEASES_PAGE_URL.to_string())),
        asset_name: selected.map(|a| a.name.clone()),
        asset_size: selected.map(|a| a.size),
        sha256,
        checksum_provided,
        // Installer bytes have not been downloaded or hashed yet during the check phase.
        checksum_verified: false,
        signature_verified,
        can_download,
        can_auto_install,
        checked_at,
        no_release_yet: false,
    })
}

fn updates_dir_for(elevated_windows: bool) -> PathBuf {
    #[cfg(target_os = "windows")]
    if elevated_windows {
        return networkhelper_service_protocol::default_elevated_updates_dir();
    }
    let _ = elevated_windows;
    desktop_app_local_data_dir().join("updates")
}

fn updates_dir() -> PathBuf {
    #[cfg(target_os = "windows")]
    let elevated = crate::service_bridge::is_process_elevated();
    #[cfg(not(target_os = "windows"))]
    let elevated = false;
    updates_dir_for(elevated)
}

#[cfg(target_os = "windows")]
mod update_fs {
    use super::{ct_eq_bytes, MAX_INSTALLER_BYTES};
    pub use networkhelper_service_protocol::fs_util::{
        verify_existing_safe_regular_file, verify_no_reparse_ancestors,
    };
    use sha2::{Digest, Sha256};
    use std::ffi::OsStr;
    use std::fs::{File, OpenOptions};
    use std::io::Read;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::path::Path;
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_READ, FILE_SHARE_READ, OPEN_EXISTING,
    };

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn create_new_part_file(path: &Path) -> Result<File, String> {
        verify_no_reparse_ancestors(path)?;
        if verify_existing_safe_regular_file(path)? {
            std::fs::remove_file(path)
                .map_err(|e| format!("remove stale partial download {}: {}", path.display(), e))?;
        }
        // Exclusive share_mode(0) prevents any concurrent process from reading, writing, or
        // deleting the `.part` file while the installer is streaming to disk.
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .share_mode(0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
            .map_err(|e| format!("create update file {}: {}", path.display(), e))?;
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
            return Err(format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
            || info.nNumberOfLinks != 1
        {
            return Err(format!("refusing unsafe update file {}", path.display()));
        }
        Ok(file)
    }

    /// Opens `final_path` with `FILE_SHARE_READ` ONLY (blocking concurrent writes and deletes) +
    /// `FILE_FLAG_OPEN_REPARSE_POINT`, verifies via `GetFileInformationByHandle` that it is a
    /// non-reparse regular file with `nNumberOfLinks == 1`, computes and verifies SHA-256 directly
    /// from that open file handle in constant time, and returns the open read-locked `File` handle
    /// so the caller can hold it across `ShellExecuteW` until launch returns.
    pub fn open_and_verify_final_installer(
        path: &Path,
        expected_sha256: &str,
    ) -> Result<(File, String), String> {
        verify_no_reparse_ancestors(path)?;
        let wide = to_wide_null(path.as_os_str());
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_GENERIC_READ,
                FILE_SHARE_READ,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                0,
            )
        };
        if raw == 0 || raw == INVALID_HANDLE_VALUE {
            return Err(format!(
                "open verified installer {} failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let mut file = unsafe { File::from_raw_handle(raw as *mut std::ffi::c_void) };
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(file.as_raw_handle() as HANDLE, &mut info) } == 0 {
            return Err(format!(
                "GetFileInformationByHandle({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0
            || info.nNumberOfLinks != 1
        {
            return Err(format!(
                "refusing reparse, directory, or hardlinked installer {} (links={})",
                path.display(),
                info.nNumberOfLinks
            ));
        }

        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        let mut total_read: u64 = 0;
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("read verified installer {}: {}", path.display(), e))?;
            if n == 0 {
                break;
            }
            total_read = total_read.saturating_add(n as u64);
            if total_read > MAX_INSTALLER_BYTES {
                return Err("verified installer exceeded 200 MiB safety limit".into());
            }
            hasher.update(&buf[..n]);
        }
        let actual_sha256 = hex::encode(hasher.finalize());
        if !ct_eq_bytes(actual_sha256.as_bytes(), expected_sha256.as_bytes()) {
            return Err(format!(
                "post-rename SHA-256 verification failed for '{}' (expected {}, got {})",
                path.display(),
                expected_sha256,
                actual_sha256
            ));
        }
        Ok((file, actual_sha256))
    }
}

#[cfg(unix)]
mod update_fs {
    use super::{ct_eq_bytes, MAX_INSTALLER_BYTES};
    pub use networkhelper_service_protocol::fs_util::{
        verify_existing_safe_regular_file, verify_no_reparse_ancestors,
    };
    use sha2::{Digest, Sha256};
    use std::fs::{File, OpenOptions};
    use std::io::Read;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;
    use std::path::Path;

    pub fn create_new_part_file(path: &Path) -> Result<File, String> {
        verify_no_reparse_ancestors(path)?;
        if verify_existing_safe_regular_file(path)? {
            std::fs::remove_file(path)
                .map_err(|e| format!("remove stale partial download {}: {}", path.display(), e))?;
        }
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|e| format!("create update file {}: {}", path.display(), e))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("fstat {}: {}", path.display(), e))?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(format!("refusing unsafe update file {}", path.display()));
        }
        unsafe {
            let _ = libc::fchmod(file.as_raw_fd(), 0o600);
        }
        Ok(file)
    }

    pub fn open_and_verify_final_installer(
        path: &Path,
        expected_sha256: &str,
    ) -> Result<(File, String), String> {
        verify_no_reparse_ancestors(path)?;
        let mut file = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(path)
            .map_err(|e| format!("open verified installer {}: {}", path.display(), e))?;
        let meta = file
            .metadata()
            .map_err(|e| format!("fstat verified installer {}: {}", path.display(), e))?;
        if !meta.is_file() || meta.nlink() != 1 {
            return Err(format!(
                "refusing non-regular or hardlinked installer {} (links={})",
                path.display(),
                meta.nlink()
            ));
        }
        let mut hasher = Sha256::new();
        let mut buf = [0u8; 64 * 1024];
        let mut total_read: u64 = 0;
        loop {
            let n = file
                .read(&mut buf)
                .map_err(|e| format!("read verified installer {}: {}", path.display(), e))?;
            if n == 0 {
                break;
            }
            total_read = total_read.saturating_add(n as u64);
            if total_read > MAX_INSTALLER_BYTES {
                return Err("verified installer exceeded 200 MiB safety limit".into());
            }
            hasher.update(&buf[..n]);
        }
        let actual_sha256 = hex::encode(hasher.finalize());
        if !ct_eq_bytes(actual_sha256.as_bytes(), expected_sha256.as_bytes()) {
            return Err(format!(
                "post-rename SHA-256 verification failed for '{}' (expected {}, got {})",
                path.display(),
                expected_sha256,
                actual_sha256
            ));
        }
        Ok((file, actual_sha256))
    }
}

fn ensure_private_updates_dir(dir: &Path) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    if crate::service_bridge::is_process_elevated() {
        return networkhelper_service_protocol::win_hardening::ensure_admin_private_dir(dir, true);
    }
    crate::logging::ensure_private_dir(dir)
}

/// Removes stale installer files and `.part` downloads in `dir` other than `keep_filename`
/// (and `keep_filename.part`), refusing symlinks, reparse points, directories, and hardlinks.
fn prune_old_updates(dir: &Path, keep_filename: &str) {
    let keep_part = format!("{}.part", keep_filename);
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name == keep_filename || name == keep_part {
            continue;
        }
        let path = entry.path();
        if matches!(
            update_fs::verify_existing_safe_regular_file(&path),
            Ok(true)
        ) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn emit_progress(app: &AppHandle, stage: &str, downloaded_bytes: u64, total_bytes: Option<u64>) {
    let percent = total_bytes
        .filter(|&t| t > 0)
        .map(|t| ((downloaded_bytes.saturating_mul(100)) / t).min(100) as u8);
    let _ = app.emit(
        "update-progress",
        UpdateProgressEvent {
            stage: stage.to_string(),
            downloaded_bytes,
            total_bytes,
            percent,
        },
    );
}

#[cfg(target_os = "windows")]
fn resolve_windows_system32_dir_from(sys_dir: Option<&std::ffi::OsStr>) -> PathBuf {
    if let Some(raw) = sys_dir {
        let s = raw.to_string_lossy();
        let trimmed = s.trim();
        if !trimmed.is_empty() && !trimmed.chars().any(|c| c.is_control()) {
            let p = PathBuf::from(trimmed);
            if networkhelper_service_protocol::win_hardening::validate_local_disk_path(&p).is_ok()
                && reject_unsafe_path_prefix(&p).is_ok()
            {
                return p;
            }
        }
    }
    PathBuf::from(r"C:\Windows\System32")
}

#[cfg(target_os = "windows")]
fn resolve_windows_system32_dir() -> Option<PathBuf> {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

    let mut buf = vec![0u16; 512];
    let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    let api_dir = if len > 0 && len < buf.len() {
        Some(OsString::from_wide(&buf[..len]))
    } else {
        None
    };
    let cand = resolve_windows_system32_dir_from(api_dir.as_deref());
    if update_fs::verify_no_reparse_ancestors(&cand).is_err() {
        return None;
    }
    if std::fs::symlink_metadata(&cand)
        .map(|m| !m.file_type().is_symlink() && m.is_dir())
        .unwrap_or(false)
    {
        Some(cand)
    } else {
        None
    }
}

#[cfg(any(target_os = "linux", test))]
pub(crate) fn detect_writable_appimage_target(
    env_val: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    use std::path::Component;
    let raw = env_val?;
    let s = raw.to_string_lossy();
    let trimmed = s.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c == '\0') {
        return None;
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() || path.components().any(|c| matches!(c, Component::ParentDir)) {
        return None;
    }
    if update_fs::verify_no_reparse_ancestors(&path).is_err() {
        return None;
    }
    if !matches!(
        update_fs::verify_existing_safe_regular_file(&path),
        Ok(true)
    ) {
        return None;
    }
    let parent = path.parent()?;
    #[cfg(unix)]
    {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let p_c = CString::new(parent.as_os_str().as_bytes()).ok()?;
        let f_c = CString::new(path.as_os_str().as_bytes()).ok()?;
        if unsafe { libc::access(p_c.as_ptr(), libc::W_OK) } != 0
            || unsafe { libc::access(f_c.as_ptr(), libc::W_OK) } != 0
        {
            return None;
        }
    }
    #[cfg(not(unix))]
    {
        let _ = parent;
        if std::fs::metadata(&path)
            .map(|m| m.permissions().readonly())
            .unwrap_or(true)
        {
            return None;
        }
    }
    Some(path)
}

#[cfg(target_os = "linux")]
pub(crate) fn cleanup_previous_appimage_update() {
    // Only the successfully started, single-instance app may retire leftovers.
    if let Some(target) = detect_writable_appimage_target(std::env::var_os("APPIMAGE").as_deref()) {
        cleanup_appimage_staging(&target);
    }
}

#[cfg(any(target_os = "linux", test))]
fn cleanup_appimage_staging(target: &Path) {
    let (Some(parent), Some(name)) = (target.parent(), target.file_name().and_then(|s| s.to_str()))
    else {
        return;
    };
    if !matches!(
        update_fs::verify_existing_safe_regular_file(target),
        Ok(true)
    ) {
        return;
    }
    for suffix in ["new", "previous"] {
        let path = parent.join(format!(".{name}.networkhelper.{suffix}"));
        if matches!(
            update_fs::verify_existing_safe_regular_file(&path),
            Ok(true)
        ) {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(any(target_os = "linux", test))]
fn sync_appimage_directory(parent: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        std::fs::File::open(parent)?.sync_all()
    }
    #[cfg(not(unix))]
    {
        let _ = parent;
        Ok(())
    }
}

/// Keep the current entry point in place until a single same-directory rename
/// publishes the entire staged file. A failed rename leaves the old app intact.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn atomic_replace_appimage_with<F>(
    verified_src: &Path,
    target_appimage: &Path,
    mut rename_fn: F,
) -> Result<(), String>
where
    F: FnMut(&Path, &Path) -> std::io::Result<()>,
{
    use std::io::Read;

    update_fs::verify_no_reparse_ancestors(verified_src)?;
    if !matches!(
        update_fs::verify_existing_safe_regular_file(verified_src),
        Ok(true)
    ) {
        return Err(format!(
            "refusing unsafe source AppImage {}",
            verified_src.display()
        ));
    }
    update_fs::verify_no_reparse_ancestors(target_appimage)?;
    if !matches!(
        update_fs::verify_existing_safe_regular_file(target_appimage),
        Ok(true)
    ) {
        return Err(format!(
            "refusing non-regular or symlink AppImage target {}",
            target_appimage.display()
        ));
    }

    let parent = target_appimage
        .parent()
        .ok_or_else(|| format!("missing parent directory for {}", target_appimage.display()))?;
    let file_name = target_appimage
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| format!("invalid AppImage filename {}", target_appimage.display()))?;

    let new_path = parent.join(format!(".{file_name}.networkhelper.new"));
    let bak_path = parent.join(format!(".{file_name}.networkhelper.previous"));

    for slot in [&new_path, &bak_path] {
        if update_fs::verify_existing_safe_regular_file(slot)? {
            std::fs::remove_file(slot)
                .map_err(|e| format!("remove stale staging file {}: {}", slot.display(), e))?;
        }
    }

    let mut src = std::fs::File::open(verified_src)
        .map_err(|e| format!("open verified AppImage {}: {}", verified_src.display(), e))?;

    #[cfg(unix)]
    let mut dst = {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;
        let f = std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o755)
            .custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&new_path)
            .map_err(|e| format!("create staged AppImage {}: {}", new_path.display(), e))?;
        unsafe {
            let _ = libc::fchmod(f.as_raw_fd(), 0o755);
        }
        f
    };
    #[cfg(target_os = "windows")]
    let mut dst = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        std::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&new_path)
            .map_err(|e| format!("create staged AppImage {}: {}", new_path.display(), e))?
    };
    #[cfg(not(any(unix, target_os = "windows")))]
    let mut dst = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&new_path)
        .map_err(|e| format!("create staged AppImage {}: {}", new_path.display(), e))?;

    let mut buf = [0u8; 64 * 1024];
    let copy_res: Result<(), String> = (|| {
        loop {
            let n = src
                .read(&mut buf)
                .map_err(|e| format!("read verified AppImage: {}", e))?;
            if n == 0 {
                break;
            }
            dst.write_all(&buf[..n])
                .map_err(|e| format!("write staged AppImage: {}", e))?;
        }
        dst.flush()
            .and_then(|_| dst.sync_all())
            .map_err(|e| format!("sync staged AppImage: {}", e))
    })();
    drop(dst);
    drop(src);
    if let Err(err) = copy_res {
        let _ = std::fs::remove_file(&new_path);
        return Err(err);
    }

    // Copy instead of moving or hard-linking the current app. A crash while
    // writing the backup cannot remove or change the running executable.
    let backup = (|| -> std::io::Result<()> {
        let mut old = std::fs::File::open(target_appimage)?;
        let mut backup = std::fs::File::create_new(&bak_path)?;
        std::io::copy(&mut old, &mut backup)?;
        backup.set_permissions(old.metadata()?.permissions())?;
        backup.sync_all()?;
        sync_appimage_directory(parent)
    })();
    if let Err(err) = backup {
        let _ = std::fs::remove_file(&new_path);
        return Err(format!(
            "backup existing AppImage {} -> {}: {}",
            target_appimage.display(),
            bak_path.display(),
            err
        ));
    }

    if let Err(err) = rename_fn(&new_path, target_appimage) {
        cleanup_appimage_staging(target_appimage);
        return Err(format!(
            "replace AppImage {} failed (previous AppImage unchanged): {err}",
            target_appimage.display()
        ));
    }
    if let Err(err) = sync_appimage_directory(parent) {
        // The new path is already live. Keep the independent backup for recovery.
        warn!(error = %err, backup = %bak_path.display(), "AppImage published but directory sync failed");
        return Ok(());
    }
    let _ = std::fs::remove_file(&bak_path);
    let _ = sync_appimage_directory(parent);
    Ok(())
}

#[cfg(target_os = "linux")]
fn atomic_replace_appimage(verified_src: &Path, target_appimage: &Path) -> Result<(), String> {
    atomic_replace_appimage_with(verified_src, target_appimage, |from, to| {
        std::fs::rename(from, to)
    })
}

struct LaunchOutcome {
    launched: bool,
    should_exit: bool,
    replaced_in_place: bool,
    effective_path: Option<PathBuf>,
}

#[cfg(target_os = "windows")]
fn launch_verified_installer(
    verified_path: &Path,
    _updates_parent: &Path,
    silent: bool,
) -> Result<LaunchOutcome, String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::ptr::null;
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    fn wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    let verb = wide_null(OsStr::new("open"));
    let file = wide_null(verified_path.as_os_str());
    // Pass System32 (never the writable updates directory) as lpDirectory to eliminate CWD DLL planting.
    let safe_cwd_wide = resolve_windows_system32_dir().map(|d| wide_null(d.as_os_str()));
    let dir_ptr = safe_cwd_wide.as_ref().map_or(null(), |v| v.as_ptr());
    let silent_arg = wide_null(OsStr::new("/S"));
    let params_ptr = if silent { silent_arg.as_ptr() } else { null() };

    let hinst = unsafe {
        ShellExecuteW(
            0,
            verb.as_ptr(),
            file.as_ptr(),
            params_ptr,
            dir_ptr,
            SW_SHOWNORMAL,
        )
    };
    if hinst <= 32 {
        return Err(format!(
            "ShellExecuteW failed to launch verified installer {} (code {})",
            verified_path.display(),
            hinst
        ));
    }
    Ok(LaunchOutcome {
        launched: true,
        should_exit: true,
        replaced_in_place: false,
        effective_path: None,
    })
}

#[cfg(target_os = "macos")]
fn launch_verified_installer(
    verified_path: &Path,
    _updates_parent: &Path,
    _silent: bool,
) -> Result<LaunchOutcome, String> {
    use std::process::{Command, Stdio};
    Command::new("/usr/bin/open")
        .arg(verified_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            format!(
                "failed to open verified installer {}: {}",
                verified_path.display(),
                e
            )
        })?;
    Ok(LaunchOutcome {
        launched: true,
        should_exit: false,
        replaced_in_place: false,
        effective_path: None,
    })
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn launch_verified_installer(
    verified_path: &Path,
    updates_parent: &Path,
    _silent: bool,
) -> Result<LaunchOutcome, String> {
    use std::process::{Command, Stdio};
    #[cfg(target_os = "linux")]
    {
        let is_appimage = verified_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.to_ascii_lowercase().ends_with(".appimage"))
            .unwrap_or(false);
        if is_appimage {
            if let Some(target) =
                detect_writable_appimage_target(std::env::var_os("APPIMAGE").as_deref())
            {
                match atomic_replace_appimage(verified_path, &target) {
                    Ok(()) => {
                        info!(
                            target = %target.display(),
                            "Atomically replaced running AppImage with verified update"
                        );
                        return Ok(LaunchOutcome {
                            launched: true,
                            should_exit: false,
                            replaced_in_place: true,
                            effective_path: Some(target),
                        });
                    }
                    Err(err) => {
                        warn!(
                            target = %target.display(),
                            error = %err,
                            "In-place AppImage replacement failed; falling back to opening updates directory"
                        );
                    }
                }
            }
        }
    }
    // On Linux (.deb/.rpm or read-only AppImage), safely reveal the verified installer in the
    // user's file manager rather than blindly executing downloaded package files.
    Command::new(crate::logging::resolve_linux_xdg_open_bin())
        .arg(updates_parent)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| {
            format!(
                "failed to open updates folder {}: {}",
                updates_parent.display(),
                e
            )
        })?;
    Ok(LaunchOutcome {
        launched: true,
        should_exit: false,
        replaced_in_place: false,
        effective_path: None,
    })
}

fn cleanup_failed_update_artifact(part_path: &Path, final_path: &Path, renamed_to_final: bool) {
    let target = if renamed_to_final {
        final_path
    } else {
        part_path
    };
    if let Ok(true) = update_fs::verify_existing_safe_regular_file(target) {
        let _ = std::fs::remove_file(target);
    }
}

/// Re-fetches official GitHub release metadata, enforces fail-closed SHA-256 verification
/// from `SHA256SUMS*.txt`, streams the installer into a private non-reparse directory while
/// emitting live `update-progress` events, verifies the SHA-256 digest in constant time on an
/// open read-locked file handle (held open across installer launch and through the delayed exit
/// window on Windows), and launches safely.
///
/// Returns `Some(UpdateBusyGuard)` alongside the result when `should_exit` is true so the caller
/// keeps both `UPDATE_IN_PROGRESS` and the read-locked installer handle alive until exit.
pub(crate) async fn download_and_install_update(
    app: &AppHandle,
    expected_version: Option<&str>,
    silent: bool,
) -> Result<(UpdateInstallResult, Option<UpdateBusyGuard>), String> {
    let (mut busy, mut cancel_rx) = UpdateBusyGuard::acquire_with_cancel()?;
    let current = current_app_version();
    let client = build_github_client()?;

    if *cancel_rx.borrow() {
        return Err("Update download canceled by user".into());
    }

    let release = fetch_latest_release(&client)
        .await?
        .ok_or_else(|| "No published stable release is available yet".to_string())?;
    let latest = normalize_semver_str(&release.tag_name).ok_or_else(|| {
        format!(
            "Release tag '{}' is not a valid SemVer version",
            release.tag_name
        )
    })?;

    if let Some(exp) = expected_version.map(str::trim).filter(|s| !s.is_empty()) {
        let norm_exp = normalize_semver_str(exp)
            .ok_or_else(|| format!("invalid expectedVersion '{}'", exp))?;
        if norm_exp != latest {
            return Err(format!(
                "Expected release v{}, but latest official release is v{}; please re-check for updates",
                norm_exp, latest
            ));
        }
    }
    if !is_newer_version(&current, &latest) {
        return Err(format!(
            "NetworkHelper Desktop v{} is already up to date (latest: v{})",
            current, latest
        ));
    }

    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let triple = target_triple_for(os, arch);
    let asset = select_installer_asset(&release.assets, os, arch, current_linux_pkg_pref())
        .ok_or_else(|| {
            format!(
                "No compatible installer asset found in release v{} for {}/{}",
                latest, os, arch
            )
        })?;

    if asset.size > MAX_INSTALLER_BYTES {
        return Err(format!(
            "Installer asset '{}' ({} bytes) exceeds 200 MiB safety limit",
            asset.name, asset.size
        ));
    }

    let pinned_pubkey = configured_update_pubkey();
    let manifest =
        fetch_asset_checksum_manifest(&client, &release, asset, triple, pinned_pubkey).await?;
    let signature_verified = manifest.signature_verified;
    let expected_sha256 = manifest.sha256.ok_or_else(|| {
        format!(
            "Refusing to install '{}' without a valid SHA-256 checksum in SHA256SUMS",
            asset.name
        )
    })?;
    if !is_valid_sha256_hex(&expected_sha256) {
        return Err("Refusing to install update: malformed SHA-256 digest in SHA256SUMS".into());
    }

    let sanitized_name = sanitize_download_filename(&asset.name)?;
    let download_url = validate_github_https_url(&asset.browser_download_url)?;

    let dir = updates_dir();
    let part_path = dir.join(format!("{}.part", sanitized_name));
    let final_path = dir.join(&sanitized_name);

    enum PrepOutcome {
        Reused(std::fs::File, String, u64),
        Download(std::fs::File),
    }

    // Offload blocking directory ACL hardening, stale-installer pruning, cached-installer
    // reuse verification, and exclusive `.part` file creation off Tokio workers.
    let dir_for_prep = dir.clone();
    let part_for_prep = part_path.clone();
    let final_for_prep = final_path.clone();
    let keep_for_prep = sanitized_name.clone();
    let expected_for_prep = expected_sha256.clone();
    let prep = tokio::task::spawn_blocking(move || -> Result<PrepOutcome, String> {
        ensure_private_updates_dir(&dir_for_prep)?;
        prune_old_updates(&dir_for_prep, &keep_for_prep);
        if matches!(
            update_fs::verify_existing_safe_regular_file(&final_for_prep),
            Ok(true)
        ) {
            if let Ok((verified_handle, verified_sha)) =
                update_fs::open_and_verify_final_installer(&final_for_prep, &expected_for_prep)
            {
                let size = verified_handle.metadata().map(|m| m.len()).unwrap_or(0);
                if matches!(
                    update_fs::verify_existing_safe_regular_file(&part_for_prep),
                    Ok(true)
                ) {
                    let _ = std::fs::remove_file(&part_for_prep);
                }
                return Ok(PrepOutcome::Reused(verified_handle, verified_sha, size));
            }
        }
        let part_file = update_fs::create_new_part_file(&part_for_prep)?;
        Ok(PrepOutcome::Download(part_file))
    })
    .await
    .map_err(|e| format!("prepare update directory task failed: {}", e))??;

    let (verified_handle, actual_sha256, downloaded_bytes, reused_cached) = match prep {
        PrepOutcome::Reused(handle, sha, size) => {
            if *cancel_rx.borrow() {
                emit_progress(app, "canceled", size, Some(size));
                return Err("Update download canceled by user".into());
            }
            emit_progress(app, "verifying", size, Some(size));
            info!(
                asset = %sanitized_name,
                sha256 = %sha,
                "Reusing already-downloaded update installer with matching SHA-256"
            );
            (handle, sha, size, true)
        }
        PrepOutcome::Download(initial_file) => {
            let mut file_opt = Some(initial_file);
            let expected_total = if asset.size > 0 {
                Some(asset.size)
            } else {
                None
            };
            emit_progress(app, "downloading", 0, expected_total);

            let mut renamed_to_final = false;
            let download_res: Result<(std::fs::File, String, u64), String> = async {
                if *cancel_rx.borrow() {
                    emit_progress(app, "canceled", 0, expected_total);
                    return Err("Update download canceled by user".into());
                }
                let send_res = tokio::select! {
                    res = tokio::time::timeout(
                        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
                        client.get(download_url).send(),
                    ) => res,
                    _ = cancel_rx.changed() => {
                        emit_progress(app, "canceled", 0, expected_total);
                        return Err("Update download canceled by user".into());
                    }
                };
                let resp = send_res
                    .map_err(|_| "timed out starting installer download".to_string())?
                    .map_err(|e| format!("failed to download installer: {}", e))?;

                if !resp.status().is_success() {
                    return Err(format_github_http_error(
                        resp.status().as_u16(),
                        resp.headers(),
                        "downloading installer",
                        current_epoch_secs(),
                    ));
                }

                let total_bytes = resp.content_length().or(expected_total);
                if let Some(tot) = total_bytes {
                    if tot > MAX_INSTALLER_BYTES {
                        return Err(format!(
                            "installer download Content-Length ({} bytes) exceeds 200 MiB safety limit",
                            tot
                        ));
                    }
                }

                let mut stream = resp.bytes_stream();
                let mut hasher = Sha256::new();
                let mut downloaded: u64 = 0;
                let mut last_emit = Instant::now();
                let mut last_pct: Option<u8> = Some(0);

                loop {
                    if *cancel_rx.borrow() {
                        emit_progress(app, "canceled", downloaded, total_bytes);
                        return Err("Update download canceled by user".into());
                    }
                    let next_chunk = tokio::select! {
                        res = tokio::time::timeout(
                            Duration::from_secs(DOWNLOAD_CHUNK_TIMEOUT_SECS),
                            stream.next(),
                        ) => res,
                        _ = cancel_rx.changed() => {
                            emit_progress(app, "canceled", downloaded, total_bytes);
                            return Err("Update download canceled by user".into());
                        }
                    };
                    let Some(chunk_res) = next_chunk
                        .map_err(|_| "installer download stalled (chunk timeout)".to_string())?
                    else {
                        break;
                    };
                    let chunk =
                        chunk_res.map_err(|e| format!("error reading installer stream: {}", e))?;
                    downloaded = downloaded.saturating_add(chunk.len() as u64);
                    if downloaded > MAX_INSTALLER_BYTES {
                        return Err("installer download exceeded 200 MiB safety limit".into());
                    }
                    let Some(mut f) = file_opt.take() else {
                        return Err("internal updater error: missing staging file handle".into());
                    };
                    let chunk_for_write = chunk.clone();
                    let written_file =
                        tokio::task::spawn_blocking(move || -> Result<std::fs::File, String> {
                            f.write_all(&chunk_for_write)
                                .map_err(|e| format!("failed writing installer file: {}", e))?;
                            Ok(f)
                        })
                        .await
                        .map_err(|e| format!("installer write task failed: {}", e))??;
                    file_opt = Some(written_file);
                    hasher.update(&chunk);

                    let pct = total_bytes
                        .filter(|&t| t > 0)
                        .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8);
                    if last_emit.elapsed() >= Duration::from_millis(120) || pct != last_pct {
                        emit_progress(app, "downloading", downloaded, total_bytes);
                        last_emit = Instant::now();
                        last_pct = pct;
                    }
                }

                if *cancel_rx.borrow() {
                    emit_progress(app, "canceled", downloaded, total_bytes);
                    return Err("Update download canceled by user".into());
                }

                emit_progress(
                    app,
                    "verifying",
                    downloaded,
                    total_bytes.or(Some(downloaded)),
                );
                let stream_sha256 = hex::encode(hasher.finalize());
                if !ct_eq_bytes(stream_sha256.as_bytes(), expected_sha256.as_bytes()) {
                    drop(file_opt.take());
                    return Err(format!(
                        "SHA-256 verification failed for '{}' (expected {}, got {})",
                        sanitized_name, expected_sha256, stream_sha256
                    ));
                }

                // Offload fsync, rename, and full post-rename handle-locked SHA-256 verification off Tokio workers.
                let Some(mut f) = file_opt.take() else {
                    return Err("internal updater error: missing staging file handle".into());
                };
                let part_for_fin = part_path.clone();
                let final_for_fin = final_path.clone();
                let expected_for_fin = expected_sha256.clone();
                let dir_for_prune = dir.clone();
                let keep_for_prune = sanitized_name.clone();
                let (did_rename, fin_res) = tokio::task::spawn_blocking(
                    move || -> (bool, Result<(std::fs::File, String), String>) {
                        if let Err(e) = f.flush().and_then(|_| f.sync_all()) {
                            return (
                                false,
                                Err(format!("failed syncing downloaded installer: {}", e)),
                            );
                        }
                        drop(f);
                        if let Err(e) = update_fs::verify_no_reparse_ancestors(&final_for_fin) {
                            return (false, Err(e));
                        }
                        match update_fs::verify_existing_safe_regular_file(&final_for_fin) {
                            Ok(true) => {
                                if let Err(e) = std::fs::remove_file(&final_for_fin) {
                                    return (
                                        false,
                                        Err(format!(
                                            "remove previous installer {}: {}",
                                            final_for_fin.display(),
                                            e
                                        )),
                                    );
                                }
                            }
                            Ok(false) => {}
                            Err(e) => return (false, Err(e)),
                        }
                        if let Err(e) = std::fs::rename(&part_for_fin, &final_for_fin) {
                            return (
                                false,
                                Err(format!(
                                    "finalize verified installer {}: {}",
                                    final_for_fin.display(),
                                    e
                                )),
                            );
                        }
                        let res = update_fs::open_and_verify_final_installer(
                            &final_for_fin,
                            &expected_for_fin,
                        );
                        if res.is_ok() {
                            prune_old_updates(&dir_for_prune, &keep_for_prune);
                        }
                        (true, res)
                    },
                )
                .await
                .map_err(|e| format!("installer verification task failed: {}", e))?;
                renamed_to_final = did_rename;
                let (verified_handle, verified_sha256) = fin_res?;
                Ok((verified_handle, verified_sha256, downloaded))
            }
            .await;

            match download_res {
                Ok((h, sha, bytes)) => (h, sha, bytes, false),
                Err(err) => {
                    drop(file_opt);
                    let part_for_clean = part_path.clone();
                    let final_for_clean = final_path.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        cleanup_failed_update_artifact(
                            &part_for_clean,
                            &final_for_clean,
                            renamed_to_final,
                        );
                    })
                    .await;
                    warn!(
                        error = %err,
                        renamed_to_final,
                        "Update download/verification failed; cleaned up unverified artifact"
                    );
                    return Err(err);
                }
            }
        }
    };

    emit_progress(app, "installing", downloaded_bytes, Some(downloaded_bytes));
    // Keep `verified_handle` open (blocking writes & deletes on Windows) across installer launch
    // AND, when Desktop is exiting to run the installer, retain it inside `exit_guard` until exit!
    // Offload blocking `ShellExecuteW` / launcher spawn to Tokio's blocking pool.
    let final_for_launch = final_path.clone();
    let dir_for_launch = dir.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        launch_verified_installer(&final_for_launch, &dir_for_launch, silent)
    })
    .await
    .map_err(|e| format!("installer launch task failed: {}", e))??;

    let launched = outcome.launched;
    let should_exit = outcome.should_exit;
    let effective_installer_path = outcome.effective_path.unwrap_or(final_path);

    info!(
        repo = OFFICIAL_GITHUB_REPO,
        version = %latest,
        asset = %sanitized_name,
        sha256 = %actual_sha256,
        signature_verified,
        reused_cached,
        should_exit,
        replaced_in_place = outcome.replaced_in_place,
        "Verified update installer launched"
    );

    let exit_guard = if should_exit {
        busy.retain_verified_handle(verified_handle);
        Some(busy)
    } else {
        drop(verified_handle);
        None
    };
    let guidance = platform_install_guidance_ext(os, &sanitized_name, outcome.replaced_in_place);
    Ok((
        UpdateInstallResult {
            version: latest,
            asset_name: sanitized_name,
            sha256: actual_sha256,
            installer_path: effective_installer_path.to_string_lossy().to_string(),
            launched,
            should_exit,
            checksum_verified: true,
            signature_verified,
            reused_cached,
            guidance,
        },
        exit_guard,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_asset(name: &str, size: u64) -> GitHubReleaseAsset {
        GitHubReleaseAsset {
            name: name.to_string(),
            label: None,
            size,
            browser_download_url: format!(
                "https://github.com/Codfish789/NetworkHelper-Desktop/releases/download/v1.5.7/{}",
                name.replace(' ', "%20")
            ),
        }
    }

    #[test]
    fn semver_parser_and_comparator_skip_prereleases_and_compare_numerically() {
        assert_eq!(parse_semver("1.5.7"), Some((1, 5, 7)));
        assert_eq!(parse_semver("v1.10.0"), Some((1, 10, 0)));
        assert_eq!(parse_semver("V2.0.1"), Some((2, 0, 1)));
        assert_eq!(parse_semver("1.5.8-rc.1"), None);
        assert_eq!(parse_semver("1.5"), None);
        assert_eq!(parse_semver("1.5.7.1"), None);
        assert_eq!(parse_semver("v1.5.x"), None);

        assert!(is_newer_version("1.5.6", "1.5.7"));
        assert!(is_newer_version("1.5.9", "1.5.10"));
        assert!(is_newer_version("1.5.7", "v1.6.0"));
        assert!(is_newer_version("1.5.7", "2.0.0"));
        assert!(!is_newer_version("1.5.7", "1.5.7"));
        assert!(!is_newer_version("1.5.7", "1.5.6"));
        assert!(!is_newer_version("1.5.7", "1.5.8-beta.1"));
    }

    #[test]
    fn github_url_allowlist_blocks_http_ip_literals_credentials_and_foreign_hosts() {
        assert!(validate_github_https_url(LATEST_RELEASE_API_URL).is_ok());
        assert!(validate_github_https_url(
            "https://github.com/Codfish789/NetworkHelper-Desktop/releases/download/v1.5.7/app.exe"
        )
        .is_ok());
        assert!(validate_github_https_url(
            "https://objects.githubusercontent.com/github-production-release-asset-123/abc"
        )
        .is_ok());
        assert!(validate_github_https_url(
            "https://release-assets.githubusercontent.com/github-production-release-asset/abc"
        )
        .is_ok());

        // Reject cleartext HTTP, foreign hosts, subdomains, credentials, non-443 ports, and IP literals.
        assert!(validate_github_https_url("http://api.github.com/repos/a/b").is_err());
        assert!(validate_github_https_url("https://evil.github.com.attacker.com/x").is_err());
        assert!(validate_github_https_url("https://raw.githubusercontent.com/a/b").is_err());
        assert!(validate_github_https_url("https://140.82.121.4/releases").is_err());
        assert!(validate_github_https_url("https://[::1]/releases").is_err());
        assert!(validate_github_https_url("https://user:pass@github.com/x").is_err());
        assert!(validate_github_https_url("https://github.com:8443/x").is_err());
        assert!(validate_github_https_url("file:///etc/passwd").is_err());
    }

    #[test]
    fn sha256sums_parser_matches_exact_and_github_dot_normalized_names_and_ct_eq_rejects_mismatch()
    {
        let h_win = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
        let h_deb = "1111111111111111111111111111111111111111111111111111111111111111";
        let sums = format!(
            "# generated by release workflow\n{}  NetworkHelper Desktop_1.5.7_x64-setup.exe\n{} *./networkhelper-desktop_1.5.7_amd64.deb\nnot-a-hash  bad.exe\n",
            h_win.to_ascii_uppercase(),
            h_deb
        );

        assert_eq!(
            parse_sha256sums_for_asset(&sums, "NetworkHelper Desktop_1.5.7_x64-setup.exe", None)
                .as_deref(),
            Some(h_win)
        );
        // GitHub replaces spaces with dots in uploaded asset names.
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "NetworkHelper.Desktop_1.5.7_x64-setup.exe", None)
                .as_deref(),
            Some(h_win)
        );
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "networkhelper-desktop_1.5.7_amd64.deb", None)
                .as_deref(),
            Some(h_deb)
        );
        assert!(parse_sha256sums_for_asset(&sums, "missing.exe", None).is_none());
        assert!(parse_sha256sums_for_asset(&sums, "bad.exe", None).is_none());

        assert!(ct_eq_bytes(h_win.as_bytes(), h_win.as_bytes()));
        assert!(!ct_eq_bytes(h_win.as_bytes(), h_deb.as_bytes()));
        assert!(!ct_eq_bytes(h_win.as_bytes(), b"short"));
    }

    #[test]
    fn selects_platform_and_arch_matching_assets_and_checksums() {
        let assets = vec![
            mk_asset("NetworkHelper.Desktop_1.5.7_x64-setup.exe", 18_000_000),
            mk_asset("NetworkHelper.Desktop_1.5.7_arm64-setup.exe", 17_000_000),
            mk_asset("NetworkHelper.Desktop_1.5.7_aarch64.dmg", 19_000_000),
            mk_asset("NetworkHelper.Desktop_1.5.7_x64.dmg", 19_500_000),
            mk_asset("networkhelper-desktop_1.5.7_amd64.deb", 16_000_000),
            mk_asset("networkhelper-desktop-1.5.7-1.x86_64.rpm", 16_200_000),
            mk_asset("linuxdeploy-x86_64.AppImage", 8_000_000),
            mk_asset("networkhelper-desktop_1.5.7_amd64.AppImage", 22_000_000),
            mk_asset("SHA256SUMS-x86_64-pc-windows-msvc.txt", 256),
            mk_asset("SHA256SUMS-aarch64-apple-darwin.txt", 256),
            mk_asset("SHA256SUMS-x86_64-unknown-linux-gnu.txt", 512),
        ];

        assert_eq!(
            select_installer_asset(&assets, "windows", "x86_64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "NetworkHelper.Desktop_1.5.7_x64-setup.exe"
        );
        assert_eq!(
            select_installer_asset(&assets, "windows", "aarch64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "NetworkHelper.Desktop_1.5.7_arm64-setup.exe"
        );
        assert_eq!(
            select_installer_asset(&assets, "macos", "aarch64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "NetworkHelper.Desktop_1.5.7_aarch64.dmg"
        );
        assert_eq!(
            select_installer_asset(&assets, "macos", "x86_64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "NetworkHelper.Desktop_1.5.7_x64.dmg"
        );
        assert_eq!(
            select_installer_asset(&assets, "linux", "x86_64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "networkhelper-desktop_1.5.7_amd64.deb"
        );
        assert_eq!(
            select_installer_asset(&assets, "linux", "x86_64", LinuxPkgPref::Rpm)
                .unwrap()
                .name,
            "networkhelper-desktop-1.5.7-1.x86_64.rpm"
        );
        assert_eq!(
            select_installer_asset(&assets, "linux", "x86_64", LinuxPkgPref::AppImage)
                .unwrap()
                .name,
            "networkhelper-desktop_1.5.7_amd64.AppImage"
        );
        assert_eq!(
            select_checksum_asset(&assets, target_triple_for("windows", "x86_64"))
                .unwrap()
                .name,
            "SHA256SUMS-x86_64-pc-windows-msvc.txt"
        );
        assert_eq!(
            select_checksum_asset(&assets, target_triple_for("macos", "aarch64"))
                .unwrap()
                .name,
            "SHA256SUMS-aarch64-apple-darwin.txt"
        );
    }

    #[test]
    fn sanitize_download_filename_rejects_traversal_separators_and_disallowed_extensions() {
        assert_eq!(
            sanitize_download_filename("NetworkHelper.Desktop_1.5.7_x64-setup.exe").unwrap(),
            "NetworkHelper.Desktop_1.5.7_x64-setup.exe"
        );
        assert!(sanitize_download_filename("NetworkHelper Desktop_1.5.7_aarch64.dmg").is_ok());
        assert!(sanitize_download_filename("app_1.5.7_amd64.AppImage").is_ok());
        assert!(sanitize_download_filename("../evil.exe").is_err());
        assert!(sanitize_download_filename(r"..\evil.exe").is_err());
        assert!(sanitize_download_filename("sub/evil.exe").is_err());
        assert!(sanitize_download_filename("C:evil.exe").is_err());
        assert!(sanitize_download_filename("payload.ps1").is_err());
        assert!(sanitize_download_filename("payload.sh").is_err());
        assert!(sanitize_download_filename("evil\n.exe").is_err());
        assert!(sanitize_download_filename("").is_err());
    }

    static UPDATE_BUSY_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn update_busy_guard_prevents_concurrent_updates_until_dropped() {
        let _lock = UPDATE_BUSY_TEST_LOCK.lock().unwrap();
        let guard = UpdateBusyGuard::acquire().expect("first acquire");
        assert!(
            UpdateBusyGuard::acquire().is_err(),
            "second concurrent acquire must fail while exit/install guard is held"
        );
        drop(guard);
        let guard2 = UpdateBusyGuard::acquire().expect("re-acquire after drop");
        drop(guard2);
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_updater_hardening_stages_elevated_locks_part_and_verifies_read_locked_handle() {
        use sha2::{Digest, Sha256};

        // 1. Elevated Windows stages in ProgramData\NetworkHelper\updates; standard uses LOCALAPPDATA.
        let elev_dir = updates_dir_for(true);
        assert_eq!(
            elev_dir,
            networkhelper_service_protocol::default_elevated_updates_dir()
        );
        let user_dir = updates_dir_for(false);
        assert_eq!(user_dir, desktop_app_local_data_dir().join("updates"));
        assert_ne!(elev_dir, user_dir);

        // 2. System32 resolution uses GetSystemDirectoryW with fixed C:\Windows\System32 fallback
        //    (never consulting mutable SystemRoot env), rejecting UNC/traversal/ADS/trailing-dot.
        assert_eq!(
            resolve_windows_system32_dir_from(Some(std::ffi::OsStr::new(r"C:\Windows\system32"))),
            PathBuf::from(r"C:\Windows\system32")
        );
        assert_eq!(
            resolve_windows_system32_dir_from(Some(std::ffi::OsStr::new(
                r"\\attacker\share\sys32"
            ))),
            PathBuf::from(r"C:\Windows\System32")
        );
        assert_eq!(
            resolve_windows_system32_dir_from(Some(std::ffi::OsStr::new(r"C:\Windows\..\Evil"))),
            PathBuf::from(r"C:\Windows\System32")
        );
        assert_eq!(
            resolve_windows_system32_dir_from(None),
            PathBuf::from(r"C:\Windows\System32")
        );
        assert!(
            resolve_windows_system32_dir().is_some(),
            "live Windows System32 dir must resolve cleanly"
        );

        let root = std::env::temp_dir().join(format!("nh-updater-h1-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        // 3. `.part` file opened with share_mode(0) blocks concurrent read/write/delete.
        let part = root.join("setup.exe.part");
        let mut part_file = update_fs::create_new_part_file(&part).expect("create part");
        let payload = b"verified-installer-payload-bytes";
        part_file.write_all(payload).unwrap();
        assert!(
            std::fs::OpenOptions::new().read(true).open(&part).is_err(),
            "share_mode(0) must block concurrent reads on .part"
        );
        assert!(
            std::fs::OpenOptions::new().write(true).open(&part).is_err(),
            "share_mode(0) must block concurrent writes on .part"
        );
        assert!(
            std::fs::remove_file(&part).is_err(),
            "share_mode(0) must block concurrent deletion of .part"
        );
        part_file.flush().unwrap();
        drop(part_file);

        // 4. Final verified handle uses FILE_SHARE_READ only: hashes directly from handle,
        // allows concurrent reads, and blocks concurrent writes & deletes while held.
        let final_path = root.join("setup.exe");
        std::fs::rename(&part, &final_path).unwrap();
        let expected_sha = hex::encode(Sha256::digest(payload));
        let wrong_sha = "0".repeat(64);
        assert!(update_fs::open_and_verify_final_installer(&final_path, &wrong_sha).is_err());

        let (locked_handle, verified_sha) =
            update_fs::open_and_verify_final_installer(&final_path, &expected_sha)
                .expect("verify final installer on handle");
        assert_eq!(verified_sha, expected_sha);
        // Concurrent read is allowed (so ShellExecuteW / Windows loader can execute it).
        assert!(std::fs::OpenOptions::new()
            .read(true)
            .open(&final_path)
            .is_ok());
        // Concurrent write and delete MUST be blocked while handle is open across ShellExecuteW!
        assert!(
            std::fs::OpenOptions::new()
                .write(true)
                .open(&final_path)
                .is_err(),
            "FILE_SHARE_READ-only handle must block concurrent writes"
        );
        assert!(
            std::fs::remove_file(&final_path).is_err(),
            "FILE_SHARE_READ-only handle must block concurrent deletion"
        );
        drop(locked_handle);

        // 5. Hardlinked final installer (nNumberOfLinks > 1) MUST be rejected!
        let linked = root.join("hardlinked-setup.exe");
        if std::fs::hard_link(&final_path, &linked).is_ok() {
            let err =
                update_fs::open_and_verify_final_installer(&linked, &expected_sha).unwrap_err();
            assert!(
                err.contains("hardlinked"),
                "expected hardlink rejection, got: {}",
                err
            );
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cleanup_failed_update_artifact_removes_post_rename_final_and_busy_guard_retains_lock() {
        let root =
            std::env::temp_dir().join(format!("nh-updater-m1-cleanup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        // 1. Pre-rename failure removes `.part` and leaves unrelated files untouched.
        let part = root.join("app.exe.part");
        let final_path = root.join("app.exe");
        std::fs::write(&part, b"partial").unwrap();
        cleanup_failed_update_artifact(&part, &final_path, false);
        assert!(!part.exists());

        // 2. Post-rename failure removes `final_path` when it is a safe non-hardlinked regular file.
        std::fs::write(&final_path, b"bad-final").unwrap();
        cleanup_failed_update_artifact(&part, &final_path, true);
        assert!(
            !final_path.exists(),
            "post-rename verification failure must delete unverified final_path"
        );

        // 3. Post-rename cleanup MUST refuse deleting a hardlinked file.
        let victim = root.join("victim.dat");
        std::fs::write(&victim, b"keep").unwrap();
        if std::fs::hard_link(&victim, &final_path).is_ok() {
            cleanup_failed_update_artifact(&part, &final_path, true);
            assert!(
                final_path.exists(),
                "cleanup must NOT remove hardlinked final_path"
            );
            let _ = std::fs::remove_file(&final_path);
        }

        // 4. UpdateBusyGuard retains the verified read-locked handle across the delayed exit window.
        #[cfg(target_os = "windows")]
        {
            use sha2::{Digest, Sha256};
            let payload = b"nsis-installer-stub";
            std::fs::write(&final_path, payload).unwrap();
            let sha = hex::encode(Sha256::digest(payload));
            let (handle, _) = update_fs::open_and_verify_final_installer(&final_path, &sha)
                .expect("open verified handle");
            let _lock = UPDATE_BUSY_TEST_LOCK.lock().unwrap();
            let mut guard = UpdateBusyGuard::acquire().expect("acquire busy guard");
            guard.retain_verified_handle(handle);
            assert!(
                std::fs::OpenOptions::new()
                    .write(true)
                    .open(&final_path)
                    .is_err(),
                "UpdateBusyGuard must keep FILE_SHARE_READ-only handle alive until exit"
            );
            assert!(std::fs::remove_file(&final_path).is_err());
            drop(guard);
            assert!(std::fs::remove_file(&final_path).is_ok());
        }

        let _ = std::fs::remove_dir_all(&root);
    }

    fn encode_standard_base64_for_test(input: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
        for chunk in input.chunks(3) {
            let b0 = chunk[0] as u32;
            let b1 = *chunk.get(1).unwrap_or(&0) as u32;
            let b2 = *chunk.get(2).unwrap_or(&0) as u32;
            let triple = (b0 << 16) | (b1 << 8) | b2;
            out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
            out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
            if chunk.len() > 1 {
                out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
            if chunk.len() > 2 {
                out.push(TABLE[(triple & 0x3f) as usize] as char);
            } else {
                out.push('=');
            }
        }
        out
    }

    #[test]
    fn ed25519_manifest_signature_verification_supports_hex_and_base64_and_rejects_tampering() {
        use ring::signature::{Ed25519KeyPair, KeyPair};

        let kp = Ed25519KeyPair::from_seed_unchecked(&[7u8; 32]).expect("seed keypair");
        let other = Ed25519KeyPair::from_seed_unchecked(&[9u8; 32]).expect("other keypair");
        let manifest =
            b"a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90  app.exe\n";
        let sig = kp.sign(manifest);

        let pk_hex = hex::encode(kp.public_key().as_ref());
        let pk_b64 = encode_standard_base64_for_test(kp.public_key().as_ref());
        let sig_hex = format!("{}\n", hex::encode(sig.as_ref()).to_ascii_uppercase());
        let sig_b64 = format!("  {}  \n", encode_standard_base64_for_test(sig.as_ref()));
        let other_pk_hex = hex::encode(other.public_key().as_ref());

        assert!(verify_manifest_signature(manifest, &sig_hex, &pk_hex).is_ok());
        assert!(verify_manifest_signature(manifest, &sig_b64, &pk_b64).is_ok());
        assert!(verify_manifest_signature(manifest, &sig_hex, &pk_b64).is_ok());
        assert!(verify_manifest_signature(manifest, &sig_b64, &pk_hex).is_ok());

        let tampered =
            b"a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90  evil.exe\n";
        assert!(verify_manifest_signature(tampered, &sig_hex, &pk_hex).is_err());
        assert!(verify_manifest_signature(manifest, &sig_hex, &other_pk_hex).is_err());
        assert!(verify_manifest_signature(manifest, "not-valid-sig", &pk_hex).is_err());
        assert!(verify_manifest_signature(manifest, "abcd", &pk_hex).is_err());
        assert!(verify_manifest_signature(manifest, &sig_hex, "").is_err());
        assert!(decode_fixed_hex_or_base64::<32>("").is_err());
        assert!(decode_fixed_hex_or_base64::<32>("=====").is_err());
        assert!(decode_fixed_hex_or_base64::<32>("deadbeef").is_err());
    }

    #[test]
    fn select_signature_asset_matches_checksum_manifest_dot_sig() {
        let assets = vec![
            mk_asset("SHA256SUMS-x86_64-pc-windows-msvc.txt", 128),
            mk_asset("SHA256SUMS-x86_64-pc-windows-msvc.txt.sig", 129),
        ];
        assert_eq!(
            select_signature_asset(&assets, "SHA256SUMS-x86_64-pc-windows-msvc.txt")
                .map(|a| a.name.as_str()),
            Some("SHA256SUMS-x86_64-pc-windows-msvc.txt.sig")
        );
        assert!(select_signature_asset(&assets, "SHA256SUMS-aarch64-apple-darwin.txt").is_none());
    }

    #[test]
    fn format_github_http_error_reports_rate_limit_headers_clearly() {
        use reqwest::header::{HeaderMap, HeaderValue, RETRY_AFTER};

        let mut h_403_limited = HeaderMap::new();
        h_403_limited.insert("x-ratelimit-remaining", HeaderValue::from_static("0"));
        h_403_limited.insert("x-ratelimit-reset", HeaderValue::from_static("1700000600"));
        let msg =
            format_github_http_error(403, &h_403_limited, "checking latest release", 1700000000);
        assert!(msg.contains("rate limit exceeded"), "got: {}", msg);
        assert!(msg.contains("HTTP 403"), "got: {}", msg);
        assert!(msg.contains("10 min"), "got: {}", msg);

        let mut h_403_other = HeaderMap::new();
        h_403_other.insert("x-ratelimit-remaining", HeaderValue::from_static("42"));
        let msg_other =
            format_github_http_error(403, &h_403_other, "checking latest release", 1700000000);
        assert!(!msg_other.contains("rate limit"), "got: {}", msg_other);
        assert!(msg_other.contains("HTTP 403"), "got: {}", msg_other);

        let mut h_429 = HeaderMap::new();
        h_429.insert(RETRY_AFTER, HeaderValue::from_static("90"));
        let msg_429 = format_github_http_error(429, &h_429, "downloading installer", 1700000000);
        assert!(msg_429.contains("rate limit exceeded"), "got: {}", msg_429);
        assert!(msg_429.contains("90s"), "got: {}", msg_429);

        let msg_500 = format_github_http_error(
            500,
            &HeaderMap::new(),
            "checking latest release",
            1700000000,
        );
        assert!(msg_500.contains("HTTP 500"), "got: {}", msg_500);
        assert!(!msg_500.contains("rate limit"), "got: {}", msg_500);
    }

    #[test]
    fn platform_supports_auto_install_is_windows_only() {
        assert!(platform_supports_auto_install("windows"));
        assert!(!platform_supports_auto_install("linux"));
        assert!(!platform_supports_auto_install("macos"));
        assert!(platform_install_guidance("windows", "setup.exe").is_none());
        assert!(platform_install_guidance("macos", "app.dmg")
            .unwrap()
            .contains("Applications"));
        assert!(platform_install_guidance("linux", "app.deb")
            .unwrap()
            .contains("apt install"));
        assert!(platform_install_guidance("linux", "app.rpm")
            .unwrap()
            .contains("dnf install"));
        assert!(platform_install_guidance("linux", "app.AppImage")
            .unwrap()
            .contains("chmod +x"));
        assert!(validate_github_https_url(CORE_LATEST_RELEASE_API_URL).is_ok());
        assert_eq!(
            validate_release_page_url_with_prefix(
                Some("https://github.com/Codfish789/NetworkHelper-Core/releases/tag/v1.7.0"),
                CORE_REPO_PAGE_PREFIX
            )
            .as_deref(),
            Some("https://github.com/Codfish789/NetworkHelper-Core/releases/tag/v1.7.0")
        );
        assert!(validate_release_page_url_with_prefix(
            Some("https://github.com/evil/NetworkHelper-Core/releases/tag/v1.7.0"),
            CORE_REPO_PAGE_PREFIX
        )
        .is_none());
    }

    #[test]
    fn prune_old_updates_keeps_current_pair_and_skips_hardlinks() {
        let root = std::env::temp_dir().join(format!("nh-updater-prune-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let keep = root.join("app_2.0.0.exe");
        let keep_part = root.join("app_2.0.0.exe.part");
        let old = root.join("app_1.0.0.exe");
        let old_part = root.join("app_1.0.0.exe.part");
        std::fs::write(&keep, b"new").unwrap();
        std::fs::write(&keep_part, b"new-part").unwrap();
        std::fs::write(&old, b"old").unwrap();
        std::fs::write(&old_part, b"old-part").unwrap();

        let external =
            std::env::temp_dir().join(format!("nh-updater-prune-victim-{}", std::process::id()));
        std::fs::write(&external, b"keep-me").unwrap();
        let linked = root.join("hardlinked.exe");
        let linked_ok = std::fs::hard_link(&external, &linked).is_ok();

        prune_old_updates(&root, "app_2.0.0.exe");

        assert!(keep.exists());
        assert!(keep_part.exists());
        assert!(!old.exists());
        assert!(!old_part.exists());
        if linked_ok {
            assert!(linked.exists(), "prune must not unlink hardlinked files");
            let _ = std::fs::remove_file(&linked);
        }

        let _ = std::fs::remove_file(&external);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cancel_update_download_signals_active_guard_only() {
        let _lock = UPDATE_BUSY_TEST_LOCK.lock().unwrap();
        assert!(!cancel_update_download());
        let (guard, rx) = UpdateBusyGuard::acquire_with_cancel().expect("acquire with cancel");
        assert!(!*rx.borrow());
        assert!(cancel_update_download());
        assert!(*rx.borrow());
        drop(guard);
        assert!(!cancel_update_download());
    }

    #[test]
    fn macos_prefers_pkg_over_dmg_with_arch_matching_and_concise_guidance() {
        assert!(sanitize_download_filename("NetworkHelper.Desktop_1.11.0_aarch64.pkg").is_ok());
        assert!(sanitize_download_filename("NetworkHelper.Desktop_1.11.0_x64.pkg").is_ok());

        let with_pkg = vec![
            mk_asset("NetworkHelper.Desktop_1.11.0_aarch64.dmg", 19_000_000),
            mk_asset("NetworkHelper.Desktop_1.11.0_aarch64.pkg", 20_000_000),
            mk_asset("NetworkHelper.Desktop_1.11.0_x64.dmg", 19_500_000),
            mk_asset("NetworkHelper.Desktop_1.11.0_x64.pkg", 20_500_000),
        ];
        assert_eq!(
            select_installer_asset(&with_pkg, "macos", "aarch64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "NetworkHelper.Desktop_1.11.0_aarch64.pkg"
        );
        assert_eq!(
            select_installer_asset(&with_pkg, "macos", "x86_64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "NetworkHelper.Desktop_1.11.0_x64.pkg"
        );

        // Falls back to .dmg cleanly when .pkg is absent
        let dmg_only = vec![
            mk_asset("NetworkHelper.Desktop_1.11.0_aarch64.dmg", 19_000_000),
            mk_asset("NetworkHelper.Desktop_1.11.0_x64.dmg", 19_500_000),
        ];
        assert_eq!(
            select_installer_asset(&dmg_only, "macos", "aarch64", LinuxPkgPref::Deb)
                .unwrap()
                .name,
            "NetworkHelper.Desktop_1.11.0_aarch64.dmg"
        );

        let pkg_guide = platform_install_guidance_ext(
            "macos",
            "NetworkHelper.Desktop_1.11.0_aarch64.pkg",
            false,
        )
        .unwrap();
        assert!(pkg_guide.contains("macOS Installer"));
        let appimage_replaced = platform_install_guidance_ext(
            "linux",
            "NetworkHelper.Desktop_1.11.0_amd64.AppImage",
            true,
        )
        .unwrap();
        assert!(appimage_replaced.contains("replaced"));
    }

    #[test]
    fn linux_appimage_atomic_replacement_never_removes_the_live_entry_point() {
        let root = std::env::temp_dir().join(format!("nh-appimage-replace-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let src = root.join("downloaded.AppImage");
        let target = root.join("NetworkHelper.AppImage");
        std::fs::write(&src, b"NEW-APPIMAGE-BINARY-V2").unwrap();
        std::fs::write(&target, b"OLD-APPIMAGE-BINARY-V1").unwrap();

        // 1. Detect writable regular file target
        assert_eq!(
            detect_writable_appimage_target(Some(target.as_os_str())),
            Some(target.clone())
        );
        assert!(
            detect_writable_appimage_target(Some(std::ffi::OsStr::new("relative.AppImage")))
                .is_none()
        );
        assert!(detect_writable_appimage_target(None).is_none());

        // 2. Both the entry point and the recoverable copy exist before publication.
        let prior = root.join(".NetworkHelper.AppImage.networkhelper.previous");
        let mut calls = 0;
        let err = atomic_replace_appimage_with(&src, &target, |from, to| {
            calls += 1;
            assert_eq!(to, target);
            assert_eq!(std::fs::read(&target).unwrap(), b"OLD-APPIMAGE-BINARY-V1");
            assert_eq!(std::fs::read(&prior).unwrap(), b"OLD-APPIMAGE-BINARY-V1");
            assert_eq!(std::fs::read(from).unwrap(), b"NEW-APPIMAGE-BINARY-V2");
            Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "simulated rename failure",
            ))
        })
        .unwrap_err();
        assert_eq!(calls, 1);
        assert!(err.contains("previous AppImage unchanged"), "got: {}", err);
        assert_eq!(std::fs::read(&target).unwrap(), b"OLD-APPIMAGE-BINARY-V1");

        // Interrupted staging is retired on the next successful app startup.
        std::fs::write(&prior, b"copy").unwrap();
        super::cleanup_appimage_staging(&target);
        assert!(!prior.exists());

        // 3. Happy path replaces target atomically and cleans up staging files
        let mut observed = vec![target.exists()];
        atomic_replace_appimage_with(&src, &target, |from, to| {
            observed.push(target.exists());
            std::fs::rename(from, to)?;
            observed.push(target.exists());
            Ok(())
        })
        .expect("atomic replace succeeds");
        assert_eq!(observed, [true, true, true]);
        assert_eq!(std::fs::read(&target).unwrap(), b"NEW-APPIMAGE-BINARY-V2");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
        }
        let leftover: Vec<_> = std::fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".networkhelper."))
            .collect();
        assert!(
            leftover.is_empty(),
            "unexpected leftover staging files: {:?}",
            leftover
        );

        // 4. Hardlinked target must be refused
        let hardlinked = root.join("linked.AppImage");
        if std::fs::hard_link(&target, &hardlinked).is_ok() {
            assert!(detect_writable_appimage_target(Some(hardlinked.as_os_str())).is_none());
            assert!(
                atomic_replace_appimage_with(&src, &hardlinked, |a, b| std::fs::rename(a, b))
                    .is_err()
            );
            let _ = std::fs::remove_file(&hardlinked);
        }

        let _ = std::fs::remove_dir_all(&root);
    }
}
