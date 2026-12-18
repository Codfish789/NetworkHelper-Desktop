use crate::logging::{desktop_app_local_data_dir, format_utc_timestamp, reject_unsafe_path_prefix};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime};
use tauri::{AppHandle, Emitter};
use tracing::{info, warn};
use url::{Host, Url};

pub const OFFICIAL_GITHUB_REPO: &str = "Codfish789/NetworkHelper-Desktop";
const LATEST_RELEASE_API_URL: &str =
    "https://api.github.com/repos/Codfish789/NetworkHelper-Desktop/releases/latest";
const OFFICIAL_RELEASES_PAGE_URL: &str =
    "https://github.com/Codfish789/NetworkHelper-Desktop/releases";
const OFFICIAL_REPO_PAGE_PREFIX: &str = "https://github.com/Codfish789/NetworkHelper-Desktop/";

const ALLOWED_GITHUB_HOSTS: &[&str] = &[
    "api.github.com",
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];

const MAX_REDIRECT_HOPS: usize = 5;
const MAX_API_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_CHECKSUM_FILE_BYTES: usize = 256 * 1024;
const MAX_INSTALLER_BYTES: u64 = 200 * 1024 * 1024;
const MAX_RELEASE_NOTES_BYTES: usize = 16 * 1024;
const API_REQUEST_TIMEOUT_SECS: u64 = 20;
const DOWNLOAD_CHUNK_TIMEOUT_SECS: u64 = 45;

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

pub(crate) struct UpdateBusyGuard {
    /// Optional read-locked handle (`FILE_SHARE_READ`-only on Windows) kept open through the
    /// delayed shutdown window so the verified installer `.exe` cannot be overwritten or deleted
    /// while `ShellExecuteW` / Windows UAC / NSIS is initializing.
    _verified_handle: Option<std::fs::File>,
}

impl UpdateBusyGuard {
    fn acquire() -> Result<Self, String> {
        UPDATE_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map(|_| Self {
                _verified_handle: None,
            })
            .map_err(|_| "An update download or installation is already in progress".to_string())
    }

    fn retain_verified_handle(&mut self, handle: std::fs::File) {
        self._verified_handle = Some(handle);
    }
}

