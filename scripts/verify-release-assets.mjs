#!/usr/bin/env node
/**
 * Validates the JSON output of `gh release view <tag> --repo <owner/repo> --json isDraft,tagName,assets`
 * before publishing a draft GitHub release.
 *
 * Usage:
 *   gh release view "$RELEASE_TAG" --repo "$GH_REPO" --json isDraft,tagName,assets \
 *     | node scripts/verify-release-assets.mjs "$RELEASE_TAG"
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_RELEASE_ASSETS = [
  {
    id: "windows-installer",
    label: "Windows installer (*.exe)",
    test: (name) => /\.exe$/i.test(name),
  },
  {
    id: "windows-checksums",
    label: "SHA256SUMS-x86_64-pc-windows-msvc.txt",
    test: (name) => name === "SHA256SUMS-x86_64-pc-windows-msvc.txt",
  },
  {
    id: "macos-installer",
    label: "macOS installer (*.dmg)",
    test: (name) => /\.dmg$/i.test(name),
  },
  {
    id: "macos-checksums",
    label: "SHA256SUMS-aarch64-apple-darwin.txt",
    test: (name) => name === "SHA256SUMS-aarch64-apple-darwin.txt",
  },
  {
    id: "linux-appimage",
    label: "Linux AppImage (*.AppImage)",
    test: (name) => /\.AppImage$/.test(name),
  },
  {
    id: "linux-deb",
    label: "Linux Debian package (*.deb)",
    test: (name) => /\.deb$/i.test(name),
  },
  {
    id: "linux-rpm",
    label: "Linux RPM package (*.rpm)",
    test: (name) => /\.rpm$/i.test(name),
  },
  {
    id: "linux-checksums",
    label: "SHA256SUMS-x86_64-unknown-linux-gnu.txt",
    test: (name) => name === "SHA256SUMS-x86_64-unknown-linux-gnu.txt",
  },
];

/**
 * Verifies that a draft release matches `expectedTag`, is still in draft state,
 * and contains all required installers and checksum manifests with non-zero size.
 *
 * @param {unknown} release
 * @param {string} expectedTag
 * @returns {{ ok: boolean, errors: string[], missing: string[], matched: Record<string, string> }}
 */
export function verifyDraftReleaseAssets(release, expectedTag) {
  const errors = [];
  const missing = [];
  const matched = {};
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
    };
  }

  const tagName = typeof release.tagName === "string" ? release.tagName.trim() : "";
  if (tag && tagName !== tag) {
    errors.push(`Release tag mismatch: expected '${tag}', got '${tagName || "<empty>"}'.`);
  }

  if (release.isDraft !== true) {
    errors.push(`Release '${tagName || tag}' is not in draft state (isDraft=${String(release.isDraft)}).`);
  }

  const rawAssets = Array.isArray(release.assets) ? release.assets : [];
  const validAssets = rawAssets.filter((asset) => {
    if (!asset || typeof asset !== "object") return false;
    if (typeof asset.name !== "string" || asset.name.trim() === "") return false;
    if (typeof asset.size === "number" && asset.size <= 0) return false;
    return true;
  });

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

  return {
    ok: errors.length === 0,
    errors,
    missing,
    matched,
  };
}

function runCli() {
  const expectedTag = (process.argv[2] || process.env.RELEASE_TAG || "").trim();
  const input = fs.readFileSync(0, "utf8");
  let release;
  try {
    release = JSON.parse(input);
  } catch (err) {
    console.error(`[verify-release-assets] Failed to parse release JSON: ${err.message}`);
    process.exit(1);
  }

  const result = verifyDraftReleaseAssets(release, expectedTag);
  if (!result.ok) {
    for (const msg of result.errors) {
      console.error(`[verify-release-assets] ${msg}`);
    }
    console.error("[verify-release-assets] Leaving release in draft state.");
    process.exit(1);
  }

  console.log(
    `[verify-release-assets] Verified draft release ${expectedTag} with ${Object.keys(result.matched).length} required artifacts.`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
