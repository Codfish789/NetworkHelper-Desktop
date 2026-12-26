use crate::manifest::{
    atomic_copy_binary, compute_file_sha256, is_safe_uninstall_file, load_manifest,
    open_verified_readonly, save_manifest, ServiceManifest,
};
use crate::security::ensure_secure_dir;
use crate::supervisor::CoreSupervisor;
use networkhelper_service_protocol::{default_service_state_dir, CoreUpgradeResult};
use ring::signature::{UnparsedPublicKey, ED25519};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::future::Future;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tracing::{error, info, warn};
use url::{Host, Url};

/// Compile-time pinned 32-byte Ed25519 release-signing public key (64-char hex or standard base64).
/// Privileged Service-mode Core hot-updates are strictly FAIL-CLOSED when this key is absent.
pub const PINNED_UPDATE_PUBKEY: Option<&str> = option_env!("NH_UPDATE_PUBKEY");

pub const OFFICIAL_CORE_GITHUB_REPO: &str = "Codfish789/NetworkHelper-Core";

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
const MAX_CORE_BINARY_BYTES: u64 = 200 * 1024 * 1024;
const API_REQUEST_TIMEOUT_SECS: u64 = 20;
const DOWNLOAD_CHUNK_TIMEOUT_SECS: u64 = 45;
const HEALTHZ_WAIT_TIMEOUT: Duration = Duration::from_secs(12);

static STAGE_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Deserialize)]
struct GitHubRelease {
    tag_name: String,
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
    size: u64,
    browser_download_url: String,
}

pub fn configured_update_pubkey() -> Option<&'static str> {
    PINNED_UPDATE_PUBKEY
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

/// Validates an optional SemVer string matching `^\d+\.\d+\.\d+([-.][A-Za-z0-9.]+)?$`
/// (after stripping an optional leading `v` or `V`) and returns the normalized version without `v`.
pub fn validate_expected_version(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    if stripped.is_empty() || stripped.len() > 64 {
        return Err("expectedVersion must be 1..64 characters".into());
    }
    if stripped.contains("..") {
        return Err("expectedVersion contains forbidden '..' sequence".into());
    }
    let (core_part, suffix_opt) = match stripped.find('-') {
        Some(idx) => (&stripped[..idx], Some(&stripped[idx..])),
        None => (stripped, None),
    };
    let mut parts = core_part.split('.');
    let major = parts
        .next()
        .ok_or_else(|| format!("invalid expectedVersion '{}': missing major", raw))?;
    let minor = parts
        .next()
        .ok_or_else(|| format!("invalid expectedVersion '{}': missing minor", raw))?;
    let patch = parts
        .next()
        .ok_or_else(|| format!("invalid expectedVersion '{}': missing patch", raw))?;
    if major.is_empty()
        || minor.is_empty()
        || patch.is_empty()
        || !major.bytes().all(|b| b.is_ascii_digit())
        || !minor.bytes().all(|b| b.is_ascii_digit())
        || !patch.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(format!(
            "invalid expectedVersion '{}': expected semver X.Y.Z",
            raw
        ));
    }

    // Handle optional dotted suffix after X.Y.Z when no '-' was present.
    let trailing_dots: Vec<&str> = parts.collect();
    if !trailing_dots.is_empty() {
        for seg in &trailing_dots {
            if seg.is_empty() || !seg.bytes().all(|b| b.is_ascii_alphanumeric()) {
                return Err(format!(
                    "invalid expectedVersion '{}': malformed dotted suffix",
                    raw
                ));
            }
        }
    }

    if let Some(suffix) = suffix_opt {
        let rest = &suffix[1..]; // skip leading '-'
        if rest.is_empty()
            || rest.starts_with('.')
            || rest.ends_with('.')
            || !rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.')
        {
            return Err(format!(
                "invalid expectedVersion '{}': malformed prerelease suffix",
                raw
            ));
        }
    }

    Ok(stripped.to_string())
}

pub fn is_allowed_github_host(host: &str) -> bool {
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    ALLOWED_GITHUB_HOSTS.iter().any(|allowed| *allowed == lower)
}

/// Strictly validates HTTPS-only GitHub Release URLs against the hardcoded host allowlist.
pub fn validate_github_https_url(raw: &str) -> Result<Url, String> {
    let parsed = Url::parse(raw.trim()).map_err(|e| format!("invalid release URL: {}", e))?;
    if parsed.scheme() != "https" {
        return Err(format!(
            "refusing non-HTTPS release URL scheme '{}'",
            parsed.scheme()
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("refusing release URL with embedded credentials".into());
    }
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(format!("refusing non-443 port {} on release URL", port));
        }
    }
    match parsed.host() {
        Some(Host::Domain(domain)) if is_allowed_github_host(domain) => Ok(parsed),
        Some(Host::Domain(domain)) => Err(format!(
            "refusing non-allowlisted release host '{}'",
            domain
        )),
        Some(Host::Ipv4(_)) | Some(Host::Ipv6(_)) => {
            Err("refusing IP-literal host in release URL".into())
        }
        None => Err("release URL missing host".into()),
    }
}