impl Drop for UpdateBusyGuard {
    fn drop(&mut self) {
        self._verified_handle = None;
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
    pub can_auto_install: bool,
    pub checked_at: String,
    pub no_release_yet: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub stage: String, // "downloading" | "verifying" | "installing"
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub percent: Option<u8>,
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

fn validate_release_page_url(raw: Option<&str>) -> Option<String> {
    let trimmed = raw.map(str::trim).filter(|s| !s.is_empty())?;
    let parsed = validate_github_https_url(trimmed).ok()?;
    let serialized = parsed.as_str();
    if serialized.starts_with(OFFICIAL_REPO_PAGE_PREFIX) {
        Some(serialized.to_string())
    } else {
        None
    }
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
        if lower.contains("networkhelper-core") || lower.contains("networkhelper-service") {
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
            let candidates: Vec<&GitHubReleaseAsset> = assets
                .iter()
                .filter(|a| {
                    let l = a.name.to_ascii_lowercase();
                    is_desktop_installer(a) && l.ends_with(".dmg") && asset_matches_arch(&l, arch)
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

async fn read_bounded_utf8(resp: reqwest::Response, max_bytes: usize) -> Result<String, String> {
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
    String::from_utf8(buf).map_err(|e| format!("update response is not valid UTF-8: {}", e))
}

async fn fetch_latest_release(client: &reqwest::Client) -> Result<Option<GitHubRelease>, String> {
    let url = validate_github_https_url(LATEST_RELEASE_API_URL)?;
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
        return Err(format!("GitHub Releases returned HTTP {}", status));
    }
    let body = read_bounded_utf8(resp, MAX_API_RESPONSE_BYTES).await?;
    let rel: GitHubRelease =
        serde_json::from_str(&body).map_err(|e| format!("parse GitHub release JSON: {}", e))?;
    if rel.draft || rel.prerelease {
        return Ok(None);
    }
    Ok(Some(rel))
}

async fn fetch_asset_sha256(
    client: &reqwest::Client,
    release: &GitHubRelease,
    asset: &GitHubReleaseAsset,
    triple: Option<&str>,
) -> Option<String> {
    let sums_asset = select_checksum_asset(&release.assets, triple)?;
    let sums_url = validate_github_https_url(&sums_asset.browser_download_url).ok()?;
    let resp = tokio::time::timeout(
        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
        client.get(sums_url).send(),
    )
    .await
    .ok()?
    .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let text = read_bounded_utf8(resp, MAX_CHECKSUM_FILE_BYTES)
        .await
        .ok()?;
    parse_sha256sums_for_asset(&text, &asset.name, asset.label.as_deref())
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
    let sha256 = match selected {
        Some(asset) if update_available => {
            fetch_asset_sha256(&client, &release, asset, triple).await
        }
        _ => None,
    };
    let can_auto_install = update_available
        && selected
            .map(|a| a.size <= MAX_INSTALLER_BYTES)
            .unwrap_or(false)
        && sha256.as_deref().map(is_valid_sha256_hex).unwrap_or(false);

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
    use sha2::{Digest, Sha256};
    use std::ffi::OsStr;
    use std::fs::{File, OpenOptions};
    use std::io::Read;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle};
    use std::path::Path;
    use std::ptr::null;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND, HANDLE,
        INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileAttributesW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, INVALID_FILE_ATTRIBUTES, OPEN_EXISTING,
    };

    fn to_wide_null(s: &OsStr) -> Vec<u16> {
        s.encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn is_reparse_point_if_exists(path: &Path) -> Result<bool, String> {
        let wide = to_wide_null(path.as_os_str());
        let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
        if attrs == INVALID_FILE_ATTRIBUTES {
            let err = unsafe { GetLastError() };
            if err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND {
                return Ok(false);
            }
            return Err(format!(
                "GetFileAttributesW({}) failed with Win32 error {}",
                path.display(),
                err
            ));
        }
        Ok((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0)
    }

    pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
        for anc in path.ancestors() {
            if anc.parent().is_none() {
                break;
            }
            if is_reparse_point_if_exists(anc)? {
                return Err(format!(
                    "refusing reparse point / junction in update path chain: {}",
                    anc.display()
                ));
            }
        }
        Ok(())
    }

    pub fn verify_existing_safe_regular_file(path: &Path) -> Result<bool, String> {
        if is_reparse_point_if_exists(path)? {
            return Err(format!(
                "refusing reparse point update file {}",
                path.display()
            ));
        }
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(format!("stat {}: {}", path.display(), e)),
        };
        if meta.file_type().is_symlink() || !meta.is_file() {
            return Err(format!(
                "refusing symlink or non-regular file {}",
                path.display()
            ));
        }
        let wide = to_wide_null(path.as_os_str());
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_READ_ATTRIBUTES,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                null(),
                OPEN_EXISTING,
                FILE_FLAG_OPEN_REPARSE_POINT,
                0,
            )
        };
        if raw == 0 || raw == INVALID_HANDLE_VALUE {
            return Err(format!(
                "CreateFileW({}) failed: {}",
                path.display(),
                std::io::Error::last_os_error()
            ));
        }
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(raw, &mut info) };
        unsafe { CloseHandle(raw) };
        if ok == 0 {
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
                "refusing reparse or hardlinked update file {}",
                path.display()
            ));
        }
        Ok(true)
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

    pub fn set_private_dir_perms(dir: &Path) {
        crate::logging::harden_user_private_path(dir, true);
    }
}

#[cfg(unix)]
mod update_fs {
    use super::{ct_eq_bytes, MAX_INSTALLER_BYTES};
    use sha2::{Digest, Sha256};
    use std::ffi::CString;
    use std::fs::{File, OpenOptions};
    use std::io::Read;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::os::unix::io::AsRawFd;
    use std::path::Path;

    pub fn is_reparse_point_if_exists(path: &Path) -> Result<bool, String> {
        match std::fs::symlink_metadata(path) {
            Ok(meta) => Ok(meta.file_type().is_symlink()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("stat {}: {}", path.display(), e)),
        }
    }

