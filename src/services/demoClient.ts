import type {
  ApplyPlan,
  AuditEntry,
  CoreSnapshot,
  DNSResolveResponse,
  FlushResult,
  HealthReport,
  HostsBackupDocument,
  HostsRawDocument,
  JobSnapshot,
  ProxySNICacheResponse,
  ProxyUpstreamsResponse,
  Rule,
  RuleImportResponse,
  StateResetResponse,
  Subscription,
  SubscriptionPatch,
  SubscriptionPreviewResult,
} from "../types/api";
import type {
  AdvancedSettingsValues,
  IpAutoUpdateSettingsValues,
  LoggingSettingsValues,
  SchedulerSettingsValues,
  SpeedTestSettingsValues,
} from "../utils/configDraft";
import { DEMO_HOST_ENTRIES, DEMO_RESOLVERS } from "./demoData";

export function applyDemoMode(
  s: CoreSnapshot,
  hostsOptimize: boolean,
  sniGuard: boolean,
): CoreSnapshot {
  return {
    ...s,
    modes: {
      hostsOptimize,
      sniGuard,
      effectiveMode:
        hostsOptimize && sniGuard
          ? "combined"
          : hostsOptimize
            ? "hosts_optimize"
            : sniGuard
              ? "sni_guard"
              : "disabled",
    },
    proxy: sniGuard ? { ...s.proxy, running: true } : s.proxy,
  };
}

export function applyDemoOptimization(s: CoreSnapshot): CoreSnapshot {
  return {
    ...s,
    hosts: {
      ...s.hosts,
      entryCount: DEMO_HOST_ENTRIES.length,
      entries: DEMO_HOST_ENTRIES,
    },
    lastAppliedAt: new Date().toISOString(),
  };
}

export function buildDemoPreviewPlan(s: CoreSnapshot): ApplyPlan {
  const now = Date.now();
  const existingMap = new Map(s.hosts.entries.map((e) => [e.domain, e.ip]));
  const changes = DEMO_HOST_ENTRIES.map((entry) => {
    const oldIp = existingMap.get(entry.domain);
    if (!oldIp) return { action: "add" as const, domain: entry.domain, newIp: entry.ip, ruleId: entry.ruleId };
    if (oldIp !== entry.ip) {
      return { action: "replace" as const, domain: entry.domain, oldIp, newIp: entry.ip, ruleId: entry.ruleId };
    }
    return { action: "unchanged" as const, domain: entry.domain, oldIp, newIp: entry.ip, ruleId: entry.ruleId };
  });
  return {
    planId: `demo-plan-${now.toString(16)}`,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 5 * 60 * 1000).toISOString(),
    mode: s.hosts.mode,
    modes: s.modes,
    configVersion: s.configVersion,
    rulesVersion: s.rulesVersion,
    hostsDigest: s.hosts.digest,
    consumed: false,
    entries: DEMO_HOST_ENTRIES,
    changes,
    results: s.lastResults ?? [],
    summary: {
      added: changes.filter((c) => c.action === "add").length,
      replaced: changes.filter((c) => c.action === "replace").length,
      removed: 0,
      unchanged: changes.filter((c) => c.action === "unchanged").length,
    },
    skippedNoCandidate: 0,
    skippedRules: [],
    warnings: [],
  };
}

export function applyDemoSaveRule(s: CoreSnapshot, rule: Rule): CoreSnapshot {
  const exists = s.rules.some((r) => r.id === rule.id);
  const rules = exists ? s.rules.map((r) => (r.id === rule.id ? rule : r)) : [...s.rules, rule];
  return { ...s, rules };
}

export function applyDemoUpsertSub(s: CoreSnapshot, sub: Subscription): CoreSnapshot {
  const subs = s.subscriptions ?? [];
  const exists = subs.some((x) => x.id === sub.id);
  return {
    ...s,
    subscriptions: exists ? subs.map((x) => (x.id === sub.id ? { ...x, ...sub } : x)) : [...subs, sub],
  };
}

