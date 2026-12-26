import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  DEFAULT_DESKTOP_PREFERENCES,
  type AlertTestResponse,
  type ApplyOutcome,
  type AuditEntry,
  type CloudflarePoolStatus,
  type CoreSnapshot,
  type CoreUpdateCheckResult,
  type CoreUpgradeResult,
  type CustomScenarioPreset,
  type DesktopLogsSnapshot,
  type DesktopPreferences,
  type DevToolCAId,
  type DevToolsCAStatus,
  type DiagnosticsHistoryResponse,
  type DNSResolveResponse,
  type DoctorReport,
  type DomainDiagnoseReport,
  type EngineServiceStatus,
  type FirefoxPolicyApplyResponse,
  type FirefoxPolicyResponse,
  type FlushResult,
  type GitCATrustStatus,
  type HealthReport,
  type HostsBackupDocument,
  type HostsBackupInfo,
  type HostsRawDocument,
  type HostsRawWriteOptions,
  type IPAutoUpdateStatus,
  type JobSnapshot,
  type LogEntry,
  type LogQueryOptions,
  type NetworkInterfacesResponse,
  type ProxyDomainStatsResponse,
  type ProxySNICacheResponse,
  type ProxyUpstreamsResponse,
  type Rule,
  type RuleImportResponse,
  type RulesResponse,
  type SpeedTestRunRequest,
  type SpeedTestScheduleStatus,
  type StateResetResponse,
  type Subscription,
  type SubscriptionPatch,
  type SubscriptionPreviewResult,
  type SubscriptionSyncResult,
  type SystemDNSResult,
  type TrayErrorEvent,
  type UpdateCheckResult,
  type UpdateInstallResult,
  type UpdateProgressEvent,
} from "../types/api";

export interface RuleImportOptions {
  content?: string;
  url?: string;
  expectedSha256?: string;
  ed25519PublicKey?: string;
  signature?: string;
  allowOverwrite?: boolean;
}

