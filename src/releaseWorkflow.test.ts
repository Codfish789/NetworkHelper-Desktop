// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseSha256SumsText, verifyDraftReleaseAssets } from "../scripts/verify-release-assets.mjs";

const REPO_ROOT = path.resolve(__dirname, "..");
const VERIFY_SCRIPT = path.join(REPO_ROOT, "scripts", "verify-release-assets.mjs");

function makeCompleteChecksums(): Record<string, string> {
  return {
    // Include GitHub space-to-dot asset name normalization for Windows installers.
    "SHA256SUMS-x86_64-pc-windows-msvc.txt": `${"a".repeat(64)}  NetworkHelper Desktop_1.5.7_x64-setup.exe\n`,
    "SHA256SUMS-aarch64-pc-windows-msvc.txt": `${"1".repeat(64)}  NetworkHelper Desktop_1.5.7_arm64-setup.exe\n`,
    "SHA256SUMS-aarch64-apple-darwin.txt": `${"b".repeat(64)} *./NetworkHelper.Desktop_1.5.7_aarch64.dmg\n`,
    "SHA256SUMS-x86_64-apple-darwin.txt": `${"2".repeat(64)}  NetworkHelper.Desktop_1.5.7_x64.dmg\n`,
    "SHA256SUMS-x86_64-unknown-linux-gnu.txt": [
      `${"c".repeat(64)}  NetworkHelper.Desktop_1.5.7_amd64.AppImage`,
      `${"d".repeat(64)}  NetworkHelper.Desktop_1.5.7_amd64.deb`,
      `${"e".repeat(64)}  NetworkHelper.Desktop_1.5.7-1.x86_64.rpm`,
    ].join("\n"),
    "SHA256SUMS-aarch64-unknown-linux-gnu.txt": [
      `${"3".repeat(64)}  NetworkHelper.Desktop_1.5.7_aarch64.AppImage`,
      `${"4".repeat(64)}  NetworkHelper.Desktop_1.5.7_arm64.deb`,
      `${"5".repeat(64)}  NetworkHelper.Desktop_1.5.7-1.aarch64.rpm`,
    ].join("\n"),
  };
}

function makeCompleteRelease(tag = "v1.5.7") {
  return {
    tagName: tag,
    isDraft: true,
    assets: [
      { name: "NetworkHelper.Desktop_1.5.7_x64-setup.exe", size: 18_500_000 },
      { name: "SHA256SUMS-x86_64-pc-windows-msvc.txt", size: 120 },
      { name: "NetworkHelper.Desktop_1.5.7_arm64-setup.exe", size: 17_800_000 },
      { name: "SHA256SUMS-aarch64-pc-windows-msvc.txt", size: 122 },
      { name: "NetworkHelper.Desktop_1.5.7_aarch64.dmg", size: 17_200_000 },
      { name: "SHA256SUMS-aarch64-apple-darwin.txt", size: 118 },
      { name: "NetworkHelper.Desktop_1.5.7_x64.dmg", size: 17_600_000 },
      { name: "SHA256SUMS-x86_64-apple-darwin.txt", size: 116 },
      { name: "NetworkHelper.Desktop_1.5.7_amd64.AppImage", size: 22_100_000 },
      { name: "NetworkHelper.Desktop_1.5.7_amd64.deb", size: 14_300_000 },
      { name: "NetworkHelper.Desktop_1.5.7-1.x86_64.rpm", size: 14_400_000 },
      { name: "SHA256SUMS-x86_64-unknown-linux-gnu.txt", size: 340 },
      { name: "NetworkHelper.Desktop_1.5.7_aarch64.AppImage", size: 21_900_000 },
      { name: "NetworkHelper.Desktop_1.5.7_arm64.deb", size: 14_100_000 },
      { name: "NetworkHelper.Desktop_1.5.7-1.aarch64.rpm", size: 14_200_000 },
      { name: "SHA256SUMS-aarch64-unknown-linux-gnu.txt", size: 344 },
    ],
  };
}

