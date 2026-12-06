import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ApplyOutcome,
  CloudflarePoolStatus,
  CoreSnapshot,
  DesktopLogsSnapshot,
  DoctorReport,
  HealthReport,
  HostsBackupInfo,
  HostsRawDocument,
  HostsRawWriteOptions,
  IPAutoUpdateStatus,
  JobSnapshot,
  LogEntry,
  LogQueryOptions,
  Rule,
  SpeedTestScheduleStatus,
  Subscription,
  SubscriptionPreviewResult,
  SubscriptionSyncResult,
  UpdateCheckResult,
  UpdateInstallResult,
  UpdateProgressEvent,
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
  detail?: string;
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function arr<T>(val: T[] | null | undefined): T[] {
  return Array.isArray(val) ? val : [];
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
  }));
  return {
    ...raw,
    config: src.config && typeof src.config === "object" ? src.config : {},
    modes: src.modes ?? { hostsOptimize: false, sniGuard: false, effectiveMode: "disabled" },
    rules,
    groups: arr(src.groups),
    hosts: {
      path: "",
      tag: "networkhelper",
      mode: "direct",
      loopbackIP: "127.0.0.1",
      writable: false,
      hasBackup: false,
      digest: "",
      entryCount: 0,
      ...(src.hosts as Partial<CoreSnapshot["hosts"]> | undefined),
      entries: arr(src.hosts?.entries),
    },
    proxy: {
      running: false,
      listen: "",
      httpListen: "",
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
    },
    ca: {
      caDir: "",
      certPath: "",
      keyPath: "",
      exists: false,
      valid: false,
      permissionsSafe: false,
      systemTrusted: false,
      nssTrusted: false,
      ...(src.ca as Partial<CoreSnapshot["ca"]> | undefined),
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

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauriRuntime()) {
    throw new Error(`Desktop runtime unavailable for '${cmd}'.`);
  }
  return invoke<T>(cmd, args);
}

/**
 * Clean, decoupled transport layer between the UI and the built-in desktop backend.
 * Service/Core lifecycle is handled transparently by the desktop runtime and installers.
 */
export const desktopClient = {
  ensureReady: (): Promise<EngineReadyResult> =>
    call<EngineReadyResult>("ensure_engine_ready").catch((err) => ({
      ready: false,
      detail: err instanceof Error ? err.message : String(err),
    })),
  setUiLocale: (locale: string) => call<string>("set_ui_locale", { locale }),

  snapshot: () => call<CoreSnapshot>("core_snapshot").then(normalizeSnapshot),
  doctor: () => call<DoctorReport>("core_doctor").then(normalizeDoctor),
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
  desktopLogs: () =>
    call<DesktopLogsSnapshot>("desktop_logs").then((res) => ({
      entries: arr(res?.entries),
      filePath: typeof res?.filePath === "string" ? res.filePath : undefined,
      fileSize: typeof res?.fileSize === "number" ? res.fileSize : 0,
      ringCount: typeof res?.ringCount === "number" ? res.ringCount : 0,
      ringCap: typeof res?.ringCap === "number" ? res.ringCap : 500,
      lastError: typeof res?.lastError === "string" ? res.lastError : undefined,
    })),
  openLogsFolder: (scope: "core" | "desktop") => call<string>("open_logs_folder", { scope }),
  supportBundle: () => call<Record<string, unknown>>("core_support_bundle"),
  hostsBackups: () => call<HostsBackupInfo[] | null>("core_hosts_backups").then(arr),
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

  startProbe: (fresh = false, withSpeed = false, ruleIds?: string[]) =>
    call<JobSnapshot>("core_start_probe", { ruleIds, fresh, withSpeed }),
  startApply: (fresh = false, withSpeed = false, ruleIds?: string[]) =>
    call<JobSnapshot>("core_start_apply", { ruleIds, fresh, withSpeed }),
  startPreview: (fresh = false, withSpeed = false, ruleIds?: string[]) =>
    call<JobSnapshot>("core_start_preview", { ruleIds, fresh, withSpeed }),
  commitPreview: (planId: string) =>
    call<ApplyOutcome>("core_commit_preview", { planId }),
  restoreHosts: (fromBackup = false) =>
    call<ApplyOutcome>("core_restore_hosts", { fromBackup }),
  startHealth: () => call<JobSnapshot>("core_start_health"),
  startResolvers: (domain?: string) => call<JobSnapshot>("core_start_resolvers", { domain }),
  cancelJob: (jobId: string) => call<JobSnapshot>("core_cancel_job", { jobId }),

  upsertRule: (rule: Rule) => call("core_upsert_rule", { rule }),
  patchRule: (id: string, patch: Record<string, unknown>) =>
    call("core_patch_rule", { id, patch }),
  deleteRule: (id: string) => call("core_delete_rule", { id }),
  toggleGroup: (group: string, enabled: boolean) =>
    call("core_toggle_group", { group, enabled }),
  importRules: (opts: RuleImportOptions) =>
    call("core_import_rules", {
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
  patchSubscription: (id: string, patch: Record<string, unknown>) =>
    call("core_patch_subscription", { id, patch }),
  deleteSubscription: (id: string, removeRules = true) =>
    call("core_delete_subscription", { id, removeRules }),
  previewSubscription: (id: string) =>
    call<SubscriptionPreviewResult>("core_preview_subscription", { id }),
  syncSubscription: (id: string, force = false, apply = false) =>
    call<SubscriptionSyncResult>("core_sync_subscription", { id, force, apply }),
  syncAllSubscriptions: (force = false, apply = false) =>
    call<SubscriptionSyncResult[] | null>("core_sync_all_subscriptions", { force, apply }).then(
      arr,
    ),
  ipUpdateAction: (action: "start" | "stop" | "run") =>
    call<IPAutoUpdateStatus>("core_ip_update_action", { action }),
  speedTestAction: ((action: "start" | "stop" | "run") =>
    call<SpeedTestScheduleStatus | JobSnapshot>("core_speed_test_action", { action })) as {
    (action: "run"): Promise<JobSnapshot>;
    (action: "start" | "stop"): Promise<SpeedTestScheduleStatus>;
    (action: "start" | "stop" | "run"): Promise<SpeedTestScheduleStatus | JobSnapshot>;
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
  onTrayError: async (cb: (message: string) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<{ message?: string; error?: string } | string>("tray-error", (ev) => {
      const p = ev.payload;
      if (typeof p === "string") cb(p);
      else cb(p?.message || p?.error || "Tray action failed");
    });
  },
  onTrayCertRequired: async (cb: (action: string) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<{ action?: string } | string>("tray-cert-required", (ev) => {
      const p = ev.payload;
      if (typeof p === "string") cb(p);
      else cb(p?.action || "optimize");
    });
  },
  checkDesktopUpdate: () => call<UpdateCheckResult>("check_desktop_update"),
  downloadAndInstallUpdate: (expectedVersion?: string, silent = false) =>
    call<UpdateInstallResult>("download_and_install_update", {
      expectedVersion,
      silent,
    }),
  onUpdateProgress: async (cb: (ev: UpdateProgressEvent) => void): Promise<UnlistenFn> => {
    if (!isTauriRuntime()) return () => {};
    return listen<UpdateProgressEvent>("update-progress", (ev) => cb(ev.payload));
  },
};