export interface EngineReadyResult {
  ready: boolean;
  mode?: string;
  actionTaken?: string;
  serviceReachable?: boolean;
  serviceUpgradeNeeded?: boolean;
  detail?: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function arr<T>(val: T[] | null | undefined): T[] {
  return Array.isArray(val) ? val : [];
}

function normalizeHostsMode(raw?: unknown): "ip" | "loopback" {
  return raw === "loopback" ? "loopback" : "ip";
}

export const MAX_CUSTOM_PRESETS = 16;
export const MAX_CUSTOM_PRESET_NAME_LEN = 32;

export function sanitizeCustomPresets(raw?: unknown): CustomScenarioPreset[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomScenarioPreset[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length && out.length < MAX_CUSTOM_PRESETS; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<CustomScenarioPreset>;
    const cleanName = String(obj.name ?? "")
      .replace(/[\x00-\x1f\x7f]/g, "")
      .trim()
      .slice(0, MAX_CUSTOM_PRESET_NAME_LEN);
    if (!cleanName) continue;
    const rawGroups = Array.isArray(obj.groups) ? obj.groups : [];
    const cleanGroups: string[] = [];
    const seenGroups = new Set<string>();
    for (const g of rawGroups) {
      if (cleanGroups.length >= 64) break;
      const cg = String(g ?? "")
        .replace(/[\x00-\x1f\x7f]/g, "")
        .trim()
        .slice(0, 64);
      if (cg && !seenGroups.has(cg)) {
        seenGroups.add(cg);
        cleanGroups.push(cg);
      }
    }
    if (cleanGroups.length === 0) continue;
    const baseId = String(obj.id ?? "")
      .trim()
      .replace(/[^A-Za-z0-9_-]/g, "")
      .slice(0, 48);
    let cleanId = baseId || `preset-${i + 1}`;
    if (seenIds.has(cleanId)) {
      let suffix = 2;
      while (seenIds.has(`${cleanId.slice(0, 44)}-${suffix}`)) {
        suffix += 1;
      }
      cleanId = `${cleanId.slice(0, 44)}-${suffix}`;
    }
    seenIds.add(cleanId);
    out.push({ id: cleanId, name: cleanName, groups: cleanGroups });
  }
  return out;
}

export function normalizeDesktopPreferences(
  raw?: Partial<DesktopPreferences> | null,
): DesktopPreferences {
  return {
    autostart:
      typeof raw?.autostart === "boolean"
        ? raw.autostart
        : DEFAULT_DESKTOP_PREFERENCES.autostart,
    startMinimized:
      typeof raw?.startMinimized === "boolean"
        ? raw.startMinimized
        : DEFAULT_DESKTOP_PREFERENCES.startMinimized,
    closeToTray:
      typeof raw?.closeToTray === "boolean"
        ? raw.closeToTray
        : DEFAULT_DESKTOP_PREFERENCES.closeToTray,
    autoCheckUpdates:
      typeof raw?.autoCheckUpdates === "boolean"
        ? raw.autoCheckUpdates
        : DEFAULT_DESKTOP_PREFERENCES.autoCheckUpdates,
    persistCore:
      typeof raw?.persistCore === "boolean"
        ? raw.persistCore
        : DEFAULT_DESKTOP_PREFERENCES.persistCore,
    logLevel:
      typeof raw?.logLevel === "string" && raw.logLevel.trim()
        ? raw.logLevel.trim().toLowerCase()
        : DEFAULT_DESKTOP_PREFERENCES.logLevel,
    onboardingCompleted:
      typeof raw?.onboardingCompleted === "boolean"
        ? raw.onboardingCompleted
        : DEFAULT_DESKTOP_PREFERENCES.onboardingCompleted,
    desktopNotifications:
      typeof raw?.desktopNotifications === "boolean"
        ? raw.desktopNotifications
        : DEFAULT_DESKTOP_PREFERENCES.desktopNotifications,
    customPresets: sanitizeCustomPresets(raw?.customPresets),
  };
}

export function normalizeUpdateCheckResult(raw: UpdateCheckResult): UpdateCheckResult {
  const checksumProvided =
    typeof raw.checksumProvided === "boolean" ? raw.checksumProvided : Boolean(raw.sha256);
  const checksumVerified =
    typeof raw.checksumVerified === "boolean" ? raw.checksumVerified : false;
  const signatureVerified =
    typeof raw.signatureVerified === "boolean" ? raw.signatureVerified : false;
  const canDownload =
    typeof raw.canDownload === "boolean" ? raw.canDownload : Boolean(raw.canAutoInstall);
  return {
    ...raw,
    checksumProvided,
    checksumVerified,
    signatureVerified,
    canDownload,
    canAutoInstall: Boolean(raw.canAutoInstall),
  };
}

/**
 * Normalizes Go JSON responses where empty slices serialize as `null`
 * so the React UI never throws on `.length`, `.map`, or `.filter`.
 */
export function normalizeSnapshot(raw: CoreSnapshot): CoreSnapshot {
  const src = raw as Partial<CoreSnapshot>;
  const rules = arr(src.rules).map((r) => ({
    ...r,
    domains: arr(r.domains),
    resolveDomains: arr(r.resolveDomains),
    staticIPs: arr(r.staticIPs),
    excludeDomains: arr(r.excludeDomains),
  }));
  const rawHosts = src.hosts as Partial<CoreSnapshot["hosts"]> | undefined;
  return {
    ...raw,
    config: src.config && typeof src.config === "object" ? src.config : {},
    modes: src.modes ?? { hostsOptimize: false, sniGuard: false, effectiveMode: "disabled" },
    rules,
    groups: arr(src.groups),
    hosts: {
      path: "",
      tag: "networkhelper",
      loopbackIP: "127.0.0.1",
      writable: false,
      hasBackup: false,
      digest: "",
      entryCount: 0,
      ...rawHosts,
      mode: normalizeHostsMode(rawHosts?.mode),
      entries: arr(rawHosts?.entries),
    },
    proxy: {
      running: false,
      listen: "",
      httpListen: "",
      forwardConns: 0,
      sniMode: "auto",
      allowAll: false,
      allowedCount: 0,
      restartRequired: false,
      activeConns: 0,
      httpsRequests: 0,
      httpRequests: 0,
      tunneledConns: 0,
      certCacheSize: 0,
      ...(src.proxy as Partial<CoreSnapshot["proxy"]> | undefined),
      extraPorts: arr(src.proxy?.extraPorts),
    },
    dnsServer: src.dnsServer
      ? {
          running: Boolean(src.dnsServer.running),
          enabled: Boolean(src.dnsServer.enabled),
          listen: typeof src.dnsServer.listen === "string" ? src.dnsServer.listen : "127.0.0.1:53",
          autoConfigureSystemDns: Boolean(src.dnsServer.autoConfigureSystemDns),
          allowPrivateForward:
            typeof src.dnsServer.allowPrivateForward === "boolean"
              ? src.dnsServer.allowPrivateForward
              : true,
          privateDomains: arr(src.dnsServer.privateDomains),
          systemDnsActive: Boolean(src.dnsServer.systemDnsActive),
          systemDnsInterfaces: arr(src.dnsServer.systemDnsInterfaces),
          systemDnsError:
            typeof src.dnsServer.systemDnsError === "string" && src.dnsServer.systemDnsError.trim()
              ? src.dnsServer.systemDnsError
              : undefined,
          queries: typeof src.dnsServer.queries === "number" ? src.dnsServer.queries : 0,
          ruleHits: typeof src.dnsServer.ruleHits === "number" ? src.dnsServer.ruleHits : 0,
          httpsSuppressed:
            typeof src.dnsServer.httpsSuppressed === "number"
              ? src.dnsServer.httpsSuppressed
              : undefined,
          privateForwarded:
            typeof src.dnsServer.privateForwarded === "number"
              ? src.dnsServer.privateForwarded
              : 0,
          lastError:
            typeof src.dnsServer.lastError === "string" ? src.dnsServer.lastError : undefined,
        }
      : undefined,
    alerts: src.alerts
      ? {
          enabled: Boolean(src.alerts.enabled),
          provider: typeof src.alerts.provider === "string" ? src.alerts.provider : "webhook",
          urlConfigured: Boolean(src.alerts.urlConfigured),
          tokenConfigured: Boolean(src.alerts.tokenConfigured),
          sentCount: typeof src.alerts.sentCount === "number" ? src.alerts.sentCount : 0,
          failedCount: typeof src.alerts.failedCount === "number" ? src.alerts.failedCount : 0,
          lastSentAt:
            typeof src.alerts.lastSentAt === "string" ? src.alerts.lastSentAt : undefined,
          lastError: typeof src.alerts.lastError === "string" ? src.alerts.lastError : undefined,
        }
      : undefined,
    ca: {
      caDir: "",
      certPath: "",
      keyPath: "",
      bundlePath: undefined,
      exists: false,
      valid: false,
      permissionsSafe: false,
      systemTrusted: false,
      nssTrusted: false,
      firefoxPolicyPath: undefined,
      ...(src.ca as Partial<CoreSnapshot["ca"]> | undefined),
      firefoxPolicyInstalled: Boolean(src.ca?.firefoxPolicyInstalled),
    },
    redirect: {
      supported: false,
      needed: false,
      installed: false,
      loopbackIP: "127.0.0.1",
      targetPort: 443,
      ...(src.redirect as Partial<CoreSnapshot["redirect"]> | undefined),
    },
    scheduler: {
      running: false,
      refreshIntervalSec: 1800,
      healthCheckSec: 300,
      refreshOnStartup: false,
      runCount: 0,
      healthCount: 0,
      ...(src.scheduler as Partial<CoreSnapshot["scheduler"]> | undefined),
      recentEvents: arr(src.scheduler?.recentEvents),
    },
    ipAutoUpdate: src.ipAutoUpdate
      ? {
          ...src.ipAutoUpdate,
          intervalSec:
            typeof src.ipAutoUpdate.intervalSec === "number"
              ? src.ipAutoUpdate.intervalSec
              : 21600,
          customFeedUrls: arr(src.ipAutoUpdate.customFeedUrls),
          recentEvents: arr(src.ipAutoUpdate.recentEvents),
        }
      : undefined,
    speedTestSchedule: src.speedTestSchedule
      ? {
          ...src.speedTestSchedule,
          running: Boolean(src.speedTestSchedule.running),
          enabled: Boolean(src.speedTestSchedule.enabled),
          intervalSec:
            typeof src.speedTestSchedule.intervalSec === "number"
              ? src.speedTestSchedule.intervalSec
              : 3600,
          applyOnSuccess: Boolean(src.speedTestSchedule.applyOnSuccess),
          runCount:
            typeof src.speedTestSchedule.runCount === "number"
              ? src.speedTestSchedule.runCount
              : 0,
          recentEvents: arr(src.speedTestSchedule.recentEvents),
        }
      : undefined,
    subscriptions: arr(src.subscriptions).map((sub) => ({
      ...sub,
      cachedCustomIps: arr(sub.cachedCustomIps),
      cachedIpFeeds: arr(sub.cachedIpFeeds),
    })),
    cloudflare: {
      enabled: false,
      source: "",
      origin: "",
      poolSize: 0,
      ...(src.cloudflare as Partial<CoreSnapshot["cloudflare"]> | undefined),
      customIps: arr(src.cloudflare?.customIps),
      sampleIps: arr(src.cloudflare?.sampleIps),
      providers: arr(src.cloudflare?.providers).map((p) => ({
        ...p,
        source: typeof p.source === "string" ? p.source : undefined,
        origin: typeof p.origin === "string" ? p.origin : undefined,
        updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : undefined,
        lastError: typeof p.lastError === "string" ? p.lastError : undefined,
        customIps: arr(p.customIps),
        sampleIps: arr(p.sampleIps),
      })),
    },
    logging: src.logging
      ? {
          ...src.logging,
          level: typeof src.logging.level === "string" ? src.logging.level : "info",
          fileEnabled: Boolean(src.logging.fileEnabled),
          filePath: typeof src.logging.filePath === "string" ? src.logging.filePath : undefined,
          fileSize: typeof src.logging.fileSize === "number" ? src.logging.fileSize : 0,
          maxFileMB: typeof src.logging.maxFileMB === "number" ? src.logging.maxFileMB : 10,
          maxBackups: typeof src.logging.maxBackups === "number" ? src.logging.maxBackups : 5,
          ringCount: typeof src.logging.ringCount === "number" ? src.logging.ringCount : 0,
          ringCap: typeof src.logging.ringCap === "number" ? src.logging.ringCap : 2000,
          totalLogged: typeof src.logging.totalLogged === "number" ? src.logging.totalLogged : 0,
          components: arr(src.logging.components),
          lastError: typeof src.logging.lastError === "string" ? src.logging.lastError : undefined,
        }
      : undefined,
    lastResults: arr(src.lastResults).map((r) => ({
      ...r,
      selections: arr(r.selections),
      candidates: arr(r.candidates),
      resolverStats: arr(r.resolverStats),
      cdnProviders: arr(r.cdnProviders),
    })),
  };
}

export function normalizeHealthReport(raw: unknown): HealthReport | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Partial<HealthReport>;
  return {
    checkedAt: typeof obj.checkedAt === "string" ? obj.checkedAt : "",
    total: typeof obj.total === "number" ? obj.total : 0,
    healthy: typeof obj.healthy === "number" ? obj.healthy : 0,
    unhealthy: typeof obj.unhealthy === "number" ? obj.unhealthy : 0,
    items: arr(obj.items),
  };
}