pub fn core_asset_name_for(os: &str, arch: &str) -> Result<&'static str, String> {
    match (os, arch) {
        ("windows", "x86_64") => Ok("networkhelper-core-windows-amd64.exe"),
        ("windows", "aarch64") => Ok("networkhelper-core-windows-arm64.exe"),
        ("linux", "x86_64") => Ok("networkhelper-core-linux-amd64"),
        ("linux", "aarch64") => Ok("networkhelper-core-linux-arm64"),
        ("macos", "x86_64") => Ok("networkhelper-core-darwin-amd64"),
        ("macos", "aarch64") => Ok("networkhelper-core-darwin-arm64"),
        _ => Err(format!("unsupported platform {}/{}", os, arch)),
    }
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

/// Fail-closed Ed25519 signature verification over raw `SHA256SUMS.txt` bytes.
pub fn verify_sha256sums_signature(
    sums_bytes: &[u8],
    sig_text: &str,
    pubkey_opt: Option<&str>,
) -> Result<(), String> {
    let pubkey_text = pubkey_opt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            "This build lacks a pinned release signing key (NH_UPDATE_PUBKEY); privileged Core upgrade is disabled. Please update NetworkHelper Desktop instead.".to_string()
        })?;
    let pk = decode_fixed_hex_or_base64::<32>(pubkey_text)
        .map_err(|e| format!("invalid pinned Ed25519 release public key: {}", e))?;
    let sig = decode_fixed_hex_or_base64::<64>(sig_text)
        .map_err(|e| format!("invalid Ed25519 signature in SHA256SUMS.txt.sig: {}", e))?;
    UnparsedPublicKey::new(&ED25519, &pk)
        .verify(sums_bytes, &sig)
        .map_err(|_| "Ed25519 signature verification failed for SHA256SUMS.txt".to_string())
}

pub fn is_valid_sha256_hex(raw: &str) -> bool {
    raw.len() == 64 && raw.bytes().all(|b| b.is_ascii_hexdigit())
}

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

/// Parses `SHA256SUMS.txt` and returns the unambiguous lowercase 64-hex SHA-256 digest for `asset_name`.
pub fn parse_sha256sums_for_asset(sums_text: &str, asset_name: &str) -> Result<String, String> {
    let mut matches: Vec<String> = Vec::new();
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some(ws) = trimmed.bytes().position(|b| b.is_ascii_whitespace()) else {
            continue;
        };
        let hash = &trimmed[..ws];
        if !is_valid_sha256_hex(hash) {
            continue;
        }
        let rest = trimmed[ws..].trim_start();
        let rest = rest.strip_prefix('*').unwrap_or(rest);
        let rest = rest.strip_prefix("./").unwrap_or(rest).trim();
        if rest == asset_name {
            matches.push(hash.to_ascii_lowercase());
        }
    }
    matches.sort_unstable();
    matches.dedup();
    match matches.len() {
        1 => Ok(matches.remove(0)),
        0 => Err(format!(
            "SHA256SUMS.txt does not contain an entry for '{}'",
            asset_name
        )),
        _ => Err(format!(
            "SHA256SUMS.txt contains conflicting SHA-256 entries for '{}'",
            asset_name
        )),
    }
}

/// Validates the native executable file header magic bytes for `os`.
pub fn validate_executable_magic(header: &[u8], os: &str) -> Result<(), String> {
    match os {
        "windows" => {
            if header.len() >= 2 && &header[..2] == b"MZ" {
                Ok(())
            } else {
                Err("downloaded Core binary is not a valid Windows PE executable (missing MZ header)".into())
            }
        }
        "linux" => {
            if header.len() >= 4 && &header[..4] == b"\x7fELF" {
                Ok(())
            } else {
                Err("downloaded Core binary is not a valid Linux ELF executable".into())
            }
        }
        "macos" => {
            if header.len() >= 4 {
                let magic: [u8; 4] = [header[0], header[1], header[2], header[3]];
                let valid = matches!(
                    magic,
                    [0xFE, 0xED, 0xFA, 0xCE]
                        | [0xCE, 0xFA, 0xED, 0xFE]
                        | [0xFE, 0xED, 0xFA, 0xCF]
                        | [0xCF, 0xFA, 0xED, 0xFE]
                        | [0xCA, 0xFE, 0xBA, 0xBE]
                        | [0xBE, 0xBA, 0xFE, 0xCA]
                        | [0xCA, 0xFE, 0xBA, 0xBF]
                        | [0xBF, 0xBA, 0xFE, 0xCA]
                );
                if valid {
                    return Ok(());
                }
            }
            Err("downloaded Core binary is not a valid macOS Mach-O executable".into())
        }
        other => Err(format!(
            "unsupported platform '{}' for executable validation",
            other
        )),
    }
}

/// Verifies constant-time SHA-256 AND native executable header magic on a single opened handle.
pub fn verify_staged_binary(
    path: &Path,
    expected_sha256: &str,
    os: &str,
) -> Result<String, String> {
    let expected = expected_sha256.trim().to_ascii_lowercase();
    if !is_valid_sha256_hex(&expected) {
        return Err("expected SHA-256 digest is malformed".into());
    }
    let mut file = open_verified_readonly(path)
        .map_err(|e| format!("open staged Core binary {}: {}", path.display(), e))?;
    let mut header = [0u8; 4];
    let mut header_len = 0usize;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;

    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("read staged Core binary: {}", e))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > MAX_CORE_BINARY_BYTES {
            return Err("staged Core binary exceeds 200 MiB size cap".into());
        }
        if header_len < 4 {
            let take = (4 - header_len).min(n);
            header[header_len..header_len + take].copy_from_slice(&buf[..take]);
            header_len += take;
        }
        hasher.update(&buf[..n]);
    }

    validate_executable_magic(&header[..header_len], os)?;
    let actual = hex::encode(hasher.finalize());
    if !ct_eq_bytes(actual.as_bytes(), expected.as_bytes()) {
        return Err(format!(
            "SHA-256 mismatch for staged Core binary: expected {}, got {}",
            expected, actual
        ));
    }
    Ok(actual)
}

