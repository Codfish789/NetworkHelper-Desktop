// @vitest-environment node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyDraftReleaseAssets } from "../scripts/verify-release-assets.mjs";

const REPO_ROOT = path.resolve(__dirname, "..");

function makeCompleteRelease(tag = "v1.5.7") {
  return {
    tagName: tag,
    isDraft: true,
    assets: [
      { name: "NetworkHelper.Desktop_1.5.7_x64-setup.exe", size: 18_500_000 },
      { name: "SHA256SUMS-x86_64-pc-windows-msvc.txt", size: 120 },
      { name: "NetworkHelper.Desktop_1.5.7_aarch64.dmg", size: 17_200_000 },
      { name: "SHA256SUMS-aarch64-apple-darwin.txt", size: 118 },
      { name: "NetworkHelper.Desktop_1.5.7_amd64.AppImage", size: 22_100_000 },
      { name: "NetworkHelper.Desktop_1.5.7_amd64.deb", size: 14_300_000 },
      { name: "NetworkHelper.Desktop_1.5.7-1.x86_64.rpm", size: 14_400_000 },
      { name: "SHA256SUMS-x86_64-unknown-linux-gnu.txt", size: 340 },
    ],
  };
}

describe("release workflow pre-publish verification", () => {
  it("accepts a complete draft release containing installers and checksums for all three platforms", () => {
    const result = verifyDraftReleaseAssets(makeCompleteRelease("v1.5.7"), "v1.5.7");
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.missing).toEqual([]);
    expect(Object.keys(result.matched)).toHaveLength(8);
  });

  it("rejects releases with missing platform artifacts, missing checksums, zero-byte files, non-draft state, or tag mismatch", () => {
    const missingWinAndMacSums = makeCompleteRelease("v1.5.7");
    missingWinAndMacSums.assets = missingWinAndMacSums.assets.filter(
      (a) =>
        !a.name.endsWith(".exe") &&
        a.name !== "SHA256SUMS-aarch64-apple-darwin.txt" &&
        !a.name.endsWith(".rpm"),
    );
    const missingRes = verifyDraftReleaseAssets(missingWinAndMacSums, "v1.5.7");
    expect(missingRes.ok).toBe(false);
    expect(missingRes.missing).toEqual([
      "Windows installer (*.exe)",
      "SHA256SUMS-aarch64-apple-darwin.txt",
      "Linux RPM package (*.rpm)",
    ]);

    const emptyAsset = makeCompleteRelease("v1.5.7");
    emptyAsset.assets[0].size = 0;
    const emptyRes = verifyDraftReleaseAssets(emptyAsset, "v1.5.7");
    expect(emptyRes.ok).toBe(false);
    expect(emptyRes.missing).toContain("Windows installer (*.exe)");

    const published = { ...makeCompleteRelease("v1.5.7"), isDraft: false };
    const pubRes = verifyDraftReleaseAssets(published, "v1.5.7");
    expect(pubRes.ok).toBe(false);
    expect(pubRes.errors.join("\n")).toMatch(/not in draft state/i);

    const wrongTag = makeCompleteRelease("v1.5.6");
    const tagRes = verifyDraftReleaseAssets(wrongTag, "v1.5.7");
    expect(tagRes.ok).toBe(false);
    expect(tagRes.errors.join("\n")).toMatch(/tag mismatch/i);
  });

  it("configures publish-release with GH_REPO, explicit --repo flags, and a working inline asset gate outside a git repo", () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const publishIdx = workflow.indexOf("publish-release:");
    expect(publishIdx).toBeGreaterThan(-1);
    const publishJob = workflow.slice(publishIdx);

    expect(publishJob).toContain("GH_REPO: ${{ github.repository }}");
    expect(publishJob).toContain('gh release view "$RELEASE_TAG" --repo "$GH_REPO" --json isDraft,tagName,assets');
    expect(publishJob).toContain('gh release edit "$RELEASE_TAG" --repo "$GH_REPO" --draft=false');

    // Extract and run the exact inline Node verification script from publish-release inside an empty non-git directory
    const scriptMatch = publishJob.match(/node -e '([\s\S]*?)'\r?\n\s*- name: Publish Draft GitHub Release/);
    expect(scriptMatch, "publish-release inline verification script must exist").not.toBeNull();
    const inlineScript = scriptMatch![1];

    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "nh-release-verify-"));
    try {
      const okOut = execFileSync(process.execPath, ["-e", inlineScript], {
        cwd: emptyDir,
        encoding: "utf8",
        input: JSON.stringify(makeCompleteRelease("v1.5.7")),
        env: {
          ...process.env,
          RELEASE_TAG: "v1.5.7",
          GH_REPO: "Codfish789/NetworkHelper-Desktop",
        },
      });
      expect(okOut).toContain("Verified draft release v1.5.7 on Codfish789/NetworkHelper-Desktop");

      const incomplete = makeCompleteRelease("v1.5.7");
      incomplete.assets = incomplete.assets.filter((a) => !a.name.endsWith(".dmg"));
      let failStderr = "";
      let exitCode = 0;
      try {
        execFileSync(process.execPath, ["-e", inlineScript], {
          cwd: emptyDir,
          encoding: "utf8",
          input: JSON.stringify(incomplete),
          env: {
            ...process.env,
            RELEASE_TAG: "v1.5.7",
            GH_REPO: "Codfish789/NetworkHelper-Desktop",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (err: unknown) {
        const e = err as { status?: number; stderr?: string };
        exitCode = e.status ?? 1;
        failStderr = String(e.stderr ?? "");
      }
      expect(exitCode).toBe(1);
      expect(failStderr).toContain("macOS installer (*.dmg)");
      expect(failStderr).toContain("Leaving release in draft state.");
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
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
  });
});
