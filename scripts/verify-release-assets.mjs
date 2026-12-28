#!/usr/bin/env node
/**
 * Validates the JSON output of `gh release view <tag> --repo <owner/repo> --json isDraft,tagName,assets`
 * (and, when `--checksums-dir <dir>` is passed, the contents of every `SHA256SUMS-*.txt` manifest)
 * before publishing a draft GitHub release.
 *
 * Usage:
 *   gh release view "$RELEASE_TAG" --repo "$GH_REPO" --json isDraft,tagName,assets \
 *     | node scripts/verify-release-assets.mjs "$RELEASE_TAG" --checksums-dir "$SUMS_DIR"
 *   node scripts/verify-release-assets.mjs --self-test
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const isX64 = (name) => /(?:^|[._-])(x86_64|x64|amd64)(?:[._-]|$)/i.test(name);
const isArm64 = (name) => /(?:^|[._-])(aarch64|arm64)(?:[._-]|$)/i.test(name);
const isBundlerHelper = (name) => /^linuxdeploy/i.test(name);

export const REQUIRED_RELEASE_ASSETS = [
  {
    id: "windows-x64-installer",
    label: "Windows x64 installer (*_x64-setup.exe)",
    test: (name) => /\.exe$/i.test(name) && isX64(name),
  },
  {
    id: "windows-x64-checksums",
    label: "SHA256SUMS-x86_64-pc-windows-msvc.txt",
    test: (name) => name === "SHA256SUMS-x86_64-pc-windows-msvc.txt",
  },
  {
    id: "windows-arm64-installer",
    label: "Windows ARM64 installer (*_arm64-setup.exe)",
    test: (name) => /\.exe$/i.test(name) && isArm64(name),
  },
  {
    id: "windows-arm64-checksums",
    label: "SHA256SUMS-aarch64-pc-windows-msvc.txt",
    test: (name) => name === "SHA256SUMS-aarch64-pc-windows-msvc.txt",
  },
  {
    id: "macos-arm64-installer",
    label: "macOS Apple Silicon installer (*_aarch64.dmg)",
    test: (name) => /\.dmg$/i.test(name) && isArm64(name),
  },
  {
    id: "macos-arm64-pkg",
    label: "macOS Apple Silicon package (*_aarch64.pkg)",
    test: (name) => /\.pkg$/i.test(name) && isArm64(name),
  },
  {
    id: "macos-arm64-checksums",
    label: "SHA256SUMS-aarch64-apple-darwin.txt",
    test: (name) => name === "SHA256SUMS-aarch64-apple-darwin.txt",
  },
  {
    id: "macos-x64-installer",
    label: "macOS Intel installer (*_x64.dmg)",
    test: (name) => /\.dmg$/i.test(name) && isX64(name),
  },
  {
    id: "macos-x64-pkg",
    label: "macOS Intel package (*_x64.pkg)",
    test: (name) => /\.pkg$/i.test(name) && isX64(name),
  },
  {
    id: "macos-x64-checksums",
    label: "SHA256SUMS-x86_64-apple-darwin.txt",
    test: (name) => name === "SHA256SUMS-x86_64-apple-darwin.txt",
  },
  {
    id: "linux-x64-appimage",
    label: "Linux x64 AppImage (*_amd64.AppImage)",
    test: (name) => !isBundlerHelper(name) && /\.AppImage$/.test(name) && isX64(name),
  },
  {
    id: "linux-x64-deb",
    label: "Linux x64 Debian package (*_amd64.deb)",
    test: (name) => /\.deb$/i.test(name) && isX64(name),
  },
  {
    id: "linux-x64-rpm",
    label: "Linux x64 RPM package (*.x86_64.rpm)",
    test: (name) => /\.rpm$/i.test(name) && isX64(name),
  },
  {
    id: "linux-x64-checksums",
    label: "SHA256SUMS-x86_64-unknown-linux-gnu.txt",
    test: (name) => name === "SHA256SUMS-x86_64-unknown-linux-gnu.txt",
  },
  {
    id: "linux-arm64-appimage",
    label: "Linux ARM64 AppImage (*_aarch64.AppImage)",
    test: (name) => !isBundlerHelper(name) && /\.AppImage$/.test(name) && isArm64(name),
  },
  {
    id: "linux-arm64-deb",
    label: "Linux ARM64 Debian package (*_arm64.deb)",
    test: (name) => /\.deb$/i.test(name) && isArm64(name),
  },
  {
    id: "linux-arm64-rpm",
    label: "Linux ARM64 RPM package (*.aarch64.rpm)",
    test: (name) => /\.rpm$/i.test(name) && isArm64(name),
  },
  {
    id: "linux-arm64-checksums",
    label: "SHA256SUMS-aarch64-unknown-linux-gnu.txt",
    test: (name) => name === "SHA256SUMS-aarch64-unknown-linux-gnu.txt",
  },
];

export const PLATFORM_CHECKSUM_GROUPS = [
  {
    manifest: "SHA256SUMS-x86_64-pc-windows-msvc.txt",
    matchesInstaller: (name) => /\.exe$/i.test(name) && isX64(name),
  },
  {
    manifest: "SHA256SUMS-aarch64-pc-windows-msvc.txt",
    matchesInstaller: (name) => /\.exe$/i.test(name) && isArm64(name),
  },
  {
    manifest: "SHA256SUMS-aarch64-apple-darwin.txt",
    matchesInstaller: (name) => /\.(dmg|pkg)$/i.test(name) && isArm64(name),
  },
  {
    manifest: "SHA256SUMS-x86_64-apple-darwin.txt",
    matchesInstaller: (name) => /\.(dmg|pkg)$/i.test(name) && isX64(name),
  },
  {
    manifest: "SHA256SUMS-x86_64-unknown-linux-gnu.txt",
    matchesInstaller: (name) => !isBundlerHelper(name) && (/\.AppImage$|\.(deb|rpm)$/i.test(name)) && isX64(name),
  },
  {
    manifest: "SHA256SUMS-aarch64-unknown-linux-gnu.txt",
    matchesInstaller: (name) => !isBundlerHelper(name) && (/\.AppImage$|\.(deb|rpm)$/i.test(name)) && isArm64(name),
  },
];

const SHA256_LINE_RE = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/;

function normalizeGithubAssetName(name) {
  return String(name || "")
    .trim()
    .replace(/ /g, ".");
}

/**
 * Parses a `SHA256SUMS-*.txt` file strictly, rejecting malformed lines, non-64-hex digests,
 * empty filenames, and conflicting duplicate digests.
 *
 * @param {string} text
 * @param {string} [manifestName]
 * @returns {{ ok: boolean, entries: Array<{ hash: string, filename: string }>, errors: string[] }}
 */
