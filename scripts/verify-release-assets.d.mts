export interface RequiredReleaseAsset {
  id: string;
  label: string;
  test: (name: string) => boolean;
}

export interface VerifyDraftReleaseResult {
  ok: boolean;
  errors: string[];
  missing: string[];
  matched: Record<string, string>;
}

export const REQUIRED_RELEASE_ASSETS: RequiredReleaseAsset[];

export function verifyDraftReleaseAssets(
  release: unknown,
  expectedTag: string,
): VerifyDraftReleaseResult;
