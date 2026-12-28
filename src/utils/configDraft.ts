import type { CoreSnapshot, PreferFamily, ResolverConfig } from "../types/api";
import { DEFAULT_PRIVATE_DOMAINS } from "./validation";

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

export interface ProbeTuningSettingsValues {
  timeoutMs: number;
  concurrency: number;
  samples: number;
  rounds: number;
  icmp: boolean;
  tlsCheck: boolean;
  latencyWeight: number;
  speedWeight: number;
  dualStackLoopback: boolean;
  proxyAllowAll: boolean;
  proxyAllowedDomains: string[];
}

export interface AlertsSettingsValues {
  enabled: boolean;
  provider: "webhook" | "telegram" | "gotify" | "bark";
  url: string;
  chatId: string;
  events: string[];
  cooldownSec: number;
}

export interface ResolversSettingsValues {
  resolvers: ResolverConfig[];
  fallbackToSystem: boolean;
}

export interface AdvancedSettingsValues {
  refreshOnStartup: boolean;
  refreshCloudflarePool: boolean;
  customFeedUrls: string[];
  preferFamily: PreferFamily;
  outboundInterface: string;
  logMaxFileMB: number;
  logMaxBackups: number;
  proxyListen: string;
  proxyHttpListen: string;
  proxyResponseHeaderTimeoutSec: number;
  loopbackIP: string;
  dnsServerEnabled: boolean;
  dnsServerListen: string;
  dnsAutoConfigureSystemDns: boolean;
  dnsAllowPrivateForward: boolean;
  dnsPrivateDomains: string[];
}