fn build_github_client() -> Result<reqwest::Client, String> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_REDIRECT_HOPS {
            return attempt.error("Core upgrade exceeded maximum redirect hops");
        }
        if let Err(reason) = validate_github_https_url(attempt.url().as_str()) {
            return attempt.error(reason);
        }
        attempt.follow()
    });

    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .redirect(redirect_policy)
        .no_proxy()
        .user_agent(format!(
            "NetworkHelper-Service/{}",
            env!("CARGO_PKG_VERSION")
        ))
        .build()
        .map_err(|e| format!("failed to initialize Core updater HTTP client: {}", e))
}

async fn read_bounded_response(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    while let Some(chunk) =
        tokio::time::timeout(Duration::from_secs(API_REQUEST_TIMEOUT_SECS), resp.chunk())
            .await
            .map_err(|_| "timed out reading GitHub Release response".to_string())?
            .map_err(|e| format!("failed reading GitHub Release response: {}", e))?
    {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!(
                "GitHub Release response exceeded {} byte limit",
                max_bytes
            ));
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

fn create_exclusive_staging_file(
    staging_dir: &Path,
    label: &str,
) -> Result<(PathBuf, std::fs::File), String> {
    ensure_secure_dir(staging_dir, true)?;
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    for _ in 0..8 {
        let seq = STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = staging_dir.join(format!(
            ".{}.{}.{}.{}.part",
            label,
            std::process::id(),
            nanos,
            seq
        ));
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&path) {
            Ok(file) => return Ok((path, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("create staging file {}: {}", path.display(), e)),
        }
    }
    Err("failed to allocate unique staging file".into())
}

async fn download_to_staging(
    client: &reqwest::Client,
    url_str: &str,
    staging_dir: &Path,
    expected_sha256: &str,
    os: &str,
) -> Result<(PathBuf, String), String> {
    let url = validate_github_https_url(url_str)?;
    let mut resp = tokio::time::timeout(
        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
        client
            .get(url)
            .header("Accept", "application/octet-stream")
            .send(),
    )
    .await
    .map_err(|_| "timed out starting Core binary download".to_string())?
    .map_err(|e| format!("failed downloading Core binary: {}", e))?;

    let status = resp.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!(
            "GitHub Releases returned HTTP {} downloading Core binary",
            status
        ));
    }
    if let Some(cl) = resp.content_length() {
        if cl > MAX_CORE_BINARY_BYTES {
            return Err("Core release binary exceeds 200 MiB size cap".into());
        }
    }

    let (staged_path, mut file) = create_exclusive_staging_file(staging_dir, "core-upgrade")?;
    let download_res: Result<(), String> = async {
        let mut total: u64 = 0;
        while let Some(chunk) = tokio::time::timeout(
            Duration::from_secs(DOWNLOAD_CHUNK_TIMEOUT_SECS),
            resp.chunk(),
        )
        .await
        .map_err(|_| "timed out streaming Core binary download".to_string())?
        .map_err(|e| format!("failed streaming Core binary: {}", e))?
        {
            total = total.saturating_add(chunk.len() as u64);
            if total > MAX_CORE_BINARY_BYTES {
                return Err("Core binary download exceeded 200 MiB size cap".into());
            }
            file.write_all(&chunk)
                .map_err(|e| format!("write staged Core binary: {}", e))?;
        }
        file.sync_all()
            .map_err(|e| format!("sync staged Core binary: {}", e))?;
        Ok(())
    }
    .await;
    drop(file);

    if let Err(err) = download_res {
        let _ = remove_safe_file(&staged_path);
        return Err(err);
    }

    let staged_clone = staged_path.clone();
    let expected_owned = expected_sha256.to_string();
    let os_owned = os.to_string();
    let verified_res = tokio::task::spawn_blocking(move || {
        verify_staged_binary(&staged_clone, &expected_owned, &os_owned)
    })
    .await
    .map_err(|e| format!("verify staged binary task failed: {}", e))?;

    match verified_res {
        Ok(actual_sha256) => Ok((staged_path, actual_sha256)),
        Err(err) => {
            let _ = remove_safe_file(&staged_path);
            Err(err)
        }
    }
}

fn remove_safe_file(path: &Path) -> Result<(), std::io::Error> {
    if is_safe_uninstall_file(path) {
        std::fs::remove_file(path)?;
    }
    Ok(())
}

fn backup_binary_path(core_binary: &Path) -> PathBuf {
    let parent = core_binary.parent().unwrap_or_else(|| Path::new("."));
    let name = if cfg!(target_os = "windows") {
        "networkhelper-core.prev.exe"
    } else {
        "networkhelper-core.prev"
    };
    parent.join(name)
}