export function parseSha256SumsText(text, manifestName = "SHA256SUMS.txt") {
  const errors = [];
  const entries = [];
  if (typeof text !== "string" || text.trim() === "") {
    return { ok: false, entries, errors: [`Checksum manifest '${manifestName}' is empty.`] };
  }

  const byExact = new Map();
  const byNorm = new Map();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = SHA256_LINE_RE.exec(trimmed);
    if (!match) {
      errors.push(
        `Malformed SHA-256 entry in '${manifestName}' at line ${i + 1}: expected 64-hex digest and filename.`,
      );
      continue;
    }
    const hash = match[1].toLowerCase();
    let filename = match[2].trim();
    if (filename.startsWith("./")) {
      filename = filename.slice(2).trim();
    }
    if (!filename) {
      errors.push(`Missing filename in '${manifestName}' at line ${i + 1}.`);
      continue;
    }
    const prevExact = byExact.get(filename);
    if (prevExact && prevExact !== hash) {
      errors.push(`Conflicting SHA-256 digests for '${filename}' in '${manifestName}'.`);
      continue;
    }
    const norm = normalizeGithubAssetName(filename);
    const prevNorm = byNorm.get(norm);
    if (prevNorm && prevNorm !== hash) {
      errors.push(
        `Conflicting SHA-256 digests for normalized asset name '${norm}' in '${manifestName}'.`,
      );
      continue;
    }
    byExact.set(filename, hash);
    byNorm.set(norm, hash);
    entries.push({ hash, filename });
  }

  if (entries.length === 0 && errors.length === 0) {
    errors.push(`Checksum manifest '${manifestName}' contains no SHA-256 entries.`);
  }

  return { ok: errors.length === 0, entries, errors };
}

