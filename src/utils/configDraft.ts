import type { CoreSnapshot } from "../types/api";

export interface SchedulerSettingsValues {
  autoStart: boolean;
  refreshIntervalSec: number;
  healthCheckSec: number;
}

export interface SpeedTestSettingsValues {
  enabled: boolean;
  intervalSec: number;
  applyOnSuccess: boolean;
}

export interface IpAutoUpdateSettingsValues {
  enabled: boolean;
  intervalSec: number;
  attemptsPerInterval: number;
  retryBackoffSec: number;
  probeOnUpdate: boolean;
  applyOnUpdate: boolean;
}

export type LogLevelSettingValue = "debug" | "info" | "warn" | "error";

export interface LoggingSettingsValues {
  logLevel: LogLevelSettingValue;
  logFileEnabled: boolean;
}

export interface ConfigGroupSubmission<T extends object> {
  baseVersion: number;
  baseValues: T;
  draftValues: T;
}

export type ConfigSaveResult<T extends object> =
  | {
      status: "saved";
      version: number;
      values: T;
    }
  | {
      status: "conflict";
      baseVersion: number;
      baseValues: T;
      mergedDraft: T;
      conflictingFields: (keyof T)[];
    };

export interface ReconcileResult<T extends object> {
  kind: "rebase" | "noop" | "conflict";
  conflictingFields: (keyof T)[];
  mergedDraft: T;
  retryDiff: Partial<T>;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

export function extractSchedulerSettings(snapshot: CoreSnapshot): SchedulerSettingsValues {
  const cfgSched = asRecord(snapshot.config?.scheduler);
  const refreshIntervalSec =
    typeof cfgSched?.refreshIntervalSec === "number"
      ? cfgSched.refreshIntervalSec
      : snapshot.scheduler.refreshIntervalSec;
  const healthCheckSec =
    typeof cfgSched?.healthCheckSec === "number"
      ? cfgSched.healthCheckSec
      : snapshot.scheduler.healthCheckSec;
  const autoStart =
    typeof cfgSched?.autoStart === "boolean"
      ? cfgSched.autoStart
      : Boolean(snapshot.scheduler.running);
  return { autoStart, refreshIntervalSec, healthCheckSec };
}

export function extractSpeedTestSettings(snapshot: CoreSnapshot): SpeedTestSettingsValues {
  const cfgSpeed = asRecord(snapshot.config?.speedTestSchedule);
  const st = snapshot.speedTestSchedule;
  return {
    enabled:
      typeof cfgSpeed?.enabled === "boolean"
        ? cfgSpeed.enabled
        : Boolean(st?.enabled ?? st?.running ?? false),
    intervalSec:
      typeof cfgSpeed?.intervalSec === "number"
        ? cfgSpeed.intervalSec
        : (st?.intervalSec ?? 3600),
    applyOnSuccess:
      typeof cfgSpeed?.applyOnSuccess === "boolean"
        ? cfgSpeed.applyOnSuccess
        : Boolean(st?.applyOnSuccess ?? false),
  };
}

export function extractIpAutoUpdateSettings(snapshot: CoreSnapshot): IpAutoUpdateSettingsValues {
  const cfgIp = asRecord(snapshot.config?.ipAutoUpdate);
  const st = snapshot.ipAutoUpdate;
  return {
    enabled:
      typeof cfgIp?.enabled === "boolean"
        ? cfgIp.enabled
        : Boolean(st?.enabled ?? st?.running ?? false),
    intervalSec:
      typeof cfgIp?.intervalSec === "number"
        ? cfgIp.intervalSec
        : (st?.intervalSec ?? 3600),
    attemptsPerInterval:
      typeof cfgIp?.attemptsPerInterval === "number"
        ? cfgIp.attemptsPerInterval
        : (st?.attemptsPerInterval ?? 3),
    retryBackoffSec:
      typeof cfgIp?.retryBackoffSec === "number"
        ? cfgIp.retryBackoffSec
        : (st?.retryBackoffSec ?? 30),
    probeOnUpdate:
      typeof cfgIp?.probeOnUpdate === "boolean"
        ? cfgIp.probeOnUpdate
        : Boolean(st?.probeOnUpdate ?? true),
    applyOnUpdate:
      typeof cfgIp?.applyOnUpdate === "boolean"
        ? cfgIp.applyOnUpdate
        : Boolean(st?.applyOnUpdate ?? false),
  };
}

export function normalizeLogLevelValue(raw?: unknown): LogLevelSettingValue {
  const lv = String(raw ?? "info").toLowerCase();
  if (lv === "debug" || lv === "trace") return "debug";
  if (lv === "warn" || lv === "warning") return "warn";
  if (lv === "error") return "error";
  return "info";
}

export function extractLoggingSettings(snapshot: CoreSnapshot): LoggingSettingsValues {
  const cfgLog = asRecord(snapshot.config?.logging);
  const logLevel = normalizeLogLevelValue(
    typeof cfgLog?.level === "string" ? cfgLog.level : snapshot.logging?.level,
  );
  const logFileEnabled =
    typeof cfgLog?.fileEnabled === "boolean"
      ? cfgLog.fileEnabled
      : Boolean(snapshot.logging?.fileEnabled ?? true);
  return { logLevel, logFileEnabled };
}

/**
 * Returns a minimal object containing ONLY keys whose values changed between `base` and `draft`.
 */
export function diffFields<T extends object>(base: T, draft: T): Partial<T> {
  const diff: Partial<T> = {};
  for (const key of Object.keys(draft) as (keyof T)[]) {
    if (!Object.is(draft[key], base[key])) {
      diff[key] = draft[key];
    }
  }
  return diff;
}

export function hasDiff<T extends object>(diff: Partial<T>): boolean {
  return Object.keys(diff).length > 0;
}

/**
 * Performs a field-by-field 3-way reconciliation on `VERSION_CONFLICT`:
 * - Untouched local fields adopt the latest remote values.
 * - Locally edited fields untouched remotely are preserved for automatic retry (`rebase`).
 * - Fields edited by both clients to identical values converge without conflict.
 * - Fields edited locally AND changed remotely to a different value are flagged as `conflict`,
 *   while preserving the user's draft values and merging all non-conflicting remote edits.
 */
export function reconcileConfigConflict<T extends object>(
  base: T,
  draft: T,
  remote: T,
): ReconcileResult<T> {
  const mergedDraft = { ...remote };
  const retryDiff: Partial<T> = {};
  const conflictingFields: (keyof T)[] = [];

  for (const key of Object.keys(draft) as (keyof T)[]) {
    const localChanged = !Object.is(draft[key], base[key]);
    if (!localChanged) {
      mergedDraft[key] = remote[key];
      continue;
    }

    const remoteChanged = !Object.is(remote[key], base[key]);
    if (!remoteChanged) {
      mergedDraft[key] = draft[key];
      retryDiff[key] = draft[key];
    } else if (Object.is(draft[key], remote[key])) {
      mergedDraft[key] = remote[key];
    } else {
      conflictingFields.push(key);
      mergedDraft[key] = draft[key];
      retryDiff[key] = draft[key];
    }
  }

  if (conflictingFields.length > 0) {
    return {
      kind: "conflict",
      conflictingFields,
      mergedDraft,
      retryDiff,
    };
  }

  if (Object.keys(retryDiff).length === 0) {
    return {
      kind: "noop",
      conflictingFields: [],
      mergedDraft,
      retryDiff: {},
    };
  }

  return {
    kind: "rebase",
    conflictingFields: [],
    mergedDraft,
    retryDiff,
  };
}

export function isVersionConflictError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return msg.includes("VERSION_CONFLICT");
}

