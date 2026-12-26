import { describe, expect, it, vi } from "vitest";
import { DEMO_SNAPSHOT } from "../services/demoData";
import {
  buildAdvancedPatch,
  buildIpAutoUpdatePatch,
  buildLoggingPatch,
  buildSchedulerPatch,
  buildSpeedTestPatch,
  diffFields,
  executeConfigGroupSaveWithRebase,
  extractAdvancedSettings,
  extractIpAutoUpdateSettings,
  extractLoggingSettings,
  extractSchedulerSettings,
  extractSpeedTestSettings,
  reconcileConfigConflict,
  type LoggingSettingsValues,
  type SpeedTestSettingsValues,
} from "./configDraft";

describe("configDraft diffing, extraction, and 3-way conflict reconciliation", () => {
  it("extracts scheduler settings from snapshot.config.scheduler over stale stopped runtime values", () => {
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.config = {
      ...snap.config,
      scheduler: {
        autoStart: false,
        refreshIntervalSec: 567,
        healthCheckSec: 0,
      },
    };
    snap.scheduler = {
      ...snap.scheduler,
      running: false,
      refreshIntervalSec: 123,
      healthCheckSec: 456,
    };

    expect(extractSchedulerSettings(snap)).toEqual({
      autoStart: false,
      refreshIntervalSec: 567,
      healthCheckSec: 0,
    });
  });

  it("produces minimal patches containing only changed fields across all four groups", () => {
    const schedDiff = diffFields(
      { autoStart: false, refreshIntervalSec: 0, healthCheckSec: 300 },
      { autoStart: false, refreshIntervalSec: 0, healthCheckSec: 600 },
    );
    expect(buildSchedulerPatch(schedDiff)).toEqual({ healthCheckSec: 600 });

    const speedDiff = diffFields(
      { enabled: true, intervalSec: 3600, applyOnSuccess: false },
      { enabled: true, intervalSec: 1800, applyOnSuccess: false },
    );
    expect(buildSpeedTestPatch(speedDiff)).toEqual({
      speedTestSchedule: { intervalSec: 1800 },
    });

    const ipDiff = diffFields(
      {
        enabled: true,
        intervalSec: 3600,
        attemptsPerInterval: 3,
        retryBackoffSec: 30,
        probeOnUpdate: true,
        applyOnUpdate: false,
      },
      {
        enabled: true,
        intervalSec: 3600,
        attemptsPerInterval: 5,
        retryBackoffSec: 30,
        probeOnUpdate: true,
        applyOnUpdate: true,
      },
    );
    expect(buildIpAutoUpdatePatch(ipDiff)).toEqual({
      ipAutoUpdate: { attemptsPerInterval: 5, applyOnUpdate: true },
    });

    const logBase: LoggingSettingsValues = { logLevel: "info", logFileEnabled: true };
    const logDraft: LoggingSettingsValues = { logLevel: "debug", logFileEnabled: true };
    const logDiff = diffFields(logBase, logDraft);
    expect(buildLoggingPatch(logDiff)).toEqual({ logLevel: "debug" });
  });

  it("rebases disjoint concurrent edits cleanly so both clients' changes survive", () => {
    const base = { enabled: true, intervalSec: 3600, applyOnSuccess: false };
    const draft = { enabled: true, intervalSec: 1800, applyOnSuccess: false };
    const remote = { enabled: true, intervalSec: 3600, applyOnSuccess: true };

    const result = reconcileConfigConflict(base, draft, remote);
    expect(result).toEqual({
      kind: "rebase",
      conflictingFields: [],
      mergedDraft: { enabled: true, intervalSec: 1800, applyOnSuccess: true },
      retryDiff: { intervalSec: 1800 },
    });
  });

  it("detects true same-field conflicts while preserving local draft and merging non-conflicting remote edits", () => {
    const base = { enabled: true, intervalSec: 3600, applyOnSuccess: false };
    const draft = { enabled: true, intervalSec: 1800, applyOnSuccess: false };
    const remote = { enabled: true, intervalSec: 900, applyOnSuccess: true };

    const result = reconcileConfigConflict(base, draft, remote);
    expect(result).toEqual({
      kind: "conflict",
      conflictingFields: ["intervalSec"],
      mergedDraft: { enabled: true, intervalSec: 1800, applyOnSuccess: true },
      retryDiff: { intervalSec: 1800 },
    });
  });

  it("treats convergent edits to the same value as a clean noop", () => {
    const base: LoggingSettingsValues = { logLevel: "info", logFileEnabled: true };
    const draft: LoggingSettingsValues = { logLevel: "debug", logFileEnabled: true };
    const remote: LoggingSettingsValues = { logLevel: "debug", logFileEnabled: false };

    const result = reconcileConfigConflict(base, draft, remote);
    expect(result).toEqual({
      kind: "noop",
      conflictingFields: [],
      mergedDraft: { logLevel: "debug", logFileEnabled: false },
      retryDiff: {},
    });
  });

  it("extracts speed test, ip auto-update, and logging settings consistently from snapshot.config", () => {
    const snap = structuredClone(DEMO_SNAPSHOT);
    expect(extractSpeedTestSettings(snap)).toEqual({
      enabled: true,
      intervalSec: 3600,
      applyOnSuccess: false,
    });
    expect(extractIpAutoUpdateSettings(snap)).toEqual({
      enabled: true,
      intervalSec: 21600,
      attemptsPerInterval: 3,
      retryBackoffSec: 30,
      probeOnUpdate: true,
      applyOnUpdate: false,
    });
    expect(extractLoggingSettings(snap)).toEqual({
      logLevel: "info",
      logFileEnabled: true,
    });
  });

  it("syncs baseVersion on afterPatch failure and retries afterPatch on empty diff and noop conflict", async () => {
    const initialSnap = structuredClone(DEMO_SNAPSHOT);
    initialSnap.configVersion = 12;
    initialSnap.config = {
      ...initialSnap.config,
      speedTestSchedule: { enabled: false, intervalSec: 3600, applyOnSuccess: false },
    };
    initialSnap.speedTestSchedule = {
      ...initialSnap.speedTestSchedule!,
      enabled: false,
      running: false,
      intervalSec: 3600,
      applyOnSuccess: false,
    };

    let serverSnap = structuredClone(initialSnap);
    const toasts: { tone: string; message: string }[] = [];
    const patchConfig = vi.fn(async (payload: Record<string, unknown>) => {
      if (payload.expectedVersion !== serverSnap.configVersion) {
        throw new Error("[VERSION_CONFLICT] stale version");
      }
      serverSnap = structuredClone(serverSnap);
      serverSnap.configVersion += 1;
      serverSnap.config = {
        ...serverSnap.config,
        speedTestSchedule: {
          ...(serverSnap.config?.speedTestSchedule as Record<string, unknown>),
          ...(payload.speedTestSchedule as Record<string, unknown>),
        },
      };
      serverSnap.speedTestSchedule = {
        ...serverSnap.speedTestSchedule!,
        enabled: Boolean((serverSnap.config.speedTestSchedule as { enabled: boolean }).enabled),
      };
    });
    const fetchLatestSnapshot = vi.fn(async () => structuredClone(serverSnap));
    const afterPatch = vi
      .fn<
        (ctx: {
          diff: Partial<SpeedTestSettingsValues>;
          appliedValues: SpeedTestSettingsValues;
        }) => Promise<void>
      >()
      // 1st attempt: patchConfig succeeds (v12 -> v13), afterPatch throws VERSION_CONFLICT-like runtime error.
      .mockRejectedValueOnce(new Error("VERSION_CONFLICT in runtime worker"))
      // 2nd attempt (retry with synced baseVersion=13, empty diff): succeeds.
      .mockResolvedValueOnce(undefined)
      // 3rd attempt (stale caller baseVersion=12 -> noop conflict): succeeds.
      .mockResolvedValueOnce(undefined);

    const baseOpts = {
      extract: extractSpeedTestSettings,
      buildPatch: buildSpeedTestPatch,
      fieldLabels: {
        enabled: "enabled",
        intervalSec: "intervalSec",
        applyOnSuccess: "applyOnSuccess",
      } as Record<keyof SpeedTestSettingsValues, string>,
      successToastKey: "toast.automationSaved",
      afterPatch,
      patchConfig,
      fetchLatestSnapshot,
      getCurrentSnapshot: () => serverSnap,
      pushToast: (tone: string, message: string) => toasts.push({ tone, message }),
      translate: (key: string, vars?: Record<string, string | number>) =>
        vars ? `${key}:${JSON.stringify(vars)}` : key,
    };

    const baseValues: SpeedTestSettingsValues = {
      enabled: false,
      intervalSec: 3600,
      applyOnSuccess: false,
    };
    const draftValues: SpeedTestSettingsValues = {
      enabled: true,
      intervalSec: 3600,
      applyOnSuccess: false,
    };

    // 1. patchConfig commits v13, afterPatch fails -> returns `partial` with updated version 13 (never stale 12, never re-patches).
    const res1 = await executeConfigGroupSaveWithRebase({
      ...baseOpts,
      submission: { baseVersion: 12, baseValues, draftValues },
    });
    expect(patchConfig).toHaveBeenCalledTimes(1);
    expect(afterPatch).toHaveBeenCalledTimes(1);
    expect(res1).toEqual({
      status: "partial",
      version: 13,
      values: draftValues,
      error: "VERSION_CONFLICT in runtime worker",
    });
    expect(toasts[0]?.tone).toBe("warn");
    expect(toasts[0]?.message).toContain("toast.settingsSavedRuntimeFailed");

    // 2. Retry with synced baseVersion=13 & matching baseValues/draftValues -> skips patchConfig, STILL runs afterPatch!
    const res2 = await executeConfigGroupSaveWithRebase({
      ...baseOpts,
      submission: { baseVersion: 13, baseValues: draftValues, draftValues },
    });
    expect(patchConfig).toHaveBeenCalledTimes(1);
    expect(afterPatch).toHaveBeenCalledTimes(2);
    expect(res2).toEqual({ status: "saved", version: 13, values: draftValues });
    expect(toasts[1]).toEqual({ tone: "success", message: "toast.automationSaved" });

    // 3. Stale caller with baseVersion=12 hits VERSION_CONFLICT -> reconcile returns `noop` -> STILL runs afterPatch!
    const res3 = await executeConfigGroupSaveWithRebase({
      ...baseOpts,
      submission: { baseVersion: 12, baseValues, draftValues },
    });
    expect(patchConfig).toHaveBeenCalledTimes(2);
    expect(afterPatch).toHaveBeenCalledTimes(3);
    expect(afterPatch).toHaveBeenLastCalledWith(
      expect.objectContaining({
        diff: { enabled: true },
        appliedValues: draftValues,
      }),
    );
    expect(res3).toEqual({ status: "saved", version: 13, values: draftValues });
  });

  it("extracts and patches advanced settings with array-aware diffing and conflict reconciliation", () => {
    const snap = structuredClone(DEMO_SNAPSHOT);
    const base = extractAdvancedSettings(snap);
    expect(base.preferFamily).toBe("dual");
    expect(base.logMaxFileMB).toBe(10);
    expect(base.logMaxBackups).toBe(5);
    expect(base.proxyListen).toBe("127.0.0.1:443");
    expect(base.proxyHttpListen).toBe("127.0.0.1:80");
    expect(base.loopbackIP).toBe("127.0.0.1");
    expect(base.dnsServerEnabled).toBe(false);

    // Equal array copies produce an empty diff
    expect(diffFields(base, { ...base, customFeedUrls: [...base.customFeedUrls] })).toEqual({});

    const draft = {
      ...base,
      preferFamily: "ipv4_only" as const,
      customFeedUrls: ["https://example.com/ips.txt"],
      proxyListen: "127.0.0.1:8443",
      proxyHttpListen: "off",
      loopbackIP: "127.0.0.2",
      dnsServerEnabled: true,
      dnsServerListen: "127.0.0.1:5353",
      proxyResponseHeaderTimeoutSec: 45,
    };
    expect(buildAdvancedPatch(diffFields(base, draft))).toEqual({
      preferFamily: "ipv4_only",
      proxyListen: "127.0.0.1:8443",
      proxyHttpListen: "off",
      proxyResponseHeaderTimeoutSec: 45,
      loopbackIP: "127.0.0.2",
      ipAutoUpdate: { customFeedUrls: ["https://example.com/ips.txt"] },
      dnsServer: { enabled: true, listen: "127.0.0.1:5353" },
    });

    const remote = { ...base, logMaxFileMB: 25 };
    const rebased = reconcileConfigConflict(base, draft, remote);
    expect(rebased.kind).toBe("rebase");
    expect(rebased.mergedDraft.logMaxFileMB).toBe(25);
    expect(rebased.mergedDraft.proxyListen).toBe("127.0.0.1:8443");
    expect(rebased.mergedDraft.proxyHttpListen).toBe("off");
    expect(rebased.mergedDraft.loopbackIP).toBe("127.0.0.2");
    expect(rebased.mergedDraft.customFeedUrls).toEqual(["https://example.com/ips.txt"]);

    const conflict = reconcileConfigConflict(
      base,
      { ...base, proxyListen: "127.0.0.1:8443" },
      { ...base, proxyListen: "127.0.0.1:9443", loopbackIP: "127.0.0.3" },
    );
    expect(conflict.kind).toBe("conflict");
    expect(conflict.conflictingFields).toEqual(["proxyListen"]);
    expect(conflict.mergedDraft.proxyListen).toBe("127.0.0.1:8443");
    expect(conflict.mergedDraft.loopbackIP).toBe("127.0.0.3");

    const convergent = reconcileConfigConflict(
      base,
      { ...base, customFeedUrls: ["https://example.com/ips.txt"] },
      { ...base, customFeedUrls: ["https://example.com/ips.txt"] },
    );
    expect(convergent.kind).toBe("noop");

    // Phase-4 DNS fields extraction, patching, and array-aware conflict rebase
    expect(base.dnsAutoConfigureSystemDns).toBe(false);
    expect(base.dnsAllowPrivateForward).toBe(true);
    expect(base.dnsPrivateDomains).toContain("local");

    const phase4Draft = {
      ...base,
      dnsServerEnabled: true,
      dnsServerListen: "[::1]:53",
      dnsAutoConfigureSystemDns: true,
      dnsAllowPrivateForward: false,
      dnsPrivateDomains: ["local", "office.internal"],
    };
    expect(buildAdvancedPatch(diffFields(base, phase4Draft))).toEqual({
      dnsServer: {
        enabled: true,
        listen: "[::1]:53",
        autoConfigureSystemDns: true,
        allowPrivateForward: false,
        privateDomains: ["local", "office.internal"],
      },
    });

    // Phase-5 outboundInterface extraction and minimal patch
    expect(base.outboundInterface).toBe("");
    expect(buildAdvancedPatch(diffFields(base, { ...base, outboundInterface: "Ethernet" }))).toEqual(
      { outboundInterface: "Ethernet" },
    );
  });
});
