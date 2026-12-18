#!/usr/bin/env node
/**
 * Stages both `networkhelper-service` and `networkhelper-core` sidecar binaries
 * into `src-tauri/binaries/<name>-<target-triple>[.exe]` so Tauri installers
 * are completely self-contained.
 *
 * Usage:
 *   node scripts/stage-sidecars.mjs [--target <triple>] [--core-bin <path>]
 *                                   [--core-dir <path>] [--core-release <tag|latest>]
 *                                   [--allow-latest-fallback] [--skip-service-build]
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const binariesDir = path.join(rootDir, "src-tauri", "binaries");

const CORE_REPO = process.env.NETWORKHELPER_CORE_REPO || "Codfish789/NetworkHelper-Core";
const CORE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FETCH_TIMEOUT_MS = 60_000;
const MAX_REDIRECT_HOPS = 5;
export const ALLOWED_GITHUB_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "api.github.com",
]);

if (!CORE_REPO_RE.test(CORE_REPO) || CORE_REPO.includes("..")) {
  throw new Error(
    `Invalid NETWORKHELPER_CORE_REPO '${CORE_REPO}': expected 'owner/repo' with alphanumeric, '.', '_', or '-' characters only`
  );
}

function parseArgs(argv) {
  const opts = {
    target: "",
    coreBin: process.env.NETWORKHELPER_CORE_BIN || "",
    coreDir: process.env.NETWORKHELPER_CORE_DIR || "",
    coreRelease: process.env.NETWORKHELPER_CORE_RELEASE || "",
    allowLatestFallback: false,
    skipServiceBuild: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--target" && argv[i + 1]) opts.target = argv[++i];
    else if (a === "--core-bin" && argv[i + 1]) opts.coreBin = argv[++i];
    else if (a === "--core-dir" && argv[i + 1]) opts.coreDir = argv[++i];
    else if (a === "--core-release" && argv[i + 1]) opts.coreRelease = argv[++i];
    else if (a === "--allow-latest-fallback") opts.allowLatestFallback = true;
    else if (a === "--skip-service-build") opts.skipServiceBuild = true;
    else if (a === "--help" || a === "-h") {
      console.log(
        "Usage: node scripts/stage-sidecars.mjs [--target <triple>] [--core-bin <path>] [--core-dir <path>] [--core-release <tag|latest>] [--allow-latest-fallback] [--skip-service-build]"
      );
      process.exit(0);
    }
  }
  return opts;
}

function detectHostTriple() {
  try {
    const out = execFileSync("rustc", ["-vV"], { encoding: "utf8" });
    const m = out.match(/^host:\s*(\S+)/m);
    if (m) return m[1];
  } catch {
    // Fallback to Node platform/arch mapping
  }
  const p = process.platform;
  const a = process.arch;
  if (p === "win32" && a === "x64") return "x86_64-pc-windows-msvc";
  if (p === "win32" && a === "arm64") return "aarch64-pc-windows-msvc";
  if (p === "darwin" && a === "arm64") return "aarch64-apple-darwin";
  if (p === "darwin" && a === "x64") return "x86_64-apple-darwin";
  if (p === "linux" && a === "x64") return "x86_64-unknown-linux-gnu";
  if (p === "linux" && a === "arm64") return "aarch64-unknown-linux-gnu";
  throw new Error(`Unsupported host platform/arch: ${p}/${a}. Pass --target explicitly.`);
}

function tripleToGoTarget(triple) {
  const map = {
    "x86_64-pc-windows-msvc": { goos: "windows", goarch: "amd64", ext: ".exe", asset: "networkhelper-core-windows-amd64.exe" },
    "aarch64-pc-windows-msvc": { goos: "windows", goarch: "arm64", ext: ".exe", asset: "networkhelper-core-windows-arm64.exe" },
    "x86_64-unknown-linux-gnu": { goos: "linux", goarch: "amd64", ext: "", asset: "networkhelper-core-linux-amd64" },
    "aarch64-unknown-linux-gnu": { goos: "linux", goarch: "arm64", ext: "", asset: "networkhelper-core-linux-arm64" },
    "x86_64-apple-darwin": { goos: "darwin", goarch: "amd64", ext: "", asset: "networkhelper-core-darwin-amd64" },
    "aarch64-apple-darwin": { goos: "darwin", goarch: "arm64", ext: "", asset: "networkhelper-core-darwin-arm64" },
  };
  const entry = map[triple];
  if (!entry) throw new Error(`Unsupported target triple '${triple}'`);
  return entry;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseStrictSha256Sum(sumsText, assetName) {
  const lineRe = new RegExp(`^([0-9a-fA-F]{64})\\s+\\*?(?:\\.\\/)?${escapeRegExp(assetName)}$`);
  const matches = [];
  for (const rawLine of sumsText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const m = trimmed.match(lineRe);
    if (m) matches.push(m[1].toLowerCase());
  }
  if (matches.length === 0) {
    throw new Error(
      `SHA256SUMS.txt is missing a valid '^[0-9a-fA-F]{64}\\s+\\*?(?:\\./)?${assetName}$' entry`
    );
  }
  if (new Set(matches).size > 1) {
    throw new Error(`SHA256SUMS.txt contains multiple conflicting entries for ${assetName}`);
  }
  return matches[0];
}

export function assertAllowedGithubHttpsUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL '${rawUrl}'`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS URL '${parsed.origin}${parsed.pathname}'`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Refusing URL containing embedded credentials for host '${parsed.hostname}'`);
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error(`Refusing non-443 port '${parsed.port}' for host '${parsed.hostname}'`);
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_GITHUB_HOSTS.has(host)) {
    throw new Error(
      `Refusing download from untrusted host '${host}' (allowed: ${[...ALLOWED_GITHUB_HOSTS].join(", ")})`
    );
  }
  return parsed;
}

async function fetchWithAllowedRedirects(rawUrl, initialHeaders, maxHops = MAX_REDIRECT_HOPS) {
  let currentUrl = assertAllowedGithubHttpsUrl(rawUrl);
  let currentHeaders = { ...initialHeaders };

  for (let hop = 0; hop <= maxHops; hop++) {
    const res = await fetch(currentUrl.toString(), {
      headers: currentHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) {
        throw new Error(`HTTP ${res.status} redirect from ${currentUrl.hostname} missing Location header`);
      }
      if (hop === maxHops) {
        throw new Error(`Too many redirects (>${maxHops}) fetching ${rawUrl}`);
      }
      // Drain body if present so sockets are released promptly.
      await res.body?.cancel?.().catch(() => {});
      const nextUrl = assertAllowedGithubHttpsUrl(new URL(location, currentUrl).toString());
      if (nextUrl.hostname.toLowerCase() !== currentUrl.hostname.toLowerCase()) {
        // Never forward GitHub API bearer tokens across hosts (e.g. api.github.com -> CDN).
        delete currentHeaders.Authorization;
        delete currentHeaders.authorization;
      }
      currentUrl = nextUrl;
      continue;
    }
    return res;
  }
  throw new Error(`Too many redirects (>${maxHops}) fetching ${rawUrl}`);
}

function makeExecutable(filePath, isWindows) {
  if (!isWindows) {
    fs.chmodSync(filePath, 0o755);
  }
}

async function fetchJson(url, token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "NetworkHelper-Desktop-Bundler",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchWithAllowedRedirects(url, headers);
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} fetching ${url}: ${body.slice(0, 240)}`);
  }
  return res.json();
}

async function downloadAsset(assetUrl, destPath, token) {
  const headers = {
    Accept: "application/octet-stream",
    "User-Agent": "NetworkHelper-Desktop-Bundler",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchWithAllowedRedirects(assetUrl, headers);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${assetUrl}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(destPath, buf);
}

async function stageCoreFromRelease(
  releaseRef,
  targetInfo,
  destPath,
  allowLatestFallback,
  sourceLabel = "--core-release",
) {
  const token = process.env.CORE_FETCH_TOKEN || process.env.GITHUB_TOKEN || "";
  const isExplicitTag = Boolean(releaseRef && releaseRef !== "latest");
  const primaryUrl = isExplicitTag
    ? `https://api.github.com/repos/${CORE_REPO}/releases/tags/${encodeURIComponent(releaseRef)}`
    : `https://api.github.com/repos/${CORE_REPO}/releases/latest`;

  let release = null;
  try {
    release = await fetchJson(primaryUrl, token);
  } catch (err) {
    if (isExplicitTag && allowLatestFallback) {
      console.warn(
        `Warning: pinned Core release '${releaseRef}' from ${sourceLabel} unavailable (${err.message}); falling back to latest because --allow-latest-fallback was set.`
      );
      release = await fetchJson(`https://api.github.com/repos/${CORE_REPO}/releases/latest`, token);
    } else if (isExplicitTag) {
      throw new Error(
        `Pinned Core release '${releaseRef}' (from ${sourceLabel}) could not be fetched from ${CORE_REPO} (${err.message}). ` +
          `Refusing to fall back to /releases/latest (pass --allow-latest-fallback to override explicitly). ` +
          `Verify that tag '${releaseRef}' is published on ${CORE_REPO}, set CORE_FETCH_TOKEN if the repository is private, or pass --core-dir / --core-bin for local builds.`
      );
    } else {
      throw new Error(
        `Unable to resolve NetworkHelper-Core release from ${CORE_REPO} (${err.message}). ` +
          `If ${CORE_REPO} is private, set CORE_FETCH_TOKEN with repo read access, or pass --core-dir / --core-bin locally.`
      );
    }
  }

  const assets = Array.isArray(release.assets) ? release.assets : [];
  const coreAsset = assets.find((a) => a.name === targetInfo.asset);
  if (!coreAsset) {
    const available = assets.map((a) => a.name).filter(Boolean).join(", ") || "none";
    throw new Error(
      `Release ${release.tag_name} on ${CORE_REPO} does not contain asset '${targetInfo.asset}' (available: ${available}). ` +
        `Publish the missing target artifact or pass --core-dir / --core-bin locally.`
    );
  }

  const sumsAsset = assets.find((a) => a.name === "SHA256SUMS.txt");
  if (!sumsAsset) {
    throw new Error(
      `Release ${release.tag_name} on ${CORE_REPO} is missing mandatory SHA256SUMS.txt; refusing unverified binary`
    );
  }

  console.log(`Downloading ${coreAsset.name} from ${CORE_REPO}@${release.tag_name}...`);
  const tmpDest = `${destPath}.tmp.${process.pid}`;
  const tmpSums = `${destPath}.SHA256SUMS.${process.pid}.txt`;
  try {
    await downloadAsset(coreAsset.url, tmpDest, token);
    await downloadAsset(sumsAsset.url, tmpSums, token);
    const sumsText = fs.readFileSync(tmpSums, "utf8");
    const expected = parseStrictSha256Sum(sumsText, targetInfo.asset);
    const actual = sha256File(tmpDest);
    if (actual !== expected) {
      throw new Error(`SHA-256 mismatch for ${targetInfo.asset}: expected ${expected}, got ${actual}`);
    }
    fs.renameSync(tmpDest, destPath);
    console.log(`Verified ${targetInfo.asset} SHA-256: ${actual}`);
  } catch (err) {
    fs.rmSync(tmpDest, { force: true });
    throw err;
  } finally {
    fs.rmSync(tmpDest, { force: true });
    fs.rmSync(tmpSums, { force: true });
  }
}

function readPinnedCoreRelease() {
  try {
    const pkgJson = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
    const pinned = pkgJson?.networkhelper?.coreRelease;
    if (typeof pinned === "string" && pinned.trim()) {
      return pinned.trim();
    }
  } catch {
    // ignore
  }
  return "";
}

function readLocalCoreVersion(coreRepoDir) {
  try {
    const buildinfoPath = path.join(coreRepoDir, "internal", "buildinfo", "buildinfo.go");
    const content = fs.readFileSync(buildinfoPath, "utf8");
    const m = content.match(/\bVersion\s*=\s*"([^"]+)"/);
    if (m && m[1].trim()) return m[1].trim();
  } catch {
    // ignore
  }
  try {
    const makefilePath = path.join(coreRepoDir, "Makefile");
    const content = fs.readFileSync(makefilePath, "utf8");
    const m = content.match(/^VERSION\s*\?=\s*(\S+)/m);
    if (m && m[1].trim()) return m[1].trim();
  } catch {
    // ignore
  }
  return "dev";
}

function stageCoreFromLocalRepo(coreRepoDir, targetInfo, destPath) {
  console.log(`Building networkhelper-core (${targetInfo.goos}/${targetInfo.goarch}) from ${coreRepoDir}...`);
  const version = readLocalCoreVersion(coreRepoDir);
  let commit = "dev";
  try {
    commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: coreRepoDir, encoding: "utf8" }).trim();
  } catch {
    // ignore
  }
  const buildDate = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const ldflags = [
    "-s",
    "-w",
    `-X github.com/Codfish789/NetworkHelper-Core/internal/buildinfo.Version=${version}`,
    `-X github.com/Codfish789/NetworkHelper-Core/internal/buildinfo.Commit=${commit}`,
    `-X github.com/Codfish789/NetworkHelper-Core/internal/buildinfo.BuildDate=${buildDate}`,
  ].join(" ");

  execFileSync(
    "go",
    ["build", "-trimpath", "-ldflags", ldflags, "-o", destPath, "./cmd/networkhelper-core"],
    {
      cwd: coreRepoDir,
      stdio: "inherit",
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: targetInfo.goos,
        GOARCH: targetInfo.goarch,
      },
    }
  );
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const triple = opts.target || detectHostTriple();
  const targetInfo = tripleToGoTarget(triple);
  const isWin = targetInfo.goos === "windows";

  fs.mkdirSync(binariesDir, { recursive: true });

  // 1. Stage networkhelper-service
  const hostTriple = detectHostTriple();
  const isCrossTarget = Boolean(opts.target && opts.target !== hostTriple);
  const serviceDest = path.join(binariesDir, `networkhelper-service-${triple}${targetInfo.ext}`);
  if (!opts.skipServiceBuild) {
    console.log(`Building networkhelper-service for ${triple}...`);
    const cargoArgs = ["build", "--release", "-p", "networkhelper-service"];
    if (isCrossTarget) {
      cargoArgs.push("--target", triple);
    }
    execFileSync("cargo", cargoArgs, { cwd: rootDir, stdio: "inherit" });
  }
  // Never fall back to host target/release/ when cross-compiling to avoid staging wrong-arch binaries.
  const serviceSrc = isCrossTarget
    ? path.join(rootDir, "target", triple, "release", `networkhelper-service${targetInfo.ext}`)
    : path.join(rootDir, "target", "release", `networkhelper-service${targetInfo.ext}`);
  if (!fs.existsSync(serviceSrc)) {
    throw new Error(`Built networkhelper-service binary not found at: ${serviceSrc}`);
  }
  fs.copyFileSync(serviceSrc, serviceDest);
  makeExecutable(serviceDest, isWin);

  // 2. Stage networkhelper-core
  const coreDest = path.join(binariesDir, `networkhelper-core-${triple}${targetInfo.ext}`);
  const defaultSiblingCore = path.resolve(rootDir, "..", "NetworkHelper-Core");
  if (opts.coreBin) {
    const resolved = path.resolve(opts.coreBin);
    if (!fs.existsSync(resolved)) {
      throw new Error(`--core-bin path does not exist: ${resolved}`);
    }
    console.log(`Copying networkhelper-core from ${resolved}...`);
    fs.copyFileSync(resolved, coreDest);
  } else if (opts.coreDir) {
    stageCoreFromLocalRepo(path.resolve(opts.coreDir), targetInfo, coreDest);
  } else if (opts.coreRelease) {
    await stageCoreFromRelease(
      opts.coreRelease,
      targetInfo,
      coreDest,
      opts.allowLatestFallback,
      "--core-release",
    );
  } else if (fs.existsSync(path.join(defaultSiblingCore, "cmd", "networkhelper-core"))) {
    stageCoreFromLocalRepo(defaultSiblingCore, targetInfo, coreDest);
  } else {
    const pinnedCoreRelease = readPinnedCoreRelease();
    await stageCoreFromRelease(
      pinnedCoreRelease || "latest",
      targetInfo,
      coreDest,
      opts.allowLatestFallback,
      pinnedCoreRelease ? "package.json networkhelper.coreRelease" : "latest",
    );
  }
  makeExecutable(coreDest, isWin);

  // 3. Final verification summary
  for (const staged of [serviceDest, coreDest]) {
    const st = fs.statSync(staged);
    if (!st.isFile() || st.size === 0) {
      throw new Error(`Staged binary is missing or empty: ${staged}`);
    }
    console.log(`Staged ${path.basename(staged)} (${(st.size / (1024 * 1024)).toFixed(2)} MiB, sha256=${sha256File(staged)})`);
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[stage-sidecars] ${err.message || err}`);
    process.exit(1);
  });
}