pub(crate) struct SwapContext<'a> {
    pub manifest_file: &'a Path,
    pub trusted_bin_dir: &'a Path,
    pub staged_binary: &'a Path,
    pub new_sha256: &'a str,
    pub previous_version: Option<String>,
    pub installed_version: String,
}

/// Core atomic swap + health-checked automatic rollback engine.
/// Accepts injectable lifecycle closures so unit tests can exercise real filesystem atomic swap,
/// manifest persistence, failed health checks, and full rollback deterministically.
pub(crate) async fn swap_manifest_binary_with_rollback<
    FStop,
    FStopFut,
    FStart,
    FStartFut,
    FHealth,
    FHealthFut,
>(
    ctx: SwapContext<'_>,
    mut stop_core: FStop,
    mut start_core: FStart,
    mut verify_health: FHealth,
) -> Result<CoreUpgradeResult, String>
where
    FStop: FnMut() -> FStopFut,
    FStopFut: Future<Output = Result<(), String>>,
    FStart: FnMut() -> FStartFut,
    FStartFut: Future<Output = Result<(), String>>,
    FHealth: FnMut() -> FHealthFut,
    FHealthFut: Future<Output = Result<(), String>>,
{
    let SwapContext {
        manifest_file,
        trusted_bin_dir,
        staged_binary,
        new_sha256,
        previous_version,
        installed_version,
    } = ctx;
    let old_manifest: ServiceManifest = load_manifest(manifest_file)
        .map_err(|e| format!("load current service manifest: {}", e))?;
    let canon_dir = trusted_bin_dir
        .canonicalize()
        .map_err(|e| format!("resolve trusted install dir: {}", e))?;
    let canon_bin = old_manifest
        .core_binary
        .canonicalize()
        .map_err(|e| format!("resolve current core binary: {}", e))?;
    if !canon_bin.starts_with(&canon_dir) {
        return Err("manifest coreBinary escapes trusted install directory".into());
    }

    let prev_sha256 = old_manifest.core_sha256.clone();
    let prev_backup = backup_binary_path(&old_manifest.core_binary);

    // 1. Stop currently running Core cleanly.
    if let Err(err) = stop_core().await {
        warn!(error = %err, "Error while stopping Core before upgrade; proceeding cautiously");
    }

    // 2. Snapshot current Core binary into `.prev` backup before mutating canonical target.
    if let Err(err) = atomic_copy_binary(&old_manifest.core_binary, &prev_backup) {
        let _ = start_core().await;
        return Err(format!("backup current Core binary before swap: {}", err));
    }
    let backup_hash = compute_file_sha256(&prev_backup).ok();
    if let Some(ref bh) = backup_hash {
        if !ct_eq_bytes(
            bh.as_bytes(),
            prev_sha256.trim().to_ascii_lowercase().as_bytes(),
        ) {
            warn!(
                expected = %prev_sha256,
                backup = %bh,
                "Backed-up Core binary hash differed from manifest; preserving backup for rollback"
            );
        }
    }

    // 3. Atomically replace canonical Core binary and persist updated SHA-256 manifest.
    let swap_res: Result<(), String> = (|| {
        atomic_copy_binary(staged_binary, &old_manifest.core_binary)?;
        let mut next_manifest = old_manifest.clone();
        next_manifest.core_sha256 = new_sha256.to_string();
        save_manifest(manifest_file, &next_manifest)
            .map_err(|e| format!("save updated service manifest: {}", e))?;
        Ok(())
    })();

    if let Err(swap_err) = swap_res {
        error!(error = %swap_err, "Atomic Core binary swap failed; rolling back");
        let _ = atomic_copy_binary(&prev_backup, &old_manifest.core_binary);
        let _ = save_manifest(manifest_file, &old_manifest);
        let _ = start_core().await;
        let _ = remove_safe_file(&prev_backup);
        return Ok(CoreUpgradeResult {
            upgraded: false,
            previous_version: previous_version.clone(),
            installed_version: previous_version.unwrap_or_else(|| "previous".into()),
            core_sha256: prev_sha256,
            checksum_verified: true,
            signature_verified: true,
            rolled_back: true,
            message: format!(
                "Failed installing new Core binary ({}); automatically rolled back to previous Core.",
                swap_err
            ),
        });
    }

    // 4. Launch upgraded Core and verify live readiness via /api/v1/healthz.
    let start_and_health_res: Result<(), String> = match start_core().await {
        Ok(()) => verify_health().await,
        Err(e) => Err(format!("start upgraded Core failed: {}", e)),
    };

    if let Err(health_err) = start_and_health_res {
        error!(
            error = %health_err,
            version = %installed_version,
            "Upgraded Core failed startup/health check; initiating automatic rollback"
        );
        let _ = stop_core().await;
        if let Err(rb_copy_err) = atomic_copy_binary(&prev_backup, &old_manifest.core_binary) {
            error!(error = %rb_copy_err, "Rollback binary restore failed");
        }
        if let Err(rb_manifest_err) = save_manifest(manifest_file, &old_manifest) {
            error!(error = %rb_manifest_err, "Rollback manifest restore failed");
        }
        let restart_note = match start_core().await {
            Ok(()) => "previous Core restarted cleanly",
            Err(re) => {
                error!(error = %re, "Restarting previous Core after rollback failed");
                "previous Core files restored (restart requires attention)"
            }
        };
        let _ = remove_safe_file(&prev_backup);
        return Ok(CoreUpgradeResult {
            upgraded: false,
            previous_version: previous_version.clone(),
            installed_version: previous_version.unwrap_or_else(|| "previous".into()),
            core_sha256: prev_sha256,
            checksum_verified: true,
            signature_verified: true,
            rolled_back: true,
            message: format!(
                "Upgraded Core v{} failed health verification ({}); automatically rolled back ({}).",
                installed_version, health_err, restart_note
            ),
        });
    }

    // 5. Cleanup `.prev` backup after new Core is verified healthy.
    let _ = remove_safe_file(&prev_backup);
    info!(
        version = %installed_version,
        sha256 = %new_sha256,
        "Verified Core hot-upgrade completed cleanly"
    );
    Ok(CoreUpgradeResult {
        upgraded: true,
        previous_version,
        installed_version: installed_version.clone(),
        core_sha256: new_sha256.to_string(),
        checksum_verified: true,
        signature_verified: true,
        rolled_back: false,
        message: format!(
            "Core engine upgraded to v{} (Ed25519 signature & SHA-256 verified).",
            installed_version
        ),
    })
}

