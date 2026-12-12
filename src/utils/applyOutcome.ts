import type { ApplyOutcome } from "../types/api";

export type ApplyOutcomeStatus = "failed" | "partial" | "success";

export interface ClassifiedApplyOutcome {
  status: ApplyOutcomeStatus;
  hostsCommitted: boolean;
  detail: string;
}

function appendUniqueDetail(parts: string[], candidate?: string): void {
  const trimmed = typeof candidate === "string" ? candidate.trim() : "";
  if (!trimmed) return;
  const lower = trimmed.toLowerCase();
  if (parts.some((existing) => existing.toLowerCase().includes(lower))) {
    return;
  }
  parts.push(trimmed);
}

/**
 * Extracts human-readable error/warning details from a Core ApplyOutcome without duplicating
 * messages already embedded inside `warnings`.
 */
export function extractApplyOutcomeDetail(outcome?: ApplyOutcome | null): string {
  if (!outcome) return "";
  const parts: string[] = [];
  if (Array.isArray(outcome.warnings)) {
    for (const w of outcome.warnings) {
      appendUniqueDetail(parts, w);
    }
  }
  appendUniqueDetail(parts, outcome.hostsError);
  appendUniqueDetail(parts, outcome.flushError);
  appendUniqueDetail(parts, outcome.flush?.error);
  appendUniqueDetail(parts, outcome.stateError);
  return parts.join("; ");
}

/**
 * Classifies a Core ApplyOutcome into three distinct states:
 *   - `failed`: hosts file was NOT committed (`hostsCommitted === false`, or omitted with `success === false` and `!partialSuccess`).
 *   - `partial`: hosts file WAS committed, but a post-commit step (DNS flush, state persistence, warnings) failed or reported warnings.
 *   - `success`: hosts file WAS committed cleanly with no post-commit warnings or errors.
 */
export function classifyApplyOutcome(outcome?: ApplyOutcome | null): ClassifiedApplyOutcome {
  if (!outcome) {
    return { status: "success", hostsCommitted: true, detail: "" };
  }
  const detail = extractApplyOutcomeDetail(outcome);
  const hostsCommitted =
    typeof outcome.hostsCommitted === "boolean"
      ? outcome.hostsCommitted
      : Boolean(outcome.success || outcome.partialSuccess);

  if (!hostsCommitted) {
    return { status: "failed", hostsCommitted: false, detail };
  }

  const hasWarnings =
    Array.isArray(outcome.warnings) && outcome.warnings.some((w) => Boolean(w && w.trim()));
  const hasPostCommitIssue = Boolean(
    outcome.partialSuccess ||
      outcome.success === false ||
      hasWarnings ||
      outcome.flush?.status === "failed" ||
      outcome.flush?.error ||
      outcome.flushError ||
      outcome.stateError,
  );

  if (hasPostCommitIssue) {
    return { status: "partial", hostsCommitted: true, detail };
  }

  return { status: "success", hostsCommitted: true, detail };
}
