import { describe, expect, it } from "vitest";
import { DEMO_SNAPSHOT } from "../services/demoData";
import {
  buildIpAutoUpdatePatch,
  buildLoggingPatch,
  buildSchedulerPatch,
  buildSpeedTestPatch,
  diffFields,
  extractIpAutoUpdateSettings,
  extractLoggingSettings,
  extractSchedulerSettings,
  extractSpeedTestSettings,
  reconcileConfigConflict,
  type LoggingSettingsValues,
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
      intervalSec: 3600,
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
});