export function applyDemoPatchSub(
  s: CoreSnapshot,
  id: string,
  patch: SubscriptionPatch,
): CoreSnapshot {
  return {
    ...s,
    subscriptions: (s.subscriptions ?? []).map((x) => (x.id === id ? { ...x, ...patch } : x)),
  };
}

export function applyDemoDeleteSub(
  s: CoreSnapshot,
  id: string,
  removeRules: boolean,
): CoreSnapshot {
  return {
    ...s,
    subscriptions: (s.subscriptions ?? []).filter((x) => x.id !== id),
    rules: removeRules ? s.rules.filter((r) => r.subscriptionId !== id) : s.rules,
  };
}

export function applyDemoStrategy(s: CoreSnapshot, sniMode: string): CoreSnapshot {
  return {
    ...s,
    config: {
      ...s.config,
      proxy: {
        ...((s.config?.proxy as Record<string, unknown> | undefined) ?? {}),
        sniMode,
      },
    },
    proxy: { ...s.proxy, sniMode, restartRequired: s.proxy.running },
  };
}

export function applyDemoProviderIps(
  s: CoreSnapshot,
  providerId: string,
  ips: string[],
): CoreSnapshot {
  return {
    ...s,
    cloudflare: {
      ...s.cloudflare,
      customIps: providerId === "cloudflare" ? ips : s.cloudflare.customIps,
      providers: (s.cloudflare.providers ?? []).map((p) =>
        p.id === providerId ? { ...p, customIps: ips } : p,
      ),
    },
  };
}

export function applyDemoRefreshPool(s: CoreSnapshot, provider?: string): CoreSnapshot {
  const nowIso = new Date().toISOString();
  return {
    ...s,
    cloudflare: {
      ...s.cloudflare,
      updatedAt: nowIso,
      providers: (s.cloudflare.providers ?? []).map((p) =>
        (!provider || p.id === provider) && p.source
          ? { ...p, origin: "remote", updatedAt: nowIso, lastError: undefined }
          : p,
      ),
    },
  };
}

export function applyDemoLogging(s: CoreSnapshot, next: LoggingSettingsValues): CoreSnapshot {
  return {
    ...s,
    configVersion: s.configVersion + 1,
    config: {
      ...s.config,
      logging: {
        ...((s.config?.logging as Record<string, unknown> | undefined) ?? {}),
        level: next.logLevel,
        fileEnabled: next.logFileEnabled,
      },
    },
    logging: s.logging
      ? { ...s.logging, level: next.logLevel, fileEnabled: next.logFileEnabled }
      : undefined,
  };
}

export function applyDemoScheduler(s: CoreSnapshot, next: SchedulerSettingsValues): CoreSnapshot {
  return {
    ...s,
    configVersion: s.configVersion + 1,
    config: {
      ...s.config,
      scheduler: {
        ...((s.config?.scheduler as Record<string, unknown> | undefined) ?? {}),
        autoStart: next.autoStart,
        refreshIntervalSec: next.refreshIntervalSec,
        healthCheckSec: next.healthCheckSec,
      },
    },
    scheduler: {
      ...s.scheduler,
      running: s.scheduler.running && (next.refreshIntervalSec > 0 || next.healthCheckSec > 0),
      refreshIntervalSec: next.refreshIntervalSec,
      healthCheckSec: next.healthCheckSec,
    },
  };
}