/**
 * Validates that every required `SHA256SUMS-*.txt` manifest parses cleanly and provides an
 * unambiguous 64-hex SHA-256 entry for every uploaded installer asset on that platform.
 *
 * @param {string[]} assetNames
 * @param {Record<string, string>} checksums
 * @returns {{ ok: boolean, errors: string[], verifiedInstallers: Record<string, string> }}
 */
export function verifyChecksumManifests(assetNames, checksums) {
  const errors = [];
  const verifiedInstallers = {};
  const map = checksums && typeof checksums === "object" ? checksums : {};

  for (const group of PLATFORM_CHECKSUM_GROUPS) {
    const content = map[group.manifest];
    if (typeof content !== "string") {
      errors.push(`Missing downloaded checksum manifest content for '${group.manifest}'.`);
      continue;
    }
    const parsed = parseSha256SumsText(content, group.manifest);
    if (!parsed.ok) {
      errors.push(...parsed.errors);
    }

    const installers = assetNames.filter((name) => group.matchesInstaller(name));
    for (const installer of installers) {
      const exactMatches = parsed.entries.filter((e) => e.filename === installer);
      if (exactMatches.length > 0) {
        const hashes = new Set(exactMatches.map((e) => e.hash));
        if (hashes.size === 1) {
          verifiedInstallers[installer] = exactMatches[0].hash;
        } else {
          errors.push(`Ambiguous SHA-256 digests for '${installer}' in '${group.manifest}'.`);
        }
        continue;
      }
      const normTarget = normalizeGithubAssetName(installer);
      const normMatches = parsed.entries.filter(
        (e) => normalizeGithubAssetName(e.filename) === normTarget,
      );
      if (normMatches.length > 0) {
        const hashes = new Set(normMatches.map((e) => e.hash));
        if (hashes.size === 1) {
          verifiedInstallers[installer] = normMatches[0].hash;
        } else {
          errors.push(`Ambiguous SHA-256 digests for '${installer}' in '${group.manifest}'.`);
        }
        continue;
      }
      errors.push(`Installer '${installer}' has no matching entry in '${group.manifest}'.`);
    }
  }

  return { ok: errors.length === 0, errors, verifiedInstallers };
}

/**
 * Verifies that a draft release matches `expectedTag`, is still in draft state,
 * contains all required installers and checksum manifests with non-zero size, and
 * (when `options.checksums` or `options.requireChecksums` is provided) validates that
 * every uploaded installer asset has a valid 64-hex entry in its `SHA256SUMS-*.txt`.
 *
 * @param {unknown} release
 * @param {string} expectedTag
 * @param {{ checksums?: Record<string, string>, requireChecksums?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[], missing: string[], matched: Record<string, string>, verifiedInstallers: Record<string, string> }}
 */
