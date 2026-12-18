import type { ApplyOutcome } from "../types/api";

export type ApplyOutcomeStatus = "failed" | "partial" | "success";

export interface ClassifiedApplyOutcome {
  status: ApplyOutcomeStatus;
  hostsCommitted: boolean;
  detail: string;
  skippedCount: number;
  skippedRules: string[];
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

export function extractSkippedRules(outcome?: {
  skippedNoCandidate?: number;
  skippedRules?: string[];
} | null): { count: number; rules: string[] } {
  const rules = Array.isArray(outcome?.skippedRules)
    ? outcome.skippedRules.map((r) => String(r ?? "").trim()).filter(Boolean)
    : [];
  const rawCount =
    typeof outcome?.skippedNoCandidate === "number" && outcome.skippedNoCandidate > 0
      ? Math.floor(outcome.skippedNoCandidate)
      : 0;
  return { count: Math.max(rawCount, rules.length), rules };
}

export function formatSkippedSummary(
  count: number,
  rules: string[],
  formatLabel?: (count: number, rulesText: string) => string,
): string {
  if (count <= 0 && rules.length === 0) return "";
  const shown = rules.slice(0, 5).join(", ");
  const rulesText = rules.length > 5 ? `${shown} +${rules.length - 5}` : shown;
  if (formatLabel) {
    return formatLabel(count, rulesText);
  }
  return rulesText
    ? `${count} rule(s) skipped (no candidate: ${rulesText})`
    : `${count} rule(s) skipped (no candidate)`;
}

/**
 * Extracts human-readable error/warning details from a Core ApplyOutcome without duplicating
 * messages already embedded inside `warnings`.
 */
export function extractApplyOutcomeDetail(
  outcome?: ApplyOutcome | null,
  formatSkipped?: (count: number, rulesText: string) => string,
): string {
  if (!outcome) return "";
  const parts: string[] = [];
  if (Array.isArray(outcome.warnings)) {
    for (const w of outcome.warnings) {
      appendUniqueDetail(parts, w);
    }
  }
  appendUniqueDetail(parts, outcome.flush?.error);
  appendUniqueDetail(parts, outcome.stateError);
  const skipped = extractSkippedRules(outcome);
  if (skipped.count > 0) {
    appendUniqueDetail(parts, formatSkippedSummary(skipped.count, skipped.rules, formatSkipped));
  }
  return parts.join("; ");
}

/**
 * Classifies a Core ApplyOutcome into three distinct states:
 *   - `failed`: hosts file was NOT committed (`hostsCommitted === false`, or omitted with `success === false` and `!partialSuccess`).
 *   - `partial`: hosts file WAS committed, but a post-commit step (DNS flush, state persistence, warnings) failed or rules were skipped with no candidate.
 *   - `success`: hosts file WAS committed cleanly with no post-commit warnings, skipped rules, or errors.
 */
export function classifyApplyOutcome(
  outcome?: ApplyOutcome | null,
  formatSkipped?: (count: number, rulesText: string) => string,
): ClassifiedApplyOutcome {
  if (!outcome) {
    return { status: "success", hostsCommitted: true, detail: "", skippedCount: 0, skippedRules: [] };
  }
  const skipped = extractSkippedRules(outcome);
  const detail = extractApplyOutcomeDetail(outcome, formatSkipped);
  const hostsCommitted =
    typeof outcome.hostsCommitted === "boolean"
      ? outcome.hostsCommitted
      : Boolean(outcome.success || outcome.partialSuccess);

  if (!hostsCommitted) {
    return {
      status: "failed",
      hostsCommitted: false,
      detail,
      skippedCount: skipped.count,
      skippedRules: skipped.rules,
    };
  }

  const hasWarnings =
    Array.isArray(outcome.warnings) && outcome.warnings.some((w) => Boolean(w && w.trim()));
  const hasPostCommitIssue = Boolean(
    outcome.partialSuccess ||
      outcome.success === false ||
      hasWarnings ||
      skipped.count > 0 ||
      outcome.flush?.status === "failed" ||
      outcome.flush?.error ||
      outcome.stateError,
  );

  if (hasPostCommitIssue) {
    return {
      status: "partial",
      hostsCommitted: true,
      detail,
      skippedCount: skipped.count,
      skippedRules: skipped.rules,
    };
  }

  return {
    status: "success",
    hostsCommitted: true,
    detail,
    skippedCount: 0,
    skippedRules: [],
  };
}