export function normalizeDoctor(raw: DoctorReport): DoctorReport {
  return {
    checkedAt: raw?.checkedAt ?? "",
    problems: raw?.problems ?? 0,
    warnings: raw?.warnings ?? 0,
    items: arr(raw?.items),
  };
}

export function normalizeDomainDiagnose(
  raw: DomainDiagnoseReport | null | undefined,
  fallbackDomain = "",
): DomainDiagnoseReport {
  return {
    domain: typeof raw?.domain === "string" && raw.domain ? raw.domain : fallbackDomain,
    matchedRuleId:
      typeof raw?.matchedRuleId === "string" && raw.matchedRuleId ? raw.matchedRuleId : undefined,
    matchedRuleName:
      typeof raw?.matchedRuleName === "string" && raw.matchedRuleName
        ? raw.matchedRuleName
        : undefined,
    effectiveMode: typeof raw?.effectiveMode === "string" ? raw.effectiveMode : "disabled",
    effectiveSniMode: typeof raw?.effectiveSniMode === "string" ? raw.effectiveSniMode : "auto",
    hostsMappedIp:
      typeof raw?.hostsMappedIp === "string" && raw.hostsMappedIp ? raw.hostsMappedIp : undefined,
    resolvedIps: arr(raw?.resolvedIps),
    selectedIp: typeof raw?.selectedIp === "string" && raw.selectedIp ? raw.selectedIp : undefined,
    tcpLatencyMs: typeof raw?.tcpLatencyMs === "number" ? raw.tcpLatencyMs : undefined,
    strategies: arr(raw?.strategies),
    httpStatus: typeof raw?.httpStatus === "number" && raw.httpStatus > 0 ? raw.httpStatus : undefined,
    echSupported: Boolean(raw?.echSupported),
    verdict: typeof raw?.verdict === "string" && raw.verdict ? raw.verdict : "no_candidate",
    recommendedAction:
      typeof raw?.recommendedAction === "string" && raw.recommendedAction
        ? raw.recommendedAction
        : undefined,
    summary: typeof raw?.summary === "string" ? raw.summary : "",
    durationMs: typeof raw?.durationMs === "number" ? raw.durationMs : 0,
  };
}

