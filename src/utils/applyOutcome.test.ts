import { describe, expect, it } from "vitest";
import { classifyApplyOutcome, extractApplyOutcomeDetail } from "./applyOutcome";

describe("applyOutcome classification", () => {
  it("classifies uncommitted writes as failed", () => {
    const explicit = classifyApplyOutcome({
      action: "manual",
      success: false,
      hostsCommitted: false,
      hostsError: "hosts file locked",
    });
    expect(explicit).toEqual({
      status: "failed",
      hostsCommitted: false,
      detail: "hosts file locked",
    });

    const legacy = classifyApplyOutcome({
      action: "apply",
      success: false,
      hostsError: "hosts file is read-only",
    });
    expect(legacy).toEqual({
      status: "failed",
      hostsCommitted: false,
      detail: "hosts file is read-only",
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