    pub fn verify_no_reparse_ancestors(path: &Path) -> Result<(), String> {
        for anc in path.ancestors() {
            if anc.as_os_str().is_empty() {
                break;
            }
            match std::fs::symlink_metadata(anc) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        let allowed_macos_root_link =
                            cfg!(target_os = "macos") && meta.uid() == 0 && anc != path;
                        if !allowed_macos_root_link {
                            return Err(format!(
                                "refusing symlink in update path chain: {}",
                                anc.display()
                            ));
                        }
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(format!("stat ancestor {}: {}", anc.display(), e)),
            }
        }
        Ok(())
    }

    pub fn verify_existing_safe_regular_file(path: &Path) -> Result<bool, String> {
        let meta = match std::fs::symlink_metadata(path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
            Err(e) => return Err(format!("stat {}: {}", path.display(), e)),
        };
        if meta.file_type().is_symlink() || !meta.is_file() || meta.nlink() != 1 {
            return Err(format!(
                "refusing symlink or hardlinked update file {}",
                path.display()
            ));
        }
        Ok(true)
    }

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

    /// Applies `0700` permissions strictly via an `O_NOFOLLOW | O_DIRECTORY` descriptor (never follows symlinks).
    pub fn set_private_dir_perms(dir: &Path) {
        let Ok(cstr) = CString::new(dir.as_os_str().as_bytes()) else {
            return;
        };
        let fd = unsafe {
            libc::open(
                cstr.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return;
        }
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut st) } == 0 && (st.st_mode & libc::S_IFMT) == libc::S_IFDIR
        {
            unsafe {
                let _ = libc::fchmod(fd, 0o700);
            }
        }
        unsafe {
            libc::close(fd);
        }
    }
}

fn ensure_private_updates_dir(dir: &Path) -> Result<(), String> {
    reject_unsafe_path_prefix(dir)?;
    if !dir.is_absolute() || dir.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!(
            "refusing non-absolute or traversal updates directory: {}",
            dir.display()
        ));
    }

    #[cfg(target_os = "windows")]
    if crate::service_bridge::is_process_elevated() {
        return networkhelper_service_protocol::win_hardening::ensure_admin_private_dir(dir, true);
    }

    update_fs::verify_no_reparse_ancestors(dir)?;

    let mut cur = PathBuf::new();
    for comp in dir.components() {
        cur.push(comp);
        if cur.parent().is_none() {
            continue;
        }
        let mut created_now = false;
        match std::fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || update_fs::is_reparse_point_if_exists(&cur)? {
                    #[cfg(target_os = "macos")]
                    {
                        use std::os::unix::fs::MetadataExt;
                        if meta.uid() == 0
                            && cur != dir
                            && std::fs::metadata(&cur).map(|m| m.is_dir()).unwrap_or(false)
                        {
                            continue;
                        }
                    }
                    return Err(format!(
                        "refusing symlink/reparse component in updates directory: {}",
                        cur.display()
                    ));
                }
                if !meta.is_dir() {
                    return Err(format!("expected directory at {}", cur.display()));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&cur)
                    .map_err(|ce| format!("create dir {}: {}", cur.display(), ce))?;
                created_now = true;
            }
            Err(e) => return Err(format!("stat {}: {}", cur.display(), e)),
        }
        if created_now || cur == dir {
            update_fs::set_private_dir_perms(&cur);
        }
    }
    Ok(())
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

#[cfg(target_os = "windows")]
fn launch_verified_installer(
    verified_path: &Path,
    _updates_parent: &Path,
    silent: bool,
) -> Result<(bool, bool), String> {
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
    Ok((true, true))
}

#[cfg(target_os = "macos")]
fn launch_verified_installer(
    verified_path: &Path,
    _updates_parent: &Path,
    _silent: bool,
) -> Result<(bool, bool), String> {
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
    Ok((true, false))
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn resolve_linux_xdg_open_bin() -> &'static str {
    if Path::new("/usr/bin/xdg-open").is_file() {
        "/usr/bin/xdg-open"
    } else if Path::new("/bin/xdg-open").is_file() {
        "/bin/xdg-open"
    } else {
        "xdg-open"
    }
}

