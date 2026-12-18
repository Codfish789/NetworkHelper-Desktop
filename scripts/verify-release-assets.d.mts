export interface RequiredReleaseAsset {
  id: string;
  label: string;
  test: (name: string) => boolean;
}

export interface PlatformChecksumGroup {
  manifest: string;
  matchesInstaller: (name: string) => boolean;
}

export interface ParsedSha256Entry {
  hash: string;
  filename: string;
}

export interface ParseSha256SumsResult {
  ok: boolean;
  entries: ParsedSha256Entry[];
  errors: string[];
}

export interface VerifyChecksumManifestsResult {
  ok: boolean;
  errors: string[];
  verifiedInstallers: Record<string, string>;
}

export interface VerifyDraftReleaseOptions {
  checksums?: Record<string, string>;
  requireChecksums?: boolean;
}

export interface VerifyDraftReleaseResult {
  ok: boolean;
  errors: string[];
  missing: string[];
  matched: Record<string, string>;
  verifiedInstallers: Record<string, string>;
}

export const REQUIRED_RELEASE_ASSETS: RequiredReleaseAsset[];
export const PLATFORM_CHECKSUM_GROUPS: PlatformChecksumGroup[];

export function parseSha256SumsText(text: string, manifestName?: string): ParseSha256SumsResult;

export function verifyChecksumManifests(
  assetNames: string[],
  checksums: Record<string, string>,
): VerifyChecksumManifestsResult;

export function verifyDraftReleaseAssets(
  release: unknown,
  expectedTag: string,
  options?: VerifyDraftReleaseOptions,
): VerifyDraftReleaseResult;