export interface ConfigGroupSubmission<T extends object> {
  baseInstanceId?: string;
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
      status: "partial";
      version: number;
      values: T;
      error: string;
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
        : (st?.intervalSec ?? 21600),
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

export function normalizePreferFamily(raw?: unknown): PreferFamily {
  const val = String(raw ?? "dual").toLowerCase();
  if (val === "ipv4" || val === "ipv6" || val === "ipv4_only" || val === "ipv6_only") {
    return val;
  }
  return "dual";
}

export function extractProbeTuningSettings(snapshot: CoreSnapshot): ProbeTuningSettingsValues {
  const cfgProbe = asRecord(snapshot.config?.probe);
  const cfgScore = asRecord(snapshot.config?.score);
  const cfgHosts = asRecord(snapshot.config?.hosts);
  const cfgProxy = asRecord(snapshot.config?.proxy);
  const rawAllowed = Array.isArray(cfgProxy?.allowedDomains)
    ? cfgProxy.allowedDomains.map((d) => String(d ?? "").trim()).filter(Boolean)
    : [];
  return {
    timeoutMs:
      typeof cfgProbe?.timeoutMs === "number" && cfgProbe.timeoutMs > 0
        ? cfgProbe.timeoutMs
        : 2000,
    concurrency:
      typeof cfgProbe?.concurrency === "number" && cfgProbe.concurrency > 0
        ? cfgProbe.concurrency
        : 64,
    samples:
      typeof cfgProbe?.samples === "number" && cfgProbe.samples > 0 ? cfgProbe.samples : 3,
    rounds:
      typeof cfgProbe?.rounds === "number" && cfgProbe.rounds > 0 ? cfgProbe.rounds : 2,
    icmp: typeof cfgProbe?.icmp === "boolean" ? cfgProbe.icmp : true,
    tlsCheck: typeof cfgProbe?.tlsCheck === "boolean" ? cfgProbe.tlsCheck : true,
    latencyWeight:
      typeof cfgScore?.latencyWeight === "number" && Number.isFinite(cfgScore.latencyWeight)
        ? cfgScore.latencyWeight
        : 0.7,
    speedWeight:
      typeof cfgScore?.speedWeight === "number" && Number.isFinite(cfgScore.speedWeight)
        ? cfgScore.speedWeight
        : 0.3,
    dualStackLoopback: Boolean(cfgHosts?.dualStackLoopback ?? false),
    proxyAllowAll:
      typeof cfgProxy?.allowAll === "boolean"
        ? cfgProxy.allowAll
        : Boolean(snapshot.proxy.allowAll),
    proxyAllowedDomains: rawAllowed,
  };
}

export function extractAlertsSettings(snapshot: CoreSnapshot): AlertsSettingsValues {
  const cfgAlerts = asRecord(snapshot.config?.alerts);
  const rawProvider = String(
    cfgAlerts?.provider ?? snapshot.alerts?.provider ?? "webhook",
  ).toLowerCase();
  const provider: AlertsSettingsValues["provider"] =
    rawProvider === "telegram" || rawProvider === "gotify" || rawProvider === "bark"
      ? rawProvider
      : "webhook";
  const events = Array.isArray(cfgAlerts?.events)
    ? cfgAlerts.events.map((e) => String(e ?? "").trim().toLowerCase()).filter(Boolean)
    : [];
  return {
    enabled:
      typeof cfgAlerts?.enabled === "boolean"
        ? cfgAlerts.enabled
        : Boolean(snapshot.alerts?.enabled ?? false),
    provider,
    url: typeof cfgAlerts?.url === "string" ? cfgAlerts.url.trim() : "",
    chatId: typeof cfgAlerts?.chatId === "string" ? cfgAlerts.chatId.trim() : "",
    events,
    cooldownSec:
      typeof cfgAlerts?.cooldownSec === "number" && cfgAlerts.cooldownSec >= 60
        ? cfgAlerts.cooldownSec
        : 1800,
  };
}

export function extractResolversSettings(snapshot: CoreSnapshot): ResolversSettingsValues {
  const rawList = Array.isArray(snapshot.config?.resolvers)
    ? (snapshot.config.resolvers as unknown[])
    : [];
  const resolvers: ResolverConfig[] = rawList
    .map((item) => asRecord(item))
    .filter((rec): rec is Record<string, unknown> => Boolean(rec))
    .map((rec) => ({
      type: typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "doh",
      address: typeof rec.address === "string" ? rec.address.trim() : "",
      name: typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : undefined,
      serverName:
        typeof rec.serverName === "string" && rec.serverName.trim()
          ? rec.serverName.trim()
          : undefined,
      enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
    }));
  const fallbackToSystem =
    typeof snapshot.config?.fallbackToSystem === "boolean"
      ? snapshot.config.fallbackToSystem
      : true;
  return { resolvers, fallbackToSystem };
}

export function extractAdvancedSettings(snapshot: CoreSnapshot): AdvancedSettingsValues {
  const cfgSched = asRecord(snapshot.config?.scheduler);
  const cfgIp = asRecord(snapshot.config?.ipAutoUpdate);
  const cfgProbe = asRecord(snapshot.config?.probe);
  const cfgLog = asRecord(snapshot.config?.logging);
  const cfgProxy = asRecord(snapshot.config?.proxy);
  const cfgHosts = asRecord(snapshot.config?.hosts);
  const cfgDns = asRecord(snapshot.config?.dnsServer);
  const rawFeeds = Array.isArray(cfgIp?.customFeedUrls)
    ? cfgIp.customFeedUrls
    : (snapshot.ipAutoUpdate?.customFeedUrls ?? []);
  const customFeedUrls = rawFeeds
    .map((u) => String(u ?? "").trim())
    .filter(Boolean);
  return {
    refreshOnStartup:
      typeof cfgSched?.refreshOnStartup === "boolean"
        ? cfgSched.refreshOnStartup
        : Boolean(snapshot.scheduler.refreshOnStartup),
    refreshCloudflarePool:
      typeof cfgIp?.refreshCloudflarePool === "boolean"
        ? cfgIp.refreshCloudflarePool
        : Boolean(snapshot.ipAutoUpdate?.refreshCloudflarePool ?? true),
    customFeedUrls,
    preferFamily: normalizePreferFamily(cfgProbe?.preferFamily),
    outboundInterface:
      typeof snapshot.config?.outboundInterface === "string"
        ? snapshot.config.outboundInterface.trim()
        : "",
    logMaxFileMB:
      typeof cfgLog?.maxFileMB === "number" && cfgLog.maxFileMB >= 1
        ? cfgLog.maxFileMB
        : (snapshot.logging?.maxFileMB ?? 10),
    logMaxBackups:
      typeof cfgLog?.maxBackups === "number" && cfgLog.maxBackups >= 1
        ? cfgLog.maxBackups
        : (snapshot.logging?.maxBackups ?? 5),
    proxyListen:
      typeof cfgProxy?.listen === "string" && cfgProxy.listen.trim()
        ? cfgProxy.listen.trim()
        : snapshot.proxy.listen?.trim() || "127.0.0.1:443",
    proxyHttpListen:
      typeof cfgProxy?.httpListen === "string" && cfgProxy.httpListen.trim()
        ? cfgProxy.httpListen.trim()
        : snapshot.proxy.httpListen?.trim() || "127.0.0.1:80",
    proxyResponseHeaderTimeoutSec:
      typeof cfgProxy?.responseHeaderTimeoutSec === "number" &&
      cfgProxy.responseHeaderTimeoutSec >= 0
        ? cfgProxy.responseHeaderTimeoutSec
        : 120,
    loopbackIP:
      typeof cfgHosts?.loopbackIP === "string" && cfgHosts.loopbackIP.trim()
        ? cfgHosts.loopbackIP.trim()
        : snapshot.hosts.loopbackIP?.trim() || "127.0.0.1",
    dnsServerEnabled:
      typeof cfgDns?.enabled === "boolean"
        ? cfgDns.enabled
        : Boolean(snapshot.dnsServer?.enabled ?? false),
    dnsServerListen:
      typeof cfgDns?.listen === "string" && cfgDns.listen.trim()
        ? cfgDns.listen.trim()
        : (snapshot.dnsServer?.listen?.trim() || "127.0.0.1:53"),
    dnsAutoConfigureSystemDns:
      typeof cfgDns?.autoConfigureSystemDns === "boolean"
        ? cfgDns.autoConfigureSystemDns
        : Boolean(snapshot.dnsServer?.autoConfigureSystemDns ?? false),
    dnsAllowPrivateForward:
      typeof cfgDns?.allowPrivateForward === "boolean"
        ? cfgDns.allowPrivateForward
        : typeof snapshot.dnsServer?.allowPrivateForward === "boolean"
          ? snapshot.dnsServer.allowPrivateForward
          : true,
    dnsPrivateDomains: Array.isArray(cfgDns?.privateDomains)
      ? cfgDns.privateDomains.map((d) => String(d ?? "").trim().toLowerCase()).filter(Boolean)
      : Array.isArray(snapshot.dnsServer?.privateDomains)
        ? snapshot.dnsServer.privateDomains
            .map((d) => String(d ?? "").trim().toLowerCase())
            .filter(Boolean)
        : [...DEFAULT_PRIVATE_DOMAINS],
  };
}

function fieldValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!fieldValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (a && b && typeof a === "object" && typeof b === "object" &&
      !Array.isArray(a) && !Array.isArray(b)) {
    return Object.keys(a).length === Object.keys(b).length &&
      Object.entries(a).every(([key, value]) =>
        Object.hasOwn(b, key) && fieldValuesEqual(value, (b as Record<string, unknown>)[key]));
  }
  return false;
}