#[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
fn launch_verified_installer(
    _verified_path: &Path,
    updates_parent: &Path,
    _silent: bool,
) -> Result<(bool, bool), String> {
    use std::process::{Command, Stdio};
    // On Linux, safely reveal the verified installer in the user's file manager rather than
    // blindly executing downloaded package files.
    Command::new(resolve_linux_xdg_open_bin())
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
    Ok((true, false))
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
    let mut busy = UpdateBusyGuard::acquire()?;
    let current = current_app_version();
    let client = build_github_client()?;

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

    let expected_sha256 = fetch_asset_sha256(&client, &release, asset, triple)
        .await
        .ok_or_else(|| {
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

    // Offload blocking directory ACL hardening and exclusive `.part` file creation off Tokio workers.
    let dir_for_prep = dir.clone();
    let part_for_prep = part_path.clone();
    let initial_file = tokio::task::spawn_blocking(move || -> Result<std::fs::File, String> {
        ensure_private_updates_dir(&dir_for_prep)?;
        update_fs::create_new_part_file(&part_for_prep)
    })
    .await
    .map_err(|e| format!("prepare update directory task failed: {}", e))??;
    let mut file_opt = Some(initial_file);
    let expected_total = if asset.size > 0 {
        Some(asset.size)
    } else {
        None
    };
    emit_progress(app, "downloading", 0, expected_total);

    let mut renamed_to_final = false;
    let download_res: Result<(std::fs::File, String, u64), String> = async {
        let resp = tokio::time::timeout(
            Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
            client.get(download_url).send(),
        )
        .await
        .map_err(|_| "timed out starting installer download".to_string())?
        .map_err(|e| format!("failed to download installer: {}", e))?;

        if !resp.status().is_success() {
            return Err(format!(
                "installer download returned HTTP {}",
                resp.status().as_u16()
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

        while let Some(chunk_res) = tokio::time::timeout(
            Duration::from_secs(DOWNLOAD_CHUNK_TIMEOUT_SECS),
            stream.next(),
        )
        .await
        .map_err(|_| "installer download stalled (chunk timeout)".to_string())?
        {
            let chunk = chunk_res.map_err(|e| format!("error reading installer stream: {}", e))?;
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
                // Re-open `final_path` strictly read-locked (`FILE_SHARE_READ` only on Windows,
                // `O_NOFOLLOW` on Unix), verify handle metadata (`nNumberOfLinks == 1`, non-reparse),
                // and re-hash directly from that open handle to eliminate post-rename TOCTOU.
                let res =
                    update_fs::open_and_verify_final_installer(&final_for_fin, &expected_for_fin);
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

    let (verified_handle, actual_sha256, downloaded_bytes) = match download_res {
        Ok(ok) => ok,
        Err(err) => {
            drop(file_opt);
            let part_for_clean = part_path.clone();
            let final_for_clean = final_path.clone();
            let _ = tokio::task::spawn_blocking(move || {
                cleanup_failed_update_artifact(&part_for_clean, &final_for_clean, renamed_to_final);
            })
            .await;
            warn!(
                error = %err,
                renamed_to_final,
                "Update download/verification failed; cleaned up unverified artifact"
            );
            return Err(err);
        }
    };

    emit_progress(app, "installing", downloaded_bytes, Some(downloaded_bytes));
    // Keep `verified_handle` open (blocking writes & deletes on Windows) across installer launch
    // AND, when Desktop is exiting to run the installer, retain it inside `exit_guard` until exit!
    // Offload blocking `ShellExecuteW` / launcher spawn to Tokio's blocking pool.
    let final_for_launch = final_path.clone();
    let dir_for_launch = dir.clone();
    let (launched, should_exit) = tokio::task::spawn_blocking(move || {
        launch_verified_installer(&final_for_launch, &dir_for_launch, silent)
    })
    .await
    .map_err(|e| format!("installer launch task failed: {}", e))??;

    info!(
        repo = OFFICIAL_GITHUB_REPO,
        version = %latest,
        asset = %sanitized_name,
        sha256 = %actual_sha256,
        should_exit,
        "Verified update installer launched"
    );

    let exit_guard = if should_exit {
        busy.retain_verified_handle(verified_handle);
        Some(busy)
    } else {
        drop(verified_handle);
        None
    };
    Ok((
        UpdateInstallResult {
            version: latest,
            asset_name: sanitized_name,
            sha256: actual_sha256,
            installer_path: final_path.to_string_lossy().to_string(),
            launched,
            should_exit,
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
}