function buildProbeArgs(
  fresh: boolean,
  withSpeed: boolean,
  ruleIds?: string[],
  force?: boolean,
): Record<string, unknown> {
  const args: Record<string, unknown> = { ruleIds, fresh, withSpeed };
  if (force === true) args.force = true;
  return args;
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error(`Desktop runtime unavailable for '${cmd}'.`);
  }
  return invoke<T>(cmd, args);
}

/**
 * Clean, decoupled transport layer between the UI and the built-in desktop backend.
 */
export const desktopClient = {
  ensureReady: (): Promise<EngineReadyResult> =>
    call<EngineReadyResult>("ensure_engine_ready").catch((err) => ({
      ready: false,
      detail: err instanceof Error ? err.message : String(err),
    })),
  engineServiceStatus: (): Promise<EngineServiceStatus | null> =>
    call<EngineServiceStatus | null>("engine_service_status").then((res) => {
      if (!res || typeof res !== "object") return null;
      if (typeof res.pid !== "number" && typeof res.coreRunning !== "boolean") return null;
      return {
        ...res,
        pid: typeof res.pid === "number" ? res.pid : 0,
        coreRunning: Boolean(res.coreRunning),
        corePid: typeof res.corePid === "number" ? res.corePid : undefined,
        restartCount: typeof res.restartCount === "number" ? res.restartCount : 0,
        lastError:
          typeof res.lastError === "string" && res.lastError.trim() ? res.lastError : undefined,
      };
    }),
  engineRestartCore: (): Promise<EngineServiceStatus> =>
    call<EngineServiceStatus>("engine_restart_core").then((res) => ({
      ...res,
      pid: typeof res?.pid === "number" ? res.pid : 0,
      coreRunning: Boolean(res?.coreRunning),
      corePid: typeof res?.corePid === "number" ? res.corePid : undefined,
      restartCount: typeof res?.restartCount === "number" ? res.restartCount : 0,
      lastError:
        typeof res?.lastError === "string" && res.lastError.trim() ? res.lastError : undefined,
    })),
  setUiLocale: (locale: string) => call<string>("set_ui_locale", { locale }),
  updateTrayStatus: (
    active: boolean,
    entryCount: number,
    effectiveMode: string,
    warning?: boolean,
  ) => {
    const args: Record<string, unknown> = { active, entryCount, effectiveMode };
    if (typeof warning === "boolean") args.warning = warning;
    return call<void>("tray_update_status", args);
  },
  desktopNotify: (title: string, body: string) =>
    call<boolean>("desktop_notify", { title, body }),
  checkCoreUpdate: () =>
    call<CoreUpdateCheckResult>("check_core_update").then((res) => ({
      ...res,
      canHotUpdate: Boolean(res?.canHotUpdate),
    })),
  installCoreUpdate: (expectedVersion?: string) =>
    call<CoreUpgradeResult>(
      "install_core_update",
      expectedVersion ? { expectedVersion } : undefined,
    ),

  getPreferences: () =>
    call<Partial<DesktopPreferences> | null>("desktop_get_preferences").then(
      normalizeDesktopPreferences,
    ),
  setPreferences: (prefs: DesktopPreferences) =>
    call<Partial<DesktopPreferences> | null>("desktop_set_preferences", { prefs }).then(
      normalizeDesktopPreferences,
    ),
  setDesktopLogLevel: (level: string) => call<string>("desktop_set_log_level", { level }),
  saveTextFile: (suggestedName: string, content: string) =>
    call<string>("desktop_save_text_file", { suggestedName, content }),

  snapshot: () => call<CoreSnapshot>("core_snapshot").then(normalizeSnapshot),
  doctor: () => call<DoctorReport>("core_doctor").then(normalizeDoctor),
  diagnoseDomain: (domain: string, fresh?: boolean): Promise<DomainDiagnoseReport> => {
    const args: Record<string, unknown> = { domain };
    if (typeof fresh === "boolean") args.fresh = fresh;
    return call<DomainDiagnoseReport>("core_diagnose_domain", args).then((res) =>
      normalizeDomainDiagnose(res, domain),
    );
  },
  logs: (opts?: LogQueryOptions) => {
    const payload: Record<string, unknown> = { limit: opts?.limit ?? 500 };
    if (opts?.level) payload.level = opts.level;
    if (opts?.minLevel) payload.minLevel = opts.minLevel;
    if (opts?.component) payload.component = opts.component;
    if (opts?.query) payload.query = opts.query;
    if (typeof opts?.sinceSeq === "number") payload.sinceSeq = opts.sinceSeq;
    return call<LogEntry[] | null>("core_logs", payload).then(arr);
  },
  clearLogs: () => call<Record<string, unknown>>("core_clear_logs"),
  downloadLogFile: (file?: string | null) =>
    call<string>("core_download_log_file", file ? { file } : undefined),
  desktopLogs: () =>
    call<DesktopLogsSnapshot>("desktop_logs").then((res) => ({
      entries: arr(res?.entries),
      filePath: typeof res?.filePath === "string" ? res.filePath : undefined,
      fileSize: typeof res?.fileSize === "number" ? res.fileSize : 0,
      ringCount: typeof res?.ringCount === "number" ? res.ringCount : 0,
      ringCap: typeof res?.ringCap === "number" ? res.ringCap : 500,
      lastError: typeof res?.lastError === "string" ? res.lastError : undefined,
      droppedCount: typeof res?.droppedCount === "number" ? res.droppedCount : 0,
    })),
  openLogsFolder: (scope: "core" | "desktop") => call<string>("open_logs_folder", { scope }),
  supportBundle: () => call<Record<string, unknown>>("core_support_bundle"),

  listAudit: (limit?: number | null) =>
    call<AuditEntry[] | null>(
      "core_list_audit",
      typeof limit === "number" ? { limit } : undefined,
    ).then(arr),
  listJobs: () => call<JobSnapshot[] | null>("core_list_jobs").then(arr),
  resetState: () => call<StateResetResponse>("core_reset_state"),

  hostsBackups: () => call<HostsBackupInfo[] | null>("core_hosts_backups").then(arr),
  getHostsBackup: (backupId: string) =>
    call<HostsBackupDocument>("core_get_hosts_backup", { backupId }),
  flushHosts: () => call<FlushResult>("core_flush_hosts"),
  hostsRaw: () =>
    call<HostsRawDocument>("core_get_hosts_raw").then((doc) => ({
      path: typeof doc?.path === "string" ? doc.path : "",
      writable: Boolean(doc?.writable),
      digest: typeof doc?.digest === "string" ? doc.digest : "",
      sizeBytes: typeof doc?.sizeBytes === "number" ? doc.sizeBytes : 0,
      content: typeof doc?.content === "string" ? doc.content : "",
    })),
  saveHostsRaw: (opts: HostsRawWriteOptions) =>
    call<ApplyOutcome>("core_save_hosts_raw", {
      content: opts.content,
      expectedDigest: opts.expectedDigest,
      createBackup: opts.createBackup,
      flushDns: opts.flushDns,
    }),
  restoreBackup: (backupId: string) =>
    call<ApplyOutcome>("core_restore_backup", { backupId }),

  startProbe: (fresh = false, withSpeed = false, ruleIds?: string[], force?: boolean) =>
    call<JobSnapshot>("core_start_probe", buildProbeArgs(fresh, withSpeed, ruleIds, force)),
  startApply: (fresh = false, withSpeed = false, ruleIds?: string[], force?: boolean) =>
    call<JobSnapshot>("core_start_apply", buildProbeArgs(fresh, withSpeed, ruleIds, force)),
  startPreview: (fresh = false, withSpeed = false, ruleIds?: string[], force?: boolean) =>
    call<JobSnapshot>("core_start_preview", buildProbeArgs(fresh, withSpeed, ruleIds, force)),
  commitPreview: (planId: string) =>
    call<ApplyOutcome>("core_commit_preview", { planId }),
  restoreHosts: (fromBackup = false, restoreInitial?: boolean) => {
    const args: Record<string, unknown> = { fromBackup };
    if (restoreInitial === true) args.restoreInitial = true;
    return call<ApplyOutcome>("core_restore_hosts", args);
  },
  startHealth: () => call<JobSnapshot>("core_start_health"),
  startResolvers: (domain?: string) => call<JobSnapshot>("core_start_resolvers", { domain }),
  resolveDns: (domain: string, fresh?: boolean) => {
    const args: Record<string, unknown> = { domain };
    if (typeof fresh === "boolean") args.fresh = fresh;
    return call<DNSResolveResponse>("core_resolve_dns", args).then((res) => ({
      domain: res?.domain ?? domain,
      ips: arr(res?.ips),
      systemFallback: Boolean(res?.systemFallback),
      stats: arr(res?.stats),
      durationMs: typeof res?.durationMs === "number" ? res.durationMs : 0,
    }));
  },
  clearDnsCache: () => call<{ cleared: boolean }>("core_clear_dns_cache"),
  applySystemDns: () =>
    call<SystemDNSResult>("core_apply_system_dns").then((res) => ({
      applied: Boolean(res?.applied),
      restored: Boolean(res?.restored),
      active: Boolean(res?.active),
      interfaces: arr(res?.interfaces),
      originalServers: arr(res?.originalServers),
      backupPath: typeof res?.backupPath === "string" ? res.backupPath : undefined,
      message: typeof res?.message === "string" ? res.message : undefined,
      error: typeof res?.error === "string" ? res.error : undefined,
    })),
  restoreSystemDns: () =>
    call<SystemDNSResult>("core_restore_system_dns").then((res) => ({
      applied: Boolean(res?.applied),
      restored: Boolean(res?.restored),
      active: Boolean(res?.active),
      interfaces: arr(res?.interfaces),
      originalServers: arr(res?.originalServers),
      backupPath: typeof res?.backupPath === "string" ? res.backupPath : undefined,
      message: typeof res?.message === "string" ? res.message : undefined,
      error: typeof res?.error === "string" ? res.error : undefined,
    })),
  networkInterfaces: () =>
    call<NetworkInterfacesResponse>("core_network_interfaces").then((res) => ({
      interfaces: arr(res?.interfaces).map((ifc) => ({
        name: typeof ifc?.name === "string" ? ifc.name : "",
        index: typeof ifc?.index === "number" ? ifc.index : 0,
        ipv4: arr(ifc?.ipv4),
        ipv6: arr(ifc?.ipv6),
        up: Boolean(ifc?.up),
        virtual: Boolean(ifc?.virtual),
      })),
      configured:
        typeof res?.configured === "string" && res.configured.trim()
          ? res.configured.trim()
          : undefined,
    })),
  cancelJob: (jobId: string) => call<JobSnapshot>("core_cancel_job", { jobId }),

  upsertRule: (rule: Rule) => call<RulesResponse>("core_upsert_rule", { rule }),
  patchRule: (id: string, patch: Record<string, unknown>) =>
    call<RulesResponse>("core_patch_rule", { id, patch }),
  deleteRule: (id: string) => call<RulesResponse>("core_delete_rule", { id }),
  resetRule: (id: string) => call<RulesResponse>("core_reset_rule", { id }),
  resetBuiltinRules: () => call<RulesResponse>("core_reset_builtin_rules"),
  toggleGroup: (group: string, enabled: boolean) =>
    call("core_toggle_group", { group, enabled }),
  importRules: (opts: RuleImportOptions) =>
    call<RuleImportResponse>("core_import_rules", {
      content: opts.content,
      url: opts.url,
      expectedSha256: opts.expectedSha256,
      ed25519PublicKey: opts.ed25519PublicKey,
      signature: opts.signature,
      allowOverwrite: opts.allowOverwrite,
    }),
  exportRules: () => call<string>("core_export_rules"),
  patchConfig: (patch: Record<string, unknown>) => call("core_patch_config", { patch }),

  proxyAction: (action: "start" | "stop" | "restart") =>
    call("core_proxy_action", { action }),
  proxyUpstreams: () =>
    call<ProxyUpstreamsResponse>("core_proxy_upstreams").then((res) => ({
      upstreams:
        res?.upstreams && typeof res.upstreams === "object"
          ? Object.fromEntries(
              Object.entries(res.upstreams).map(([host, ips]) => [host, arr(ips)]),
            )
          : {},
    })),
  proxySniCache: () =>
    call<ProxySNICacheResponse>("core_proxy_sni_cache").then((res) => ({
      entries: arr(res?.entries),
    })),
  proxyStats: (limit?: number) =>
    call<ProxyDomainStatsResponse>(
      "core_proxy_stats",
      typeof limit === "number" ? { limit } : undefined,
    ).then((res) => ({
      items: arr(res?.items),
      totalBytesIn: typeof res?.totalBytesIn === "number" ? res.totalBytesIn : 0,
      totalBytesOut: typeof res?.totalBytesOut === "number" ? res.totalBytesOut : 0,
      sniHits:
        res?.sniHits && typeof res.sniHits === "object" ? { ...res.sniHits } : {},
    })),
  resetProxyStats: () => call<{ reset: boolean }>("core_reset_proxy_stats"),
  diagnosticsHistory: (limit?: number) =>
    call<DiagnosticsHistoryResponse>(
      "core_diagnostics_history",
      typeof limit === "number" ? { limit } : undefined,
    ).then((res) => ({
      points: arr(res?.points),
    })),
  caFirefoxPolicy: () =>
    call<FirefoxPolicyResponse>("core_ca_firefox_policy").then((res) => ({
      policyJson: typeof res?.policyJson === "string" ? res.policyJson : "",
      paths: res?.paths && typeof res.paths === "object" ? { ...res.paths } : {},
      certPath: typeof res?.certPath === "string" ? res.certPath : "",
    })),
  applyFirefoxPolicy: () =>
    call<FirefoxPolicyApplyResponse>("core_apply_firefox_policy").then((res) => ({
      applied: Boolean(res?.applied),
      removed: Boolean(res?.removed),
      installed: Boolean(res?.installed),
      path: typeof res?.path === "string" ? res.path : undefined,
      certPath: typeof res?.certPath === "string" ? res.certPath : undefined,
      message: typeof res?.message === "string" ? res.message : undefined,
      restartRequired: Boolean(res?.restartRequired),
    })),
  removeFirefoxPolicy: () =>
    call<FirefoxPolicyApplyResponse>("core_remove_firefox_policy").then((res) => ({
      applied: Boolean(res?.applied),
      removed: Boolean(res?.removed),
      installed: Boolean(res?.installed),
      path: typeof res?.path === "string" ? res.path : undefined,
      certPath: typeof res?.certPath === "string" ? res.certPath : undefined,
      message: typeof res?.message === "string" ? res.message : undefined,
      restartRequired: Boolean(res?.restartRequired),
    })),
  gitCaStatus: () =>
    call<GitCATrustStatus>("desktop_git_ca_status").then((res) => ({
      gitAvailable: Boolean(res?.gitAvailable),
      gitVersion: typeof res?.gitVersion === "string" ? res.gitVersion : undefined,
      configured: Boolean(res?.configured),
      mode: typeof res?.mode === "string" ? res.mode : undefined,
      sslBackend: typeof res?.sslBackend === "string" ? res.sslBackend : undefined,
      sslCAInfo: typeof res?.sslCAInfo === "string" ? res.sslCAInfo : undefined,
      bundlePath: typeof res?.bundlePath === "string" ? res.bundlePath : undefined,
      managedByNetworkHelper: Boolean(res?.managedByNetworkHelper),
      message: typeof res?.message === "string" ? res.message : undefined,
    })),
  applyGitCaTrust: (preferBundle?: boolean) =>
    call<GitCATrustStatus>(
      "desktop_apply_git_ca_trust",
      typeof preferBundle === "boolean" ? { preferBundle } : undefined,
    ),
  removeGitCaTrust: () => call<GitCATrustStatus>("desktop_remove_git_ca_trust"),
  devtoolsCaStatus: () =>
    call<DevToolsCAStatus>("desktop_devtools_ca_status").then((res) => ({
      bundlePath: typeof res?.bundlePath === "string" ? res.bundlePath : undefined,
      tools: arr(res?.tools).map((item) => ({
        tool: typeof item?.tool === "string" ? item.tool : "",
        envVars: arr(item?.envVars),
        configured: Boolean(item?.configured),
        managedByNetworkHelper: Boolean(item?.managedByNetworkHelper),
        currentValue:
          typeof item?.currentValue === "string" && item.currentValue.trim()
            ? item.currentValue.trim()
            : undefined,
        customPreserved: Boolean(item?.customPreserved),
      })),
    })),
  applyDevtoolCa: (tool: DevToolCAId) =>
    call<DevToolsCAStatus>("desktop_apply_devtool_ca", { tool }).then((res) => ({
      bundlePath: typeof res?.bundlePath === "string" ? res.bundlePath : undefined,
      tools: arr(res?.tools).map((item) => ({
        tool: typeof item?.tool === "string" ? item.tool : "",
        envVars: arr(item?.envVars),
        configured: Boolean(item?.configured),
        managedByNetworkHelper: Boolean(item?.managedByNetworkHelper),
        currentValue:
          typeof item?.currentValue === "string" && item.currentValue.trim()
            ? item.currentValue.trim()
            : undefined,
        customPreserved: Boolean(item?.customPreserved),
      })),
    })),
  removeDevtoolCa: (tool: DevToolCAId) =>
    call<DevToolsCAStatus>("desktop_remove_devtool_ca", { tool }).then((res) => ({
      bundlePath: typeof res?.bundlePath === "string" ? res.bundlePath : undefined,
      tools: arr(res?.tools).map((item) => ({
        tool: typeof item?.tool === "string" ? item.tool : "",
        envVars: arr(item?.envVars),
        configured: Boolean(item?.configured),
        managedByNetworkHelper: Boolean(item?.managedByNetworkHelper),
        currentValue:
          typeof item?.currentValue === "string" && item.currentValue.trim()
            ? item.currentValue.trim()
            : undefined,
        customPreserved: Boolean(item?.customPreserved),
      })),
    })),
  alertsTest: () =>
    call<AlertTestResponse>("core_alerts_test").then((res) => ({
      sent: Boolean(res?.sent),
      provider: typeof res?.provider === "string" ? res.provider : undefined,
      statusCode: typeof res?.statusCode === "number" ? res.statusCode : undefined,
      error: typeof res?.error === "string" ? res.error : undefined,
    })),
  downloadCaCert: () => call<string>("core_download_ca_cert"),
  caAction: (action: "init" | "install" | "remove") => call("core_ca_action", { action }),
  caRotate: (reinstallTrust = true) => call("core_ca_rotate", { reinstallTrust }),
  redirectAction: (action: "install" | "remove") =>
    call("core_redirect_action", { action }),
  schedulerAction: (action: "start" | "stop", payload?: Record<string, unknown>) =>
    call("core_scheduler_action", { action, payload }),
  cloudflareRefresh: (provider?: string) => {
    const trimmed = provider?.trim();
    return call<CloudflarePoolStatus>(
      "core_cloudflare_refresh",
      trimmed ? { provider: trimmed } : undefined,
    );
  },

  upsertSubscription: (subscription: Subscription) =>
    call("core_upsert_subscription", { subscription }),
  patchSubscription: (id: string, patch: SubscriptionPatch | Record<string, unknown>) =>
    call("core_patch_subscription", { id, patch }),
  deleteSubscription: (id: string, removeRules = true) =>
    call("core_delete_subscription", { id, removeRules }),
  previewSubscription: (id: string) =>
    call<SubscriptionPreviewResult>("core_preview_subscription", { id }),
  syncSubscription: (id: string, force = false, apply = false, asyncJob?: boolean) => {
    const args: Record<string, unknown> = { id, force, apply };
    if (typeof asyncJob === "boolean") args.asyncJob = asyncJob;
    return call<SubscriptionSyncResult | JobSnapshot>("core_sync_subscription", args);
  },
  syncAllSubscriptions: (force = false, apply = false, asyncJob?: boolean) => {
    const args: Record<string, unknown> = { force, apply };
    if (typeof asyncJob === "boolean") args.asyncJob = asyncJob;
    return call<SubscriptionSyncResult[] | JobSnapshot | null>(
      "core_sync_all_subscriptions",
      args,
    ).then((res) => {
      if (res && !Array.isArray(res) && typeof (res as JobSnapshot).jobId === "string") {
        return res as JobSnapshot;
      }
      return arr(res as SubscriptionSyncResult[] | null);
    });
  },
  ipUpdateAction: (action: "start" | "stop" | "run", asyncJob?: boolean) => {
    const args: Record<string, unknown> = { action };
    if (action === "run" && typeof asyncJob === "boolean") args.asyncJob = asyncJob;
    return call<IPAutoUpdateStatus | JobSnapshot>("core_ip_update_action", args);
  },
  speedTestAction: ((
    action: "start" | "stop" | "run",
    payload?: SpeedTestRunRequest | Record<string, unknown> | null,
  ) => {
    const args: Record<string, unknown> = { action };
    if (payload) args.payload = payload;
    return call<SpeedTestScheduleStatus | JobSnapshot>("core_speed_test_action", args);
  }) as {
    (
      action: "run",
      payload?: SpeedTestRunRequest | Record<string, unknown> | null,
    ): Promise<JobSnapshot>;
    (action: "start" | "stop"): Promise<SpeedTestScheduleStatus>;
    (
      action: "start" | "stop" | "run",
      payload?: SpeedTestRunRequest | Record<string, unknown> | null,
    ): Promise<SpeedTestScheduleStatus | JobSnapshot>;
  },

  onCoreEvent: async (cb: (event: Record<string, unknown>) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<Record<string, unknown>>("core-event", (ev) => cb(ev.payload));
  },
  onCoreConnection: async (cb: (connected: boolean) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<{ connected: boolean }>("core-connection", (ev) =>
      cb(ev.payload.connected),
    );
  },
  onTrayError: async (cb: (event: TrayErrorEvent) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<{ action?: string; message?: string; error?: string; hidden?: boolean } | string>(
      "tray-error",
      (ev) => {
        const p = ev.payload;
        if (typeof p === "string") {
          cb({ action: "tray", message: p, hidden: false });
        } else {
          cb({
            action: p?.action || "tray",
            message: p?.message || p?.error || "Tray action failed",
            hidden: Boolean(p?.hidden),
          });
        }
      },
    );
  },
  onTrayCertRequired: async (cb: (action: string) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<{ action?: string } | string>("tray-cert-required", (ev) => {
      const p = ev.payload;
      if (typeof p === "string") cb(p);
      else cb(p?.action || "optimize");
    });
  },
  onTrayCheckUpdates: async (cb: () => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<Record<string, unknown>>("tray-check-updates", () => cb());
  },
  checkDesktopUpdate: () =>
    call<UpdateCheckResult>("check_desktop_update").then(normalizeUpdateCheckResult),
  downloadAndInstallUpdate: (expectedVersion?: string, silent = false) =>
    call<UpdateInstallResult>("download_and_install_update", {
      expectedVersion,
      silent,
    }),
  cancelUpdateDownload: () => call<boolean>("updater_cancel_download"),
  onUpdateProgress: async (cb: (ev: UpdateProgressEvent) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<UpdateProgressEvent>("update-progress", (ev) => cb(ev.payload));
  },
};