export function buildSchedulerPatch(
  diff: Partial<SchedulerSettingsValues>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (diff.autoStart !== undefined) patch.autoStart = diff.autoStart;
  if (diff.refreshIntervalSec !== undefined) patch.refreshIntervalSec = diff.refreshIntervalSec;
  if (diff.healthCheckSec !== undefined) patch.healthCheckSec = diff.healthCheckSec;
  return patch;
}

export function buildSpeedTestPatch(
  diff: Partial<SpeedTestSettingsValues>,
): Record<string, unknown> {
  const inner: Record<string, unknown> = {};
  if (diff.enabled !== undefined) inner.enabled = diff.enabled;
  if (diff.intervalSec !== undefined) inner.intervalSec = diff.intervalSec;
  if (diff.applyOnSuccess !== undefined) inner.applyOnSuccess = diff.applyOnSuccess;
  return Object.keys(inner).length > 0 ? { speedTestSchedule: inner } : {};
}

export function buildIpAutoUpdatePatch(
  diff: Partial<IpAutoUpdateSettingsValues>,
): Record<string, unknown> {
  const inner: Record<string, unknown> = {};
  if (diff.enabled !== undefined) inner.enabled = diff.enabled;
  if (diff.intervalSec !== undefined) inner.intervalSec = diff.intervalSec;
  if (diff.attemptsPerInterval !== undefined) inner.attemptsPerInterval = diff.attemptsPerInterval;
  if (diff.retryBackoffSec !== undefined) inner.retryBackoffSec = diff.retryBackoffSec;
  if (diff.probeOnUpdate !== undefined) inner.probeOnUpdate = diff.probeOnUpdate;
  if (diff.applyOnUpdate !== undefined) inner.applyOnUpdate = diff.applyOnUpdate;
  return Object.keys(inner).length > 0 ? { ipAutoUpdate: inner } : {};
}

export function buildLoggingPatch(
  diff: Partial<LoggingSettingsValues>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (diff.logLevel !== undefined) patch.logLevel = diff.logLevel;
  if (diff.logFileEnabled !== undefined) patch.logFileEnabled = diff.logFileEnabled;
  return patch;
}