/**
 * Returns a minimal object containing ONLY keys whose values changed between `base` and `draft`.
 */
export function diffFields<T extends object>(base: T, draft: T): Partial<T> {
  const diff: Partial<T> = {};
  for (const key of Object.keys(draft) as (keyof T)[]) {
    if (!fieldValuesEqual(draft[key], base[key])) {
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
    const localChanged = !fieldValuesEqual(draft[key], base[key]);
    if (!localChanged) {
      mergedDraft[key] = remote[key];
      continue;
    }

    const remoteChanged = !fieldValuesEqual(remote[key], base[key]);
    if (!remoteChanged) {
      mergedDraft[key] = draft[key];
      retryDiff[key] = draft[key];
    } else if (fieldValuesEqual(draft[key], remote[key])) {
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

export function buildProbeTuningPatch(
  diff: Partial<ProbeTuningSettingsValues>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const probeInner: Record<string, unknown> = {};
  if (diff.timeoutMs !== undefined) probeInner.timeoutMs = diff.timeoutMs;
  if (diff.concurrency !== undefined) probeInner.concurrency = diff.concurrency;
  if (diff.samples !== undefined) probeInner.samples = diff.samples;
  if (diff.rounds !== undefined) probeInner.rounds = diff.rounds;
  if (diff.icmp !== undefined) probeInner.icmp = diff.icmp;
  if (diff.tlsCheck !== undefined) probeInner.tlsCheck = diff.tlsCheck;
  if (Object.keys(probeInner).length > 0) patch.probe = probeInner;

  const scoreInner: Record<string, unknown> = {};
  if (diff.latencyWeight !== undefined) scoreInner.latencyWeight = diff.latencyWeight;
  if (diff.speedWeight !== undefined) scoreInner.speedWeight = diff.speedWeight;
  if (Object.keys(scoreInner).length > 0) patch.score = scoreInner;

  if (diff.dualStackLoopback !== undefined) {
    patch.hosts = { dualStackLoopback: diff.dualStackLoopback };
  }
  if (diff.proxyAllowAll !== undefined) patch.proxyAllowAll = diff.proxyAllowAll;
  if (diff.proxyAllowedDomains !== undefined) {
    patch.proxyAllowedDomains = diff.proxyAllowedDomains;
  }
  return patch;
}

export function buildAdvancedPatch(
  diff: Partial<AdvancedSettingsValues>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (diff.refreshOnStartup !== undefined) patch.refreshOnStartup = diff.refreshOnStartup;
  if (diff.preferFamily !== undefined) patch.preferFamily = diff.preferFamily;
  if (diff.outboundInterface !== undefined) patch.outboundInterface = diff.outboundInterface;
  if (diff.logMaxFileMB !== undefined) patch.logMaxFileMB = diff.logMaxFileMB;
  if (diff.logMaxBackups !== undefined) patch.logMaxBackups = diff.logMaxBackups;
  if (diff.proxyListen !== undefined) patch.proxyListen = diff.proxyListen;
  if (diff.proxyHttpListen !== undefined) patch.proxyHttpListen = diff.proxyHttpListen;
  if (diff.proxyResponseHeaderTimeoutSec !== undefined) {
    patch.proxyResponseHeaderTimeoutSec = diff.proxyResponseHeaderTimeoutSec;
  }
  if (diff.loopbackIP !== undefined) patch.loopbackIP = diff.loopbackIP;
  const ipInner: Record<string, unknown> = {};
  if (diff.refreshCloudflarePool !== undefined) {
    ipInner.refreshCloudflarePool = diff.refreshCloudflarePool;
  }
  if (diff.customFeedUrls !== undefined) {
    ipInner.customFeedUrls = diff.customFeedUrls;
  }
  if (Object.keys(ipInner).length > 0) {
    patch.ipAutoUpdate = ipInner;
  }
  const dnsInner: Record<string, unknown> = {};
  if (diff.dnsServerEnabled !== undefined) dnsInner.enabled = diff.dnsServerEnabled;
  if (diff.dnsServerListen !== undefined) dnsInner.listen = diff.dnsServerListen;
  if (diff.dnsAutoConfigureSystemDns !== undefined) {
    dnsInner.autoConfigureSystemDns = diff.dnsAutoConfigureSystemDns;
  }
  if (diff.dnsAllowPrivateForward !== undefined) {
    dnsInner.allowPrivateForward = diff.dnsAllowPrivateForward;
  }
  if (diff.dnsPrivateDomains !== undefined) {
    dnsInner.privateDomains = diff.dnsPrivateDomains;
  }
  if (Object.keys(dnsInner).length > 0) {
    patch.dnsServer = dnsInner;
  }
  return patch;
}

export interface SaveConfigGroupOptions<T extends object, TKey extends string = string> {
  submission: ConfigGroupSubmission<T>;
  extract: (snap: CoreSnapshot) => T;
  buildPatch: (diff: Partial<T>) => Record<string, unknown>;
  fieldLabels: Record<keyof T, TKey>;
  successToastKey: TKey;
  validateRebased?: (merged: T) => TKey | null;
  afterPatch?: (ctx: {
    diff: Partial<T>;
    appliedValues: T;
    latestSnapshot: CoreSnapshot;
  }) => Promise<void>;
  patchConfig: (payload: Record<string, unknown>) => Promise<unknown>;
  fetchLatestSnapshot: () => Promise<CoreSnapshot | null | undefined>;
  getCurrentSnapshot: () => CoreSnapshot | null | undefined;
  pushToast: (tone: "success" | "warn" | "error" | "info", message: string) => void;
  translate: (
    key:
      | TKey
      | "toast.actionFailed"
      | "rules.instanceChanged"
      | "toast.settingsConflict"
      | "toast.settingsSavedRuntimeFailed",
    vars?: Record<string, string | number>,
  ) => string;
  maxRebases?: number;
}

/**
 * Saves a configuration group with optimistic-concurrency 3-way conflict rebasing.
 *
 * Guarantees:
 * - Once `patchConfig` commits, `baseVersion`/`baseValues` are synced to the committed snapshot
 *   BEFORE invoking `afterPatch` so a runtime-apply failure returns `status: "partial"` with the
 *   fresh committed version rather than leaving a stale `baseVersion` or throwing.
 * - Retrying when `diff` is empty (after a partial runtime-apply failure) or when a stale retry
 *   hits `VERSION_CONFLICT` with `reconcileConfigConflict().kind === "noop"` still executes
 *   `afterPatch` so live runtime state is reconciled instead of silently skipped.
 */
export async function executeConfigGroupSaveWithRebase<
  T extends object,
  TKey extends string = string,
>(opts: SaveConfigGroupOptions<T, TKey>): Promise<ConfigSaveResult<T>> {
  const maxRebases = opts.maxRebases ?? 3;
  let curBaseVersion = opts.submission.baseVersion;
  let curBase = opts.submission.baseValues;
  let curDraft = opts.submission.draftValues;

  const runAfterPatch = async (
    diff: Partial<T>,
    appliedValues: T,
    latestSnapshot: CoreSnapshot | null | undefined,
    fallbackVersion: number,
    fallbackValues: T,
    emitSuccessToast: boolean,
  ): Promise<ConfigSaveResult<T>> => {
    if (opts.afterPatch && latestSnapshot) {
      try {
        await opts.afterPatch({
          diff,
          appliedValues,
          latestSnapshot,
        });
        await opts.fetchLatestSnapshot().catch(() => null);
      } catch (afterErr) {
        const msg = afterErr instanceof Error ? afterErr.message : String(afterErr);
        opts.pushToast("warn", opts.translate("toast.settingsSavedRuntimeFailed", { error: msg }));
        const refreshed =
          (await opts.fetchLatestSnapshot().catch(() => null)) ??
          opts.getCurrentSnapshot() ??
          latestSnapshot;
        return {
          status: "partial",
          version: refreshed?.configVersion ?? fallbackVersion,
          values: refreshed ? opts.extract(refreshed) : fallbackValues,
          error: msg,
        };
      }
    }
    const finalSnap = opts.getCurrentSnapshot() ?? latestSnapshot;
    if (emitSuccessToast) {
      opts.pushToast("success", opts.translate(opts.successToastKey));
    }
    return {
      status: "saved",
      version: finalSnap?.configVersion ?? fallbackVersion,
      values: finalSnap ? opts.extract(finalSnap) : fallbackValues,
    };
  };

  for (let attempt = 0; attempt <= maxRebases; attempt++) {
    const current = opts.getCurrentSnapshot();
    if (opts.submission.baseInstanceId && current?.info.instanceId !== opts.submission.baseInstanceId) {
      const msg = opts.translate("rules.instanceChanged");
      opts.pushToast("error", msg);
      throw new Error(msg);
    }
    const diff = diffFields(curBase, curDraft);
    if (!hasDiff(diff)) {
      const latest = (await opts.fetchLatestSnapshot()) ?? opts.getCurrentSnapshot();
      const committedVersion = latest?.configVersion ?? curBaseVersion;
      const committedValues = latest ? opts.extract(latest) : curDraft;
      curBaseVersion = committedVersion;
      curBase = committedValues;
      return runAfterPatch(
        diff,
        curDraft,
        latest,
        committedVersion,
        committedValues,
        Boolean(opts.afterPatch && latest),
      );
    }

    const patchBody = opts.buildPatch(diff);
    const payload: Record<string, unknown> = {
      expectedVersion: curBaseVersion,
      ...patchBody,
    };

    let patchSucceeded = false;
    try {
      await opts.patchConfig(payload);
      patchSucceeded = true;
    } catch (err) {
      if (!isVersionConflictError(err)) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.pushToast("error", opts.translate("toast.actionFailed", { error: msg }));
        throw err;
      }

      const freshSnap = await opts.fetchLatestSnapshot();
      if (!freshSnap) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.pushToast("error", opts.translate("toast.actionFailed", { error: msg }));
        throw err;
      }

      const remoteVersion = freshSnap.configVersion;
      const remoteValues = opts.extract(freshSnap);
      const reconciled = reconcileConfigConflict(curBase, curDraft, remoteValues);

      if (reconciled.kind === "conflict") {
        const fieldsText = reconciled.conflictingFields
          .map((f) => opts.translate(opts.fieldLabels[f]))
          .join(", ");
        opts.pushToast("warn", opts.translate("toast.settingsConflict", { fields: fieldsText }));
        return {
          status: "conflict",
          baseVersion: remoteVersion,
          baseValues: remoteValues,
          mergedDraft: reconciled.mergedDraft,
          conflictingFields: reconciled.conflictingFields,
        };
      }

      if (reconciled.kind === "noop") {
        const prevBase = curBase;
        curBaseVersion = remoteVersion;
        curBase = remoteValues;
        return runAfterPatch(
          diffFields(prevBase, remoteValues),
          remoteValues,
          freshSnap,
          remoteVersion,
          remoteValues,
          true,
        );
      }

      if (opts.validateRebased) {
        const invalidKey = opts.validateRebased(reconciled.mergedDraft);
        if (invalidKey) {
          opts.pushToast("error", opts.translate(invalidKey));
          return {
            status: "conflict",
            baseVersion: remoteVersion,
            baseValues: remoteValues,
            mergedDraft: reconciled.mergedDraft,
            conflictingFields: Object.keys(reconciled.retryDiff) as (keyof T)[],
          };
        }
      }

      if (remoteVersion === curBaseVersion || attempt === maxRebases) {
        const msg = err instanceof Error ? err.message : String(err);
        opts.pushToast("error", opts.translate("toast.actionFailed", { error: msg }));
        throw err;
      }

      curBaseVersion = remoteVersion;
      curBase = remoteValues;
      curDraft = reconciled.mergedDraft;
    }

    if (patchSucceeded) {
      const latest =
        (await opts.fetchLatestSnapshot().catch(() => null)) ?? opts.getCurrentSnapshot();
      const committedVersion = latest?.configVersion ?? curBaseVersion + 1;
      const committedValues = latest ? opts.extract(latest) : curDraft;
      curBaseVersion = committedVersion;
      curBase = committedValues;
      return runAfterPatch(diff, curDraft, latest, committedVersion, committedValues, true);
    }
  }

  throw new Error("Configuration conflict retry limit exceeded");
}