describe("release workflow pre-publish verification", () => {
  it("accepts a complete draft release containing installers and checksums for all six targets", () => {
    const result = verifyDraftReleaseAssets(makeCompleteRelease("v1.5.7"), "v1.5.7");
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(Object.keys(result.matched)).toHaveLength(16);
  });

  it("rejects releases with missing platform artifacts, missing checksums, zero-byte files, non-draft state, or tag mismatch", () => {
    const missingWinAndMacSums = makeCompleteRelease("v1.5.7");
    missingWinAndMacSums.assets = missingWinAndMacSums.assets.filter(
      (a) =>
        a.name !== "NetworkHelper.Desktop_1.5.7_x64-setup.exe" &&
        a.name !== "SHA256SUMS-aarch64-apple-darwin.txt" &&
        a.name !== "NetworkHelper.Desktop_1.5.7-1.x86_64.rpm",
    );
    const missingRes = verifyDraftReleaseAssets(missingWinAndMacSums, "v1.5.7");
    expect(missingRes.ok).toBe(false);
    expect(missingRes.missing).toEqual([
      "Windows x64 installer (*_x64-setup.exe)",
      "SHA256SUMS-aarch64-apple-darwin.txt",
      "Linux x64 RPM package (*.x86_64.rpm)",
    ]);

    const emptyAsset = makeCompleteRelease("v1.5.7");
    emptyAsset.assets[0].size = 0;
    const emptyRes = verifyDraftReleaseAssets(emptyAsset, "v1.5.7");
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.missing).toContain("Windows x64 installer (*_x64-setup.exe)");

    const published = { ...makeCompleteRelease("v1.5.7"), isDraft: false };
    const pubRes = verifyDraftReleaseAssets(published, "v1.5.7");
    expect(pubRes.ok).toBe(false);
    expect(pubRes.errors.join("\n")).toMatch(/not in draft state/i);

    const wrongTag = makeCompleteRelease("v1.5.6");
    const tagRes = verifyDraftReleaseAssets(wrongTag, "v1.5.7");
    expect(tagRes.ok).toBe(false);
    expect(tagRes.errors.join("\n")).toMatch(/tag mismatch/i);

    const withStrayHelper = makeCompleteRelease("v1.5.7");
    withStrayHelper.assets.push(
      { name: "linuxdeploy-07333c6-aarch64.AppImage", size: 19_000_000 },
      { name: "linuxdeploy-plugin-appimage.AppImage", size: 16_000_000 },
    );
    const strayRes = verifyDraftReleaseAssets(withStrayHelper, "v1.5.7");
    expect(strayRes.ok).toBe(false);
    expect(strayRes.errors.join("\n")).toMatch(/unexpected bundler helper asset/i);
  });

  it("configures publish-release with checkout (persist-credentials: false) and runs verify-release-assets.mjs on downloaded SHA256SUMS", () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const publishIdx = workflow.indexOf("publish-release:");
    expect(publishIdx).toBeGreaterThan(-1);
    const publishJob = workflow.slice(publishIdx);

    expect(publishJob).toMatch(/uses:\s*actions\/checkout@/);
    expect(publishJob).toContain("persist-credentials: false");
    expect(publishJob).toContain("GH_REPO: ${{ github.repository }}");
    expect(publishJob).toContain(
      `gh release download "$RELEASE_TAG" --repo "$GH_REPO" --pattern 'SHA256SUMS-*.txt' --dir "$SUMS_DIR"`,
    );
    expect(publishJob).toContain('gh release view "$RELEASE_TAG" --repo "$GH_REPO" --json isDraft,tagName,assets');
    expect(publishJob).toContain(
      'node scripts/verify-release-assets.mjs "$RELEASE_TAG" --checksums-dir "$SUMS_DIR"',
    );
    expect(publishJob).toContain('gh release edit "$RELEASE_TAG" --repo "$GH_REPO" --draft=false');
    expect(publishJob).toContain('["openssl", "pkeyutl", "-sign", "-rawin"');
    expect(publishJob).toContain("RELEASE_SIGNING_KEY");
    expect(publishJob).toContain("refusing to publish an unsigned release");
    expect(workflow).toContain("! -name 'linuxdeploy*'");
    expect(workflow).toContain("NH_UPDATE_PUBKEY");
    const stageIdx = workflow.indexOf("node scripts/stage-sidecars.mjs");
    const buildIdx = workflow.indexOf("Build self-contained Tauri Desktop installer");
    expect(stageIdx).toBeGreaterThan(-1);
    expect(buildIdx).toBeGreaterThan(stageIdx);
    // Ensure NH_UPDATE_PUBKEY is injected when building networkhelper-service in stage-sidecars.mjs too
    const stageWindow = workflow.slice(Math.max(0, stageIdx - 300), stageIdx + 120);
    expect(stageWindow).toContain("NH_UPDATE_PUBKEY");
    for (const triple of [
      "x86_64-unknown-linux-gnu",
      "aarch64-unknown-linux-gnu",
      "x86_64-pc-windows-msvc",
      "aarch64-pc-windows-msvc",
      "aarch64-apple-darwin",
      "x86_64-apple-darwin",
    ]) {
      expect(workflow).toContain(`triple: ${triple}`);
    }

    // Run --self-test dry-run check.
    const selfOut = execFileSync(process.execPath, [VERIFY_SCRIPT, "--self-test"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(selfOut).toContain("Self-test passed.");

    const sumsDir = fs.mkdtempSync(path.join(os.tmpdir(), "nh-release-sums-"));
    try {
      const checksums = makeCompleteChecksums();
      for (const [name, content] of Object.entries(checksums)) {
        fs.writeFileSync(path.join(sumsDir, name), content, "utf8");
      }

      const okOut = execFileSync(
        process.execPath,
        [VERIFY_SCRIPT, "v1.5.7", "--checksums-dir", sumsDir],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          input: JSON.stringify(makeCompleteRelease("v1.5.7")),
        },
      );
      expect(okOut).toContain("Verified draft release v1.5.7");
      expect(okOut).toContain("10 SHA-256 checksummed installers");

      // Drop RPM entry from Linux SHA256SUMS -> must fail before un-drafting.
      fs.writeFileSync(
        path.join(sumsDir, "SHA256SUMS-x86_64-unknown-linux-gnu.txt"),
        [
          `${"c".repeat(64)}  NetworkHelper.Desktop_1.5.7_amd64.AppImage`,
          `${"d".repeat(64)}  NetworkHelper.Desktop_1.5.7_amd64.deb`,
        ].join("\n"),
        "utf8",
      );
      let failStderr = "";
      let exitCode = 0;
      try {
        execFileSync(
          process.execPath,
          [VERIFY_SCRIPT, "v1.5.7", "--checksums-dir", sumsDir],
          {
            cwd: REPO_ROOT,
            encoding: "utf8",
            input: JSON.stringify(makeCompleteRelease("v1.5.7")),
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: string };
        exitCode = e.status ?? 1;
        failStderr = String(e.stderr ?? "");
      }
      expect(exitCode).toBe(1);
      expect(failStderr).toContain("NetworkHelper.Desktop_1.5.7-1.x86_64.rpm");
      expect(failStderr).toContain("Leaving release in draft state.");
    } finally {
      fs.rmSync(sumsDir, { recursive: true, force: true });
    }
  });

  it("validates SHA256SUMS content strictly (rejects malformed hashes, empty manifests, and conflicting duplicates)", () => {
    expect(parseSha256SumsText("", "SHA256SUMS.txt").ok).toBe(false);
    expect(parseSha256SumsText("# comment only\n", "SHA256SUMS.txt").ok).toBe(false);
    expect(parseSha256SumsText("deadbeef  app.exe\n", "SHA256SUMS.txt").ok).toBe(false);
    expect(
      parseSha256SumsText(
        `${"a".repeat(64)}  NetworkHelper Desktop_1.5.7.exe\n${"b".repeat(64)}  NetworkHelper.Desktop_1.5.7.exe\n`,
        "SHA256SUMS.txt",
      ).ok,
    ).toBe(false);

    const release = makeCompleteRelease("v1.5.7");
    const validSums = makeCompleteChecksums();
    const okRes = verifyDraftReleaseAssets(release, "v1.5.7", {
      checksums: validSums,
      requireChecksums: true,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.verifiedInstallers["NetworkHelper.Desktop_1.5.7_x64-setup.exe"]).toBe(
      "a".repeat(64),
    );

    const badRes = verifyDraftReleaseAssets(release, "v1.5.7", {
      checksums: {
        ...validSums,
        "SHA256SUMS-aarch64-apple-darwin.txt": "zzzz  NetworkHelper.Desktop_1.5.7_aarch64.dmg\n",
      },
      requireChecksums: true,
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.errors.join("\n")).toMatch(/Malformed SHA-256 entry/i);

    const missingManifestRes = verifyDraftReleaseAssets(release, "v1.5.7", {
      checksums: {},
      requireChecksums: true,
    });
    expect(missingManifestRes.ok).toBe(false);
    expect(missingManifestRes.errors.join("\n")).toMatch(/Missing downloaded checksum manifest/i);
  });

  it("reports actionable diagnostics in stage-sidecars.mjs when a pinned Core release is unavailable", () => {
    const scriptSrc = fs.readFileSync(
      path.join(REPO_ROOT, "scripts", "stage-sidecars.mjs"),
      "utf8",
    );
    expect(scriptSrc).toContain("package.json networkhelper.coreRelease");
    expect(scriptSrc).toContain("CORE_FETCH_TOKEN");
    expect(scriptSrc).toContain("--core-dir");
    expect(scriptSrc).toContain("--core-bin");
    expect(scriptSrc).toContain("available:");
    expect(scriptSrc).toContain("release-assets.githubusercontent.com");

    const stageScriptUrl = new URL(
      `file:///${path.join(REPO_ROOT, "scripts", "stage-sidecars.mjs").replace(/\\/g, "/")}`,
    ).href;
    const probeCode = `
      import assert from "node:assert/strict";
      import { assertAllowedGithubHttpsUrl, parseStrictSha256Sum } from ${JSON.stringify(stageScriptUrl)};
      assertAllowedGithubHttpsUrl("https://api.github.com/repos/a/b/releases/latest");
      assertAllowedGithubHttpsUrl("https://github.com/a/b/releases/download/v1.0.0/bin");
      assertAllowedGithubHttpsUrl("https://objects.githubusercontent.com/x");
      assertAllowedGithubHttpsUrl("https://release-assets.githubusercontent.com/x");
      assert.throws(() => assertAllowedGithubHttpsUrl("http://github.com/a/b"));
      assert.throws(() => assertAllowedGithubHttpsUrl("https://evil.github.com.attacker.com/x"));
      assert.throws(() => assertAllowedGithubHttpsUrl("https://user:pass@github.com/x"));
      assert.throws(() => assertAllowedGithubHttpsUrl("https://github.com:8443/x"));
      const upper = "A1B2C3D4".repeat(8);
      assert.equal(parseStrictSha256Sum(upper + "  *./networkhelper-core-linux-amd64\\n", "networkhelper-core-linux-amd64"), upper.toLowerCase());
      assert.equal(parseStrictSha256Sum(upper + "  bin\\n" + upper.toLowerCase() + "  bin\\n", "bin"), upper.toLowerCase());
      assert.throws(() => parseStrictSha256Sum(upper + "  bin\\n" + "0".repeat(64) + "  bin\\n", "bin"));
      console.log("stage-sidecars-ok");
    `;
    const probeOut = execFileSync(process.execPath, ["--input-type=module", "-e", probeCode], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect(probeOut).toContain("stage-sidecars-ok");
  });

  it("wires macOS .pkg installer build, collection, checksum verification, and strict LF scripts", () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    expect(workflow).toContain("Build macOS .pkg installer");
    expect(workflow).toContain("bash scripts/build-macos-pkg.sh");
    expect(workflow).toContain("-name '*.pkg'");

    const buildPkgScript = fs.readFileSync(
      path.join(REPO_ROOT, "scripts", "build-macos-pkg.sh"),
      "utf8",
    );
    const postinstallScript = fs.readFileSync(
      path.join(REPO_ROOT, "scripts", "macos-pkg", "postinstall"),
      "utf8",
    );
    expect(buildPkgScript).not.toContain("\r\n");
    expect(postinstallScript).not.toContain("\r\n");
    expect(buildPkgScript).toContain("pkgbuild");
    expect(buildPkgScript).toContain("productbuild");
    expect(buildPkgScript).toContain("BundleIsRelocatable false");
    expect(postinstallScript).toContain("stat -f %u /dev/console");
    expect(postinstallScript).toContain("networkhelper-service");
    expect(postinstallScript).toContain("--allowed-uid");

    // Verify macOS .pkg checksums are strictly validated when .pkg assets are uploaded
    const relWithPkg = makeCompleteRelease("v1.5.7");
    relWithPkg.assets.push(
      { name: "NetworkHelper.Desktop_1.5.7_aarch64.pkg", size: 19_000_000 },
      { name: "NetworkHelper.Desktop_1.5.7_x64.pkg", size: 19_400_000 },
    );
    const sumsMissingPkg = makeCompleteChecksums();
    const failMissingPkg = verifyDraftReleaseAssets(relWithPkg, "v1.5.7", {
      checksums: sumsMissingPkg,
      requireChecksums: true,
    });
    expect(failMissingPkg.ok).toBe(false);
    expect(failMissingPkg.errors.join("\n")).toContain("NetworkHelper.Desktop_1.5.7_aarch64.pkg");

    const sumsWithPkg = {
      ...sumsMissingPkg,
      "SHA256SUMS-aarch64-apple-darwin.txt": [
        sumsMissingPkg["SHA256SUMS-aarch64-apple-darwin.txt"].trim(),
        `${"7".repeat(64)}  NetworkHelper.Desktop_1.5.7_aarch64.pkg`,
      ].join("\n"),
      "SHA256SUMS-x86_64-apple-darwin.txt": [
        sumsMissingPkg["SHA256SUMS-x86_64-apple-darwin.txt"].trim(),
        `${"8".repeat(64)}  NetworkHelper.Desktop_1.5.7_x64.pkg`,
      ].join("\n"),
    };
    const passWithPkg = verifyDraftReleaseAssets(relWithPkg, "v1.5.7", {
      checksums: sumsWithPkg,
      requireChecksums: true,
    });
    expect(passWithPkg.ok).toBe(true);
    expect(passWithPkg.verifiedInstallers["NetworkHelper.Desktop_1.5.7_aarch64.pkg"]).toBe(
      "7".repeat(64),
    );
  });
});