export function applyDemoSpeedTest(s: CoreSnapshot, next: SpeedTestSettingsValues): CoreSnapshot {
  return {
    ...s,
    configVersion: s.configVersion + 1,
    config: {
      ...s.config,
      speedTestSchedule: {
        ...((s.config?.speedTestSchedule as Record<string, unknown> | undefined) ?? {}),
        enabled: next.enabled,
        intervalSec: next.intervalSec,
        applyOnSuccess: next.applyOnSuccess,
      },
    },
    speedTestSchedule: {
      running: next.enabled,
      enabled: next.enabled,
      intervalSec: next.intervalSec,
      applyOnSuccess: next.applyOnSuccess,
      runCount: s.speedTestSchedule?.runCount ?? 0,
      lastRunAt: s.speedTestSchedule?.lastRunAt,
      nextRunAt: next.enabled
        ? new Date(Date.now() + next.intervalSec * 1000).toISOString()
        : undefined,
      lastAvgKBps: s.speedTestSchedule?.lastAvgKBps,
      lastMaxKBps: s.speedTestSchedule?.lastMaxKBps,
      lastError: s.speedTestSchedule?.lastError,
      recentEvents: s.speedTestSchedule?.recentEvents ?? [],
    },
  };
}

export function applyDemoIpUpdate(s: CoreSnapshot, next: IpAutoUpdateSettingsValues): CoreSnapshot {
  return {
    ...s,
    configVersion: s.configVersion + 1,
    config: {
      ...s.config,
      ipAutoUpdate: {
        ...((s.config?.ipAutoUpdate as Record<string, unknown> | undefined) ?? {}),
        enabled: next.enabled,
        intervalSec: next.intervalSec,
        attemptsPerInterval: next.attemptsPerInterval,
        retryBackoffSec: next.retryBackoffSec,
        probeOnUpdate: next.probeOnUpdate,
        applyOnUpdate: next.applyOnUpdate,
      },
    },
    ipAutoUpdate: s.ipAutoUpdate
      ? {
          ...s.ipAutoUpdate,
          enabled: next.enabled,
          running: next.enabled,
          intervalSec: next.intervalSec,
          attemptsPerInterval: next.attemptsPerInterval,
          retryBackoffSec: next.retryBackoffSec,
          probeOnUpdate: next.probeOnUpdate,
          applyOnUpdate: next.applyOnUpdate,
        }
      : undefined,
  };
}

export function applyDemoAdvanced(s: CoreSnapshot, next: AdvancedSettingsValues): CoreSnapshot {
  return {
    ...s,
    configVersion: s.configVersion + 1,
    config: {
      ...s.config,
      scheduler: {
        ...((s.config?.scheduler as Record<string, unknown> | undefined) ?? {}),
        refreshOnStartup: next.refreshOnStartup,
      },
      ipAutoUpdate: {
        ...((s.config?.ipAutoUpdate as Record<string, unknown> | undefined) ?? {}),
        refreshCloudflarePool: next.refreshCloudflarePool,
        customFeedUrls: next.customFeedUrls,
      },
      probe: {
        ...((s.config?.probe as Record<string, unknown> | undefined) ?? {}),
        preferFamily: next.preferFamily,
      },
      logging: {
        ...((s.config?.logging as Record<string, unknown> | undefined) ?? {}),
        maxFileMB: next.logMaxFileMB,
        maxBackups: next.logMaxBackups,
      },
      proxy: {
        ...((s.config?.proxy as Record<string, unknown> | undefined) ?? {}),
        responseHeaderTimeoutSec: next.proxyResponseHeaderTimeoutSec,
      },
      dnsServer: {
        enabled: next.dnsServerEnabled,
        listen: next.dnsServerListen,
      },
    },
    scheduler: { ...s.scheduler, refreshOnStartup: next.refreshOnStartup },
    ipAutoUpdate: s.ipAutoUpdate
      ? {
          ...s.ipAutoUpdate,
          refreshCloudflarePool: next.refreshCloudflarePool,
          customFeedUrls: next.customFeedUrls,
        }
      : undefined,
    logging: s.logging
      ? { ...s.logging, maxFileMB: next.logMaxFileMB, maxBackups: next.logMaxBackups }
      : undefined,
    dnsServer: {
      running: next.dnsServerEnabled,
      enabled: next.dnsServerEnabled,
      listen: next.dnsServerListen,
      queries: s.dnsServer?.queries ?? 0,
      ruleHits: s.dnsServer?.ruleHits ?? 0,
    },
  };
}