/// Downloads, cryptographically verifies (Ed25519 + SHA-256 + executable magic), atomically swaps,
/// and health-checks a new official `NetworkHelper-Core` release inside `networkhelper-service`.
pub async fn upgrade_core(
    supervisor: &CoreSupervisor,
    expected_version: Option<String>,
) -> Result<CoreUpgradeResult, String> {
    // 1. Fail-closed check for compile-time pinned Ed25519 public key BEFORE any network I/O.
    let pubkey = configured_update_pubkey().ok_or_else(|| {
        "This NetworkHelper build lacks a pinned release signing key (NH_UPDATE_PUBKEY); privileged Core upgrade is disabled. Please update NetworkHelper Desktop instead.".to_string()
    })?;

    // 2. Validate optional expectedVersion strictly.
    let normalized_expected = match expected_version
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(validate_expected_version(raw)?),
        None => None,
    };

    let os = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let asset_name = core_asset_name_for(os, arch)?;

    let api_url = match normalized_expected {
        Some(ref ver) => format!(
            "https://api.github.com/repos/{}/releases/tags/v{}",
            OFFICIAL_CORE_GITHUB_REPO, ver
        ),
        None => format!(
            "https://api.github.com/repos/{}/releases/latest",
            OFFICIAL_CORE_GITHUB_REPO
        ),
    };
    let parsed_api = validate_github_https_url(&api_url)?;

    let client = build_github_client()?;

    // 3. Fetch official GitHub Release metadata.
    let rel_resp = tokio::time::timeout(
        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
        client
            .get(parsed_api)
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", "2022-11-28")
            .send(),
    )
    .await
    .map_err(|_| "timed out fetching NetworkHelper-Core release metadata".to_string())?
    .map_err(|e| format!("failed contacting GitHub Releases: {}", e))?;

    let rel_status = rel_resp.status().as_u16();
    if !(200..300).contains(&rel_status) {
        return Err(format!(
            "GitHub Releases returned HTTP {} fetching NetworkHelper-Core release",
            rel_status
        ));
    }
    let rel_bytes = read_bounded_response(rel_resp, MAX_API_RESPONSE_BYTES).await?;
    let release: GitHubRelease = serde_json::from_slice(&rel_bytes)
        .map_err(|e| format!("parse NetworkHelper-Core release JSON: {}", e))?;
    if release.draft || (release.prerelease && normalized_expected.is_none()) {
        return Err("resolved release is draft or prerelease".into());
    }
    let installed_version = validate_expected_version(&release.tag_name)?;
    if let Some(ref exp) = normalized_expected {
        if &installed_version != exp {
            return Err(format!(
                "release tag '{}' does not match requested version '{}'",
                installed_version, exp
            ));
        }
    }

    // 4. Select exact platform binary + SHA256SUMS.txt + SHA256SUMS.txt.sig.
    let bin_asset = release
        .assets
        .iter()
        .find(|a| a.name == asset_name)
        .ok_or_else(|| {
            format!(
                "Core release v{} is missing asset '{}'",
                installed_version, asset_name
            )
        })?;
    if bin_asset.size > MAX_CORE_BINARY_BYTES {
        return Err(format!(
            "Core release asset '{}' exceeds 200 MiB size cap",
            asset_name
        ));
    }
    let sums_asset = release
        .assets
        .iter()
        .find(|a| a.name == "SHA256SUMS.txt")
        .ok_or_else(|| {
            format!(
                "Core release v{} is missing mandatory SHA256SUMS.txt",
                installed_version
            )
        })?;
    let sig_asset = release
        .assets
        .iter()
        .find(|a| a.name == "SHA256SUMS.txt.sig")
        .ok_or_else(|| {
            format!(
                "Core release v{} is missing mandatory Ed25519 signature SHA256SUMS.txt.sig",
                installed_version
            )
        })?;

    // 5. Fetch & cryptographically verify SHA256SUMS.txt + SHA256SUMS.txt.sig (fail-closed!).
    let sums_url = validate_github_https_url(&sums_asset.browser_download_url)?;
    let sums_resp = tokio::time::timeout(
        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
        client.get(sums_url).send(),
    )
    .await
    .map_err(|_| "timed out downloading SHA256SUMS.txt".to_string())?
    .map_err(|e| format!("failed downloading SHA256SUMS.txt: {}", e))?;
    if !sums_resp.status().is_success() {
        return Err(format!(
            "GitHub Releases returned HTTP {} downloading SHA256SUMS.txt",
            sums_resp.status().as_u16()
        ));
    }
    let sums_bytes = read_bounded_response(sums_resp, MAX_CHECKSUM_FILE_BYTES).await?;

    let sig_url = validate_github_https_url(&sig_asset.browser_download_url)?;
    let sig_resp = tokio::time::timeout(
        Duration::from_secs(API_REQUEST_TIMEOUT_SECS),
        client.get(sig_url).send(),
    )
    .await
    .map_err(|_| "timed out downloading SHA256SUMS.txt.sig".to_string())?
    .map_err(|e| format!("failed downloading SHA256SUMS.txt.sig: {}", e))?;
    if !sig_resp.status().is_success() {
        return Err(format!(
            "GitHub Releases returned HTTP {} downloading SHA256SUMS.txt.sig",
            sig_resp.status().as_u16()
        ));
    }
    let sig_bytes = read_bounded_response(sig_resp, MAX_SIGNATURE_FILE_BYTES).await?;
    let sig_text = String::from_utf8(sig_bytes)
        .map_err(|e| format!("SHA256SUMS.txt.sig is not valid UTF-8: {}", e))?;

    verify_sha256sums_signature(&sums_bytes, &sig_text, Some(pubkey))?;

    let sums_text = String::from_utf8(sums_bytes)
        .map_err(|e| format!("SHA256SUMS.txt is not valid UTF-8: {}", e))?;
    let expected_sha256 = parse_sha256sums_for_asset(&sums_text, asset_name)?;

    // 6. Stream binary to admin-private staging directory and verify SHA-256 + executable header.
    let staging_dir = default_service_state_dir().join("staging");
    let (staged_path, verified_sha256) = download_to_staging(
        &client,
        &bin_asset.browser_download_url,
        &staging_dir,
        &expected_sha256,
        os,
    )
    .await?;

    // 7. Acquire supervisor action lock across stop -> backup -> atomic swap -> start -> health check -> rollback.
    let previous_version = supervisor.query_running_core_version().await;
    let _action_guard = supervisor.action_lock().lock().await;
    let swap_result = swap_manifest_binary_with_rollback(
        SwapContext {
            manifest_file: supervisor.manifest_file(),
            trusted_bin_dir: supervisor.trusted_bin_dir(),
            staged_binary: &staged_path,
            new_sha256: &verified_sha256,
            previous_version,
            installed_version,
        },
        || async {
            supervisor
                .stop_core_serialized()
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        },
        || async {
            supervisor
                .start_core_serialized(false)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string())
        },
        || async { supervisor.wait_core_healthz(HEALTHZ_WAIT_TIMEOUT).await },
    )
    .await;

    let _ = remove_safe_file(&staged_path);
    swap_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{Ed25519KeyPair, KeyPair};
    use std::sync::atomic::AtomicUsize;
    use std::sync::Arc;

    struct CleanupDir(PathBuf);
    impl Drop for CleanupDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn test_base_dir(tag: &str) -> PathBuf {
        let seq = STAGE_SEQ.fetch_add(1, Ordering::Relaxed);
        #[cfg(target_os = "windows")]
        let base = if crate::security::win::is_process_elevated() {
            networkhelper_service_protocol::windows_program_data_dir()
        } else {
            std::env::temp_dir()
        };
        #[cfg(not(target_os = "windows"))]
        let base = std::env::temp_dir();

        let dir = base.join(format!(
            "NetworkHelper-CoreUpdaterTest-{}-{}-{}",
            tag,
            std::process::id(),
            seq
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn ed25519_signature_verification_accepts_valid_and_rejects_tampered_or_missing_pubkey() {
        let rng = SystemRandom::new();
        let pkcs8 = Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let keypair = Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let pub_hex = hex::encode(keypair.public_key().as_ref());

        let manifest = format!("{}  networkhelper-core-windows-amd64.exe\n", "a".repeat(64));
        let sig = keypair.sign(manifest.as_bytes());
        let sig_hex = hex::encode(sig.as_ref());

        // Valid signature passes.
        assert!(verify_sha256sums_signature(manifest.as_bytes(), &sig_hex, Some(&pub_hex)).is_ok());

        // Missing or empty pubkey fails closed!
        let missing_err =
            verify_sha256sums_signature(manifest.as_bytes(), &sig_hex, None).unwrap_err();
        assert!(missing_err.contains("NH_UPDATE_PUBKEY"));
        assert!(verify_sha256sums_signature(manifest.as_bytes(), &sig_hex, Some("   ")).is_err());

        // Tampered manifest fails!
        let tampered_manifest =
            format!("{}  networkhelper-core-windows-amd64.exe\n", "b".repeat(64));
        assert!(verify_sha256sums_signature(
            tampered_manifest.as_bytes(),
            &sig_hex,
            Some(&pub_hex)
        )
        .is_err());

        // Tampered signature byte fails!
        let mut bad_sig = sig.as_ref().to_vec();
        bad_sig[0] ^= 0xff;
        assert!(verify_sha256sums_signature(
            manifest.as_bytes(),
            &hex::encode(bad_sig),
            Some(&pub_hex)
        )
        .is_err());
    }

    #[test]
    fn host_allowlist_and_version_validation_enforce_strict_bounds() {
        // Allowed hosts
        assert!(validate_github_https_url(
            "https://api.github.com/repos/Codfish789/NetworkHelper-Core/releases/latest"
        )
        .is_ok());
        assert!(validate_github_https_url(
            "https://github.com/Codfish789/NetworkHelper-Core/releases/download/v1.9.0/SHA256SUMS.txt"
        )
        .is_ok());
        assert!(validate_github_https_url("https://objects.githubusercontent.com/abc").is_ok());
        assert!(
            validate_github_https_url("https://release-assets.githubusercontent.com/abc").is_ok()
        );

        // Disallowed hosts, schemes, ports, credentials, IP literals
        for bad in [
            "http://api.github.com/repos/Codfish789/NetworkHelper-Core/releases/latest",
            "https://evil.example.com/SHA256SUMS.txt",
            "https://github.com.evil.com/x",
            "https://140.82.121.4/x",
            "https://api.github.com:8443/x",
            "https://user:pass@github.com/x",
            "file:///etc/passwd",
        ] {
            assert!(
                validate_github_https_url(bad).is_err(),
                "must reject URL '{}'",
                bad
            );
        }

        // SemVer validation
        assert_eq!(validate_expected_version("1.9.0").unwrap(), "1.9.0");
        assert_eq!(validate_expected_version("v1.9.1").unwrap(), "1.9.1");
        assert_eq!(
            validate_expected_version("v2.0.0-rc.1").unwrap(),
            "2.0.0-rc.1"
        );
        for bad_ver in [
            "",
            "latest",
            "1.9",
            "1.9.0/../../evil",
            "1.9.0?foo=1",
            "1.9.0#frag",
            "1.9.0..1",
            "1.9.0-rc.",
            "1.9.0;rm -rf /",
        ] {
            assert!(
                validate_expected_version(bad_ver).is_err(),
                "must reject expectedVersion '{}'",
                bad_ver
            );
        }
    }

    #[test]
    fn executable_magic_and_sha256_verification_reject_mismatches_and_non_binaries() {
        assert!(validate_executable_magic(b"MZ\x90\x00", "windows").is_ok());
        assert!(validate_executable_magic(b"#!/bin/sh", "windows").is_err());
        assert!(validate_executable_magic(b"\x7fELF", "linux").is_ok());
        assert!(validate_executable_magic(b"MZ\x90\x00", "linux").is_err());
        assert!(validate_executable_magic(&[0xCF, 0xFA, 0xED, 0xFE], "macos").is_ok());
        assert!(validate_executable_magic(&[0xCA, 0xFE, 0xBA, 0xBE], "macos").is_ok());
        assert!(validate_executable_magic(b"<html>", "macos").is_err());

        // SHA256SUMS parsing
        let h1 = "1".repeat(64);
        let h2 = "2".repeat(64);
        let sums = format!(
            "{}  networkhelper-core-linux-amd64\n{} *./networkhelper-core-windows-amd64.exe\n",
            h1, h2
        );
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "networkhelper-core-linux-amd64").unwrap(),
            h1
        );
        assert_eq!(
            parse_sha256sums_for_asset(&sums, "networkhelper-core-windows-amd64.exe").unwrap(),
            h2
        );
        assert!(parse_sha256sums_for_asset(&sums, "missing-bin").is_err());
        let dup_conflict = format!("{}  bin\n{}  bin\n", h1, h2);
        assert!(parse_sha256sums_for_asset(&dup_conflict, "bin").is_err());

        // Staged file SHA-256 mismatch & wrong magic rejected
        let root = test_base_dir("verify-staged");
        let _cleanup = CleanupDir(root.clone());
        let good_bin = root.join("good.bin");
        let payload = if cfg!(target_os = "windows") {
            b"MZ\x90\x00fake-pe-payload".as_slice()
        } else if cfg!(target_os = "macos") {
            &[0xCF, 0xFA, 0xED, 0xFE, 0x01, 0x02]
        } else {
            b"\x7fELFfake-elf-payload".as_slice()
        };
        std::fs::write(&good_bin, payload).unwrap();
        let digest = compute_file_sha256(&good_bin).unwrap();
        assert_eq!(
            verify_staged_binary(&good_bin, &digest, std::env::consts::OS).unwrap(),
            digest
        );
        assert!(verify_staged_binary(&good_bin, &"0".repeat(64), std::env::consts::OS).is_err());

        let text_file = root.join("not-a-bin.txt");
        std::fs::write(&text_file, b"plain html error page").unwrap();
        let text_digest = compute_file_sha256(&text_file).unwrap();
        assert!(verify_staged_binary(&text_file, &text_digest, std::env::consts::OS).is_err());
    }

    #[tokio::test]
    async fn atomic_swap_upgrades_cleanly_and_rolls_back_on_failed_health_check() {
        let root = test_base_dir("swap-rollback");
        let _cleanup = CleanupDir(root.clone());
        let bin_dir = root.join("bin");
        let state_dir = root.join("service");
        let data_dir = root.join("data");
        ensure_secure_dir(&bin_dir, false).unwrap();
        ensure_secure_dir(&state_dir, true).unwrap();
        ensure_secure_dir(&data_dir, true).unwrap();

        let core_name = if cfg!(target_os = "windows") {
            "networkhelper-core.exe"
        } else {
            "networkhelper-core"
        };
        let core_path = bin_dir.join(core_name);
        let old_bytes = b"MZ\x90\x00old-core-v1.8.0";
        let new_bytes = b"MZ\x90\x00new-core-v1.9.0";
        std::fs::write(&core_path, old_bytes).unwrap();
        let old_sha = compute_file_sha256(&core_path).unwrap();

        let manifest_file = state_dir.join("service-manifest.json");
        let old_manifest = ServiceManifest {
            core_binary: core_path.clone(),
            core_sha256: old_sha.clone(),
            data_dir: data_dir.clone(),
            control_listen: "127.0.0.1:35566".into(),
            control_ipc: None,
            allowed_client_sid: None,
            allowed_client_uid: None,
        };
        save_manifest(&manifest_file, &old_manifest).unwrap();

        let staged_bad = state_dir.join("staged-bad.part");
        std::fs::write(&staged_bad, new_bytes).unwrap();
        let new_sha = compute_file_sha256(&staged_bad).unwrap();

        // 1. Failed health check MUST automatically roll back binary AND manifest and restart old Core!
        let stops = Arc::new(AtomicUsize::new(0));
        let starts = Arc::new(AtomicUsize::new(0));
        let stops_c = Arc::clone(&stops);
        let starts_c = Arc::clone(&starts);

        let rb_res = swap_manifest_binary_with_rollback(
            SwapContext {
                manifest_file: &manifest_file,
                trusted_bin_dir: &bin_dir,
                staged_binary: &staged_bad,
                new_sha256: &new_sha,
                previous_version: Some("1.8.0".into()),
                installed_version: "1.9.0".into(),
            },
            move || {
                let s = Arc::clone(&stops_c);
                async move {
                    s.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
            },
            move || {
                let s = Arc::clone(&starts_c);
                async move {
                    s.fetch_add(1, Ordering::SeqCst);
                    Ok(())
                }
            },
            || async { Err("simulated /api/v1/healthz timeout".to_string()) },
        )
        .await
        .expect("rollback returns structured CoreUpgradeResult");

        assert!(!rb_res.upgraded);
        assert!(rb_res.rolled_back);
        assert_eq!(rb_res.core_sha256, old_sha);
        assert_eq!(rb_res.installed_version, "1.8.0");
        assert!(rb_res.message.contains("rolled back"));
        assert_eq!(stops.load(Ordering::SeqCst), 2);
        assert_eq!(starts.load(Ordering::SeqCst), 2);
        assert_eq!(std::fs::read(&core_path).unwrap(), old_bytes);
        let reloaded_after_rb = load_manifest(&manifest_file).unwrap();
        assert_eq!(reloaded_after_rb.core_sha256, old_sha);
        assert!(
            !backup_binary_path(&core_path).exists(),
            ".prev backup must be cleaned up after rollback"
        );

        // 2. Healthy startup commits new binary + new manifest SHA-256 and cleans up `.prev`.
        let ok_res = swap_manifest_binary_with_rollback(
            SwapContext {
                manifest_file: &manifest_file,
                trusted_bin_dir: &bin_dir,
                staged_binary: &staged_bad,
                new_sha256: &new_sha,
                previous_version: Some("1.8.0".into()),
                installed_version: "1.9.0".into(),
            },
            || async { Ok(()) },
            || async { Ok(()) },
            || async { Ok(()) },
        )
        .await
        .expect("healthy upgrade succeeds");

        assert!(ok_res.upgraded);
        assert!(!ok_res.rolled_back);
        assert!(ok_res.checksum_verified);
        assert!(ok_res.signature_verified);
        assert_eq!(ok_res.installed_version, "1.9.0");
        assert_eq!(ok_res.core_sha256, new_sha);
        assert_eq!(std::fs::read(&core_path).unwrap(), new_bytes);
        let reloaded_after_ok = load_manifest(&manifest_file).unwrap();
        assert_eq!(reloaded_after_ok.core_sha256, new_sha);
        assert!(
            !backup_binary_path(&core_path).exists(),
            ".prev backup must be cleaned up after successful upgrade"
        );
    }

    #[test]
    fn core_upgrade_request_rejects_client_supplied_urls_or_binary_paths() {
        use networkhelper_service_protocol::CoreUpgradeRequest;

        let ok: CoreUpgradeRequest =
            serde_json::from_str(r#"{"expectedVersion":"1.9.1"}"#).unwrap();
        assert_eq!(ok.expected_version.as_deref(), Some("1.9.1"));
        let empty: CoreUpgradeRequest = serde_json::from_str(r#"{}"#).unwrap();
        assert_eq!(empty.expected_version, None);
        assert!(serde_json::from_str::<CoreUpgradeRequest>(
            r#"{"expectedVersion":"1.9.1","url":"https://evil.example/core.exe"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<CoreUpgradeRequest>(
            r#"{"binaryPath":"C:\\evil\\core.exe"}"#
        )
        .is_err());
    }
}
