import { describe, expect, it } from "vitest";
import { classifyApplyOutcome, extractApplyOutcomeDetail } from "./applyOutcome";

describe("applyOutcome classification", () => {
  it("classifies uncommitted writes as failed", () => {
    const explicit = classifyApplyOutcome({
      action: "manual",
      success: false,
      hostsCommitted: false,
      warnings: ["hosts file locked"],
    });
    expect(explicit).toEqual({
      status: "failed",
      hostsCommitted: false,
      detail: "hosts file locked",
      skippedCount: 0,
      skippedRules: [],
    });

    const uncommitted = classifyApplyOutcome({
      action: "apply",
      success: false,
      hostsCommitted: false,
      stateError: "hosts file is read-only",
    });
    expect(uncommitted).toEqual({
      status: "failed",
      hostsCommitted: false,
      detail: "hosts file is read-only",
      skippedCount: 0,
      skippedRules: [],
    });
  });

  it("classifies committed writes with post-commit failures or warnings as partial", () => {
    const stateErr = classifyApplyOutcome({
      action: "manual",
      success: false,
      hostsCommitted: true,
      partialSuccess: true,
      stateError: "disk full",
      warnings: ["state.json update failed: disk full"],
    });
    expect(stateErr.status).toBe("partial");
    expect(stateErr.hostsCommitted).toBe(true);
    expect(stateErr.detail).toBe("state.json update failed: disk full");

    const flushErr = classifyApplyOutcome({
      action: "apply",
      success: false,
      hostsCommitted: true,
      flush: { status: "failed", error: "dns responder unavailable" },
    });
    expect(flushErr).toEqual({
      status: "partial",
      hostsCommitted: true,
      detail: "dns responder unavailable",
      skippedCount: 0,
      skippedRules: [],
    });

    const warningsOnly = classifyApplyOutcome({
      action: "restore",
      success: true,
      hostsCommitted: true,
      partialSuccess: false,
      warnings: ["DNS cache flush skipped"],
    });
    expect(warningsOnly).toEqual({
      status: "partial",
      hostsCommitted: true,
      detail: "DNS cache flush skipped",
      skippedCount: 0,
      skippedRules: [],
    });

    const skippedOnly = classifyApplyOutcome(
      {
        action: "apply",
        success: true,
        hostsCommitted: true,
        skippedNoCandidate: 2,
        skippedRules: ["rule-a", "rule-b"],
      },
      (count, rules) => `${count} skipped (${rules})`,
    );
    expect(skippedOnly).toEqual({
      status: "partial",
      hostsCommitted: true,
      detail: "2 skipped (rule-a, rule-b)",
      skippedCount: 2,
      skippedRules: ["rule-a", "rule-b"],
    });
  });

  it("classifies clean committed writes as success and deduplicates details", () => {
    expect(
      classifyApplyOutcome({
        action: "manual",
        success: true,
        hostsCommitted: true,
        partialSuccess: false,
      }),
    ).toEqual({
      status: "success",
      hostsCommitted: true,
      detail: "",
      skippedCount: 0,
      skippedRules: [],
    });

    expect(
      extractApplyOutcomeDetail({
        action: "manual",
        success: false,
        hostsCommitted: true,
        partialSuccess: true,
        flush: { status: "failed", error: "timeout" },
        stateError: "permission denied",
        warnings: ["DNS cache flush failed: timeout"],
      }),
    ).toBe("DNS cache flush failed: timeout; permission denied");
  });
});