export function buildDemoHealthReport(): HealthReport {
  return {
    checkedAt: new Date().toISOString(),
    total: 2,
    healthy: 2,
    unhealthy: 0,
    items: [
      {
        domain: "github.com",
        ruleId: "github-core",
        ip: "140.82.121.4",
        port: 443,
        tcpReachable: true,
        tlsValid: true,
        healthy: true,
        latencyMs: 31.4,
      },
      {
        domain: "dash.cloudflare.com",
        ruleId: "cloudflare-edge",
        ip: "104.16.132.229",
        port: 443,
        tcpReachable: true,
        tlsValid: true,
        healthy: true,
        latencyMs: 24.6,
      },
    ],
  };
}

export function buildDemoSubPreview(id: string): SubscriptionPreviewResult {
  return {
    subscriptionId: id,
    sha256: "e3b0c44298fc1c149afbf4c8996fb924",
    incomingRules: 12,
    addedIds: ["edge-sample"],
    updatedIds: [],
    removedIds: [],
    checkedAt: new Date().toISOString(),
  };
}

export function buildDemoImportResponse(total: number): RuleImportResponse {
  return {
    version: 9,
    imported: 1,
    total,
    customIpsImported: 0,
    ipFeedsImported: 0,
    warnings: [],
  };
}

export function buildDemoBackupDoc(backupId: string, raw: HostsRawDocument): HostsBackupDocument {
  return {
    id: backupId,
    createdAt: "2026-11-27T08:30:02Z",
    sizeBytes: raw.sizeBytes,
    content: raw.content,
  };
}

export function buildDemoDnsResolve(domain: string): DNSResolveResponse {
  return {
    domain,
    ips: ["140.82.121.4", "140.82.121.3"],
    systemFallback: false,
    stats: DEMO_RESOLVERS,
    durationMs: 28,
  };
}

export function buildDemoProxyUpstreams(): ProxyUpstreamsResponse {
  return {
    upstreams: {
      "github.com": ["140.82.121.4", "140.82.121.3"],
      "store.steampowered.com": ["23.218.210.44"],
    },
  };
}

export function buildDemoProxySniCache(): ProxySNICacheResponse {
  return {
    entries: [
      {
        host: "store.steampowered.com",
        mode: "fragment",
        expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      },
    ],
  };
}

export function buildDemoAudit(): AuditEntry[] {
  return [
    {
      timestamp: "2026-11-27T08:30:02Z",
      action: "hosts.apply",
      actor: "desktop",
      outcome: "ok",
      detail: "entries=6",
    },
    {
      timestamp: "2026-11-27T08:25:00Z",
      action: "config.patch",
      actor: "desktop",
      outcome: "ok",
      detail: "version=12 mode=combined",
    },
  ];
}

export function buildDemoJobs(): JobSnapshot[] {
  return [
    {
      jobId: "demo-job-1",
      kind: "apply",
      source: "desktop",
      status: "completed",
      seq: 5,
      message: "Applied 6 entries",
      done: 3,
      total: 3,
      startedAt: "2026-11-27T08:30:00Z",
      updatedAt: "2026-11-27T08:30:02Z",
      completedAt: "2026-11-27T08:30:02Z",
    },
  ];
}

export function buildDemoFlushResult(): FlushResult {
  return { status: "ok", attempts: 1, successes: 1, commands: ["ipconfig /flushdns"] };
}

export function buildDemoStateReset(): StateResetResponse {
  return { reset: true, backupPath: "state.json.bak" };
}

export const DEMO_CA_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIDemoCertificatePlaceholderForBrowserPreviewOnlyNotARealCert==",
  "-----END CERTIFICATE-----",
  "",
].join("\n");