export function verifyDraftReleaseAssets(release, expectedTag, options = {}) {
  const errors = [];
  const missing = [];
  const matched = {};
  let verifiedInstallers = {};
  const tag = String(expectedTag || "").trim();

  if (!tag) {
    errors.push("Expected release tag is empty.");
  }
  if (!release || typeof release !== "object") {
    return {
      ok: false,
      errors: [...errors, "Release metadata payload is missing or invalid."],
      missing: REQUIRED_RELEASE_ASSETS.map((req) => req.label),
      matched,
      verifiedInstallers,
    };
  }

  const tagName = typeof release.tagName === "string" ? release.tagName.trim() : "";
  if (tag && tagName !== tag) {
    errors.push(`Release tag mismatch: expected '${tag}', got '${tagName || "<empty>"}'.`);
  }

  if (release.isDraft !== true) {
    errors.push(
      `Release '${tagName || tag}' is not in draft state (isDraft=${String(release.isDraft)}).`,
    );
  }

  const rawAssets = Array.isArray(release.assets) ? release.assets : [];
  const validAssets = rawAssets.filter((asset) => {
    if (!asset || typeof asset !== "object") return false;
    if (typeof asset.name !== "string" || asset.name.trim() === "") return false;
    if (typeof asset.size === "number" && asset.size <= 0) return false;
    return true;
  });
  const assetNames = validAssets.map((a) => a.name.trim());
  const strayHelpers = assetNames.filter((name) => isBundlerHelper(name));
  if (strayHelpers.length > 0) {
    errors.push(`Unexpected bundler helper asset(s) uploaded to release: ${strayHelpers.join(", ")}`);
  }

  for (const req of REQUIRED_RELEASE_ASSETS) {
    const found = validAssets.find((asset) => req.test(asset.name.trim()));
    if (found) {
      matched[req.id] = found.name.trim();
    } else {
      missing.push(req.label);
    }
  }

  if (missing.length > 0) {
    errors.push(`Missing required release assets (${missing.length}): ${missing.join(", ")}`);
  }

  const shouldCheckSums = Boolean(options && (options.requireChecksums || options.checksums));
  if (shouldCheckSums) {
    const sumRes = verifyChecksumManifests(assetNames, options.checksums || {});
    verifiedInstallers = sumRes.verifiedInstallers;
    if (!sumRes.ok) {
      errors.push(...sumRes.errors);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    missing,
    matched,
    verifiedInstallers,
  };
}

function loadChecksumsFromDir(dirPath) {
  const checksums = {};
  for (const group of PLATFORM_CHECKSUM_GROUPS) {
    const filePath = path.join(dirPath, group.manifest);
    if (fs.existsSync(filePath)) {
      checksums[group.manifest] = fs.readFileSync(filePath, "utf8");
    }
  }
  return checksums;
}

function runSelfTest() {
  const h = (ch) => ch.repeat(64);
  const sampleRelease = {
    tagName: "v1.0.0",
    isDraft: true,
    assets: [
      { name: "NetworkHelper.Desktop_1.0.0_x64-setup.exe", size: 1000 },
      { name: "SHA256SUMS-x86_64-pc-windows-msvc.txt", size: 100 },
      { name: "NetworkHelper.Desktop_1.0.0_arm64-setup.exe", size: 1000 },
      { name: "SHA256SUMS-aarch64-pc-windows-msvc.txt", size: 100 },
      { name: "NetworkHelper.Desktop_1.0.0_aarch64.dmg", size: 1000 },
      { name: "NetworkHelper.Desktop_1.0.0_aarch64.pkg", size: 1200 },
      { name: "SHA256SUMS-aarch64-apple-darwin.txt", size: 100 },
      { name: "NetworkHelper.Desktop_1.0.0_x64.dmg", size: 1000 },
      { name: "NetworkHelper.Desktop_1.0.0_x64.pkg", size: 1200 },
      { name: "SHA256SUMS-x86_64-apple-darwin.txt", size: 100 },
      { name: "NetworkHelper.Desktop_1.0.0_amd64.AppImage", size: 1000 },
      { name: "NetworkHelper.Desktop_1.0.0_amd64.deb", size: 1000 },
      { name: "NetworkHelper.Desktop_1.0.0-1.x86_64.rpm", size: 1000 },
      { name: "SHA256SUMS-x86_64-unknown-linux-gnu.txt", size: 300 },
      { name: "NetworkHelper.Desktop_1.0.0_aarch64.AppImage", size: 1000 },
      { name: "NetworkHelper.Desktop_1.0.0_arm64.deb", size: 1000 },
      { name: "NetworkHelper.Desktop_1.0.0-1.aarch64.rpm", size: 1000 },
      { name: "SHA256SUMS-aarch64-unknown-linux-gnu.txt", size: 300 },
    ],
  };
  const validSums = {
    "SHA256SUMS-x86_64-pc-windows-msvc.txt": `${h("a")}  NetworkHelper Desktop_1.0.0_x64-setup.exe\n`,
    "SHA256SUMS-aarch64-pc-windows-msvc.txt": `${h("1")}  NetworkHelper Desktop_1.0.0_arm64-setup.exe\n`,
    "SHA256SUMS-aarch64-apple-darwin.txt": `${h("b")} *./NetworkHelper.Desktop_1.0.0_aarch64.dmg\n${h("7")}  NetworkHelper.Desktop_1.0.0_aarch64.pkg\n`,
    "SHA256SUMS-x86_64-apple-darwin.txt": `${h("2")}  NetworkHelper.Desktop_1.0.0_x64.dmg\n${h("8")}  NetworkHelper.Desktop_1.0.0_x64.pkg\n`,
    "SHA256SUMS-x86_64-unknown-linux-gnu.txt": [
      `${h("c")}  NetworkHelper.Desktop_1.0.0_amd64.AppImage`,
      `${h("d")}  NetworkHelper.Desktop_1.0.0_amd64.deb`,
      `${h("e")}  NetworkHelper.Desktop_1.0.0-1.x86_64.rpm`,
    ].join("\n"),
    "SHA256SUMS-aarch64-unknown-linux-gnu.txt": [
      `${h("3")}  NetworkHelper.Desktop_1.0.0_aarch64.AppImage`,
      `${h("4")}  NetworkHelper.Desktop_1.0.0_arm64.deb`,
      `${h("5")}  NetworkHelper.Desktop_1.0.0-1.aarch64.rpm`,
    ].join("\n"),
  };
  const okRes = verifyDraftReleaseAssets(sampleRelease, "v1.0.0", {
    checksums: validSums,
    requireChecksums: true,
  });
  if (!okRes.ok || Object.keys(okRes.verifiedInstallers).length !== 12) {
    throw new Error(`self-test expected valid release to pass: ${JSON.stringify(okRes.errors)}`);
  }
  for (const arch of ["aarch64", "x64"]) {
    const assets = sampleRelease.assets.filter((asset) => !asset.name.endsWith(`_${arch}.pkg`));
    if (verifyDraftReleaseAssets({ ...sampleRelease, assets }, sampleRelease.tagName).ok) {
      throw new Error(`self-test did not detect missing macOS ${arch} package`);
    }
  }
  const badSums = {
    ...validSums,
    "SHA256SUMS-x86_64-pc-windows-msvc.txt": "not-a-sha256  NetworkHelper.Desktop_1.0.0_x64-setup.exe\n",
  };
  const badRes = verifyDraftReleaseAssets(sampleRelease, "v1.0.0", {
    checksums: badSums,
    requireChecksums: true,
  });
  if (badRes.ok) {
    throw new Error("self-test expected malformed SHA256SUMS to fail");
  }
  console.log("[verify-release-assets] Self-test passed.");
}

function runCli() {
  const args = process.argv.slice(2);
  if (args.includes("--self-test")) {
    runSelfTest();
    return;
  }

  let expectedTag = "";
  let checksumsDir = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--checksums-dir" && i + 1 < args.length) {
      checksumsDir = args[++i];
    } else if (!args[i].startsWith("--") && !expectedTag) {
      expectedTag = args[i];
    }
  }
  expectedTag = (expectedTag || process.env.RELEASE_TAG || "").trim();

  const input = fs.readFileSync(0, "utf8");
  let release;
  try {
    release = JSON.parse(input);
  } catch (err) {
    console.error(`[verify-release-assets] Failed to parse release JSON: ${err.message}`);
    process.exit(1);
  }

  const options = checksumsDir
    ? { checksums: loadChecksumsFromDir(checksumsDir), requireChecksums: true }
    : {};
  const result = verifyDraftReleaseAssets(release, expectedTag, options);
  if (!result.ok) {
    for (const msg of result.errors) {
      console.error(`[verify-release-assets] ${msg}`);
    }
    console.error("[verify-release-assets] Leaving release in draft state.");
    process.exit(1);
  }

  const sumNote = checksumsDir
    ? ` and ${Object.keys(result.verifiedInstallers).length} SHA-256 checksummed installers`
    : "";
  console.log(
    `[verify-release-assets] Verified draft release ${expectedTag} with ${Object.keys(result.matched).length} required artifacts${sumNote}.`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
