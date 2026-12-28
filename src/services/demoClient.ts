import { providerIpPatch, providerSourcePatch } from "../utils/proxyConfig";
import type {
  AlertTestResponse,
  AuditEntry,
  CoreSnapshot,
  CoreUpdateCheckResult,
  CoreUpgradeResult,
  DevToolsCAStatus,
  DiagnosticsHistoryResponse,
  DNSResolveResponse,
  DomainDiagnoseReport,
  FirefoxPolicyApplyResponse,
  FirefoxPolicyResponse,
  FlushResult,
  GitCATrustStatus,
  HealthReport,
  HostsBackupDocument,
  HostsRawDocument,
  JobSnapshot,
  NetworkInterfacesResponse,
  ProxyDomainStatsResponse,
  ProxySNICacheResponse,
  ProxyUpstreamsResponse,
  Rule,
  RuleImportResponse,
  StateResetResponse,
  Subscription,
  SubscriptionPatch,
  SubscriptionPreviewResult,
  SystemDNSResult,
} from "../types/api";
import type {
  AdvancedSettingsValues,
  IpAutoUpdateSettingsValues,
  LoggingSettingsValues,
  SchedulerSettingsValues,
  SpeedTestSettingsValues,
} from "../utils/configDraft";
import { DEMO_HOST_ENTRIES, DEMO_NETWORK_INTERFACES, DEMO_RESOLVERS } from "./demoData";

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
  const probe = (s.config?.probe as Record<string, unknown> | undefined) ?? {};
  const patch = providerIpPatch(s, providerId, ips);
  const existing = s.cloudflare.providers ?? [];
  const found = existing.some((p) => p.id === providerId);
  const nextProviders = found
    ? existing.map((p) => (p.id === providerId ? { ...p, customIps: ips } : p))
    : [
        ...existing,
        {
          id: providerId,
          name: providerId,
          origin: "custom",
          poolSize: ips.length,
          customIps: ips,
          sampleIps: ips.slice(0, 3),
        },
      ];
  return {
    ...s,
    configVersion: s.configVersion + 1,
    config: { ...s.config, probe: { ...probe, ...patch } },
    cloudflare: {
      ...s.cloudflare,
      customIps: providerId === "cloudflare" ? ips : s.cloudflare.customIps,
      providers: nextProviders,
    },
  };
}

export function applyDemoProviderSource(
  s: CoreSnapshot,
  providerId: string,
  sourceUrl: string,
): CoreSnapshot {
  const cleanUrl = sourceUrl.trim();
  const cfgProbe = (s.config?.probe as Record<string, unknown> | undefined) ?? {};
  const { cdnSources } = providerSourcePatch(s, providerId, cleanUrl);

  const existing = s.cloudflare.providers ?? [];
  const found = existing.some((p) => p.id === providerId);
  const nextProviders = found
    ? existing.map((p) =>
        p.id === providerId ? { ...p, source: cleanUrl || undefined } : p,
      )
    : [
        ...existing,
        {
          id: providerId,
          name: providerId,
          source: cleanUrl || undefined,
          origin: "custom",
          poolSize: 0,
          customIps: [],
          sampleIps: [],
        },
      ];
  return {
    ...s,
    configVersion: s.configVersion + 1,
    config: {
      ...s.config,
      probe: {
        ...cfgProbe,
        cdnSources,
      },
    },
    cloudflare: {
      ...s.cloudflare,
      providers: nextProviders,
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
      outboundInterface: next.outboundInterface,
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
        listen: next.proxyListen,
        httpListen: next.proxyHttpListen,
        responseHeaderTimeoutSec: next.proxyResponseHeaderTimeoutSec,
      },
      hosts: {
        ...((s.config?.hosts as Record<string, unknown> | undefined) ?? {}),
        loopbackIP: next.loopbackIP,
      },
      dnsServer: {
        enabled: next.dnsServerEnabled,
        listen: next.dnsServerListen,
        autoConfigureSystemDns: next.dnsAutoConfigureSystemDns,
        allowPrivateForward: next.dnsAllowPrivateForward,
        privateDomains: next.dnsPrivateDomains,
      },
    },
    hosts: {
      ...s.hosts,
      loopbackIP: next.loopbackIP,
    },
    proxy: {
      ...s.proxy,
      listen: next.proxyListen,
      httpListen: next.proxyHttpListen,
      restartRequired:
        s.proxy.restartRequired ||
        (s.proxy.running &&
          (s.proxy.listen !== next.proxyListen || s.proxy.httpListen !== next.proxyHttpListen)),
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
      autoConfigureSystemDns: next.dnsAutoConfigureSystemDns,
      allowPrivateForward: next.dnsAllowPrivateForward,
      privateDomains: next.dnsPrivateDomains,
      systemDnsActive: next.dnsServerEnabled && next.dnsAutoConfigureSystemDns,
      systemDnsInterfaces:
        next.dnsServerEnabled && next.dnsAutoConfigureSystemDns ? ["Ethernet"] : [],
      queries: s.dnsServer?.queries ?? 0,
      ruleHits: s.dnsServer?.ruleHits ?? 0,
      httpsSuppressed: s.dnsServer?.httpsSuppressed ?? 0,
      privateForwarded: s.dnsServer?.privateForwarded ?? 0,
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

export function buildDemoDomainDiagnose(
  domain: string,
  snapshot?: CoreSnapshot,
): DomainDiagnoseReport {
  const clean = domain.trim().toLowerCase().replace(/\.+$/, "");
  const matched = snapshot?.rules?.find(
    (r) =>
      r.enabled &&
      (r.domains ?? []).some((pat) => {
        const p = pat.toLowerCase();
        return p === clean || (p.startsWith("*.") && clean.endsWith(p.slice(1)));
      }),
  );
  const hostsEntry = snapshot?.hosts?.entries?.find(
    (e) => e.domain.toLowerCase() === clean,
  );
  const effectiveMode =
    matched?.mode || snapshot?.modes?.effectiveMode || "combined";
  const effectiveSniMode =
    matched?.sniMode || snapshot?.proxy?.sniMode || "auto";
  const isBlocked = /steam|discord|blocked|pixiv|wikipedia/i.test(clean);

  if (isBlocked) {
    const sniActive = Boolean(snapshot?.modes?.sniGuard);
    return {
      domain: clean,
      matchedRuleId: matched?.id,
      matchedRuleName: matched?.name,
      effectiveMode,
      effectiveSniMode,
      hostsMappedIp: hostsEntry?.ip,
      resolvedIps: ["23.218.210.44", "23.218.210.45"],
      selectedIp: "23.218.210.44",
      tcpLatencyMs: 42.3,
      strategies: [
        {
          strategy: "real",
          ok: false,
          latencyMs: 51.2,
          errorKind: "reset",
          error: "connection reset by peer",
        },
        { strategy: "random", ok: true, latencyMs: 68.4 },
        { strategy: "empty", ok: true, latencyMs: 64.9 },
        { strategy: "fragment", ok: true, latencyMs: 59.1 },
        { strategy: "passthrough", ok: true, latencyMs: 55.6 },
      ],
      httpStatus: 200,
      echSupported: false,
      verdict: "sni_blocked",
      recommendedAction: sniActive ? "use_passthrough" : "enable_sni_guard",
      summary: `Real SNI blocked on ${clean} (23.218.210.44), but evasion succeeded with: random, empty, fragment, passthrough`,
      durationMs: 312,
    };
  }

  return {
    domain: clean,
    matchedRuleId: matched?.id,
    matchedRuleName: matched?.name,
    effectiveMode,
    effectiveSniMode,
    hostsMappedIp: hostsEntry?.ip,
    resolvedIps: ["140.82.121.4", "140.82.121.3"],
    selectedIp: "140.82.121.4",
    tcpLatencyMs: 28.5,
    strategies: [
      { strategy: "real", ok: true, latencyMs: 36.2 },
      { strategy: "ech", ok: true, latencyMs: 35.1 },
      { strategy: "random", ok: true, latencyMs: 41.8 },
      { strategy: "empty", ok: true, latencyMs: 40.4 },
      { strategy: "fragment", ok: true, latencyMs: 38.9 },
      { strategy: "passthrough", ok: true, latencyMs: 37.5 },
    ],
    httpStatus: 200,
    echSupported: true,
    verdict: "healthy",
    recommendedAction: "none",
    summary: `${clean} is directly reachable via 140.82.121.4 (TCP 28.5ms, TLS OK)`,
    durationMs: 184,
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

export function buildDemoProxyStats(): ProxyDomainStatsResponse {
  return {
    items: [
      {
        host: "github.com",
        requests: 342,
        successes: 340,
        errors: 2,
        caTrustErrors: 0,
        bytesIn: 524288,
        bytesOut: 6291456,
        avgLatencyMs: 32.4,
        lastLatencyMs: 29.8,
        lastSniMode: "passthrough",
        lastUpstreamIp: "140.82.121.4",
        lastStatus: 200,
        lastSeenAt: "2026-11-27T08:30:02Z",
      },
      {
        host: "store.steampowered.com",
        requests: 128,
        successes: 127,
        errors: 1,
        caTrustErrors: 0,
        bytesIn: 196608,
        bytesOut: 4194304,
        avgLatencyMs: 49.2,
        lastLatencyMs: 47.6,
        lastSniMode: "fragment",
        lastUpstreamIp: "23.218.210.44",
        lastStatus: 200,
        lastSeenAt: "2026-11-27T08:29:50Z",
      },
      {
        host: "dash.cloudflare.com",
        requests: 86,
        successes: 86,
        errors: 0,
        caTrustErrors: 0,
        bytesIn: 98304,
        bytesOut: 1572864,
        avgLatencyMs: 24.9,
        lastLatencyMs: 24.1,
        lastSniMode: "auto",
        lastUpstreamIp: "104.16.132.229",
        lastStatus: 200,
        lastSeenAt: "2026-11-27T08:29:12Z",
      },
    ],
    totalBytesIn: 819200,
    totalBytesOut: 12058624,
    sniHits: { passthrough: 342, fragment: 128, auto: 86 },
  };
}

export function buildDemoDiagnosticsHistory(): DiagnosticsHistoryResponse {
  return {
    points: [
      {
        timestamp: "2026-11-27T06:00:00Z",
        kind: "probe",
        totalRules: 3,
        okRules: 3,
        noCandidate: 0,
        avgLatencyMs: 44.2,
        avgSpeedKBps: 9820,
        entryCount: 6,
      },
      {
        timestamp: "2026-11-27T07:00:00Z",
        kind: "speedtest",
        totalRules: 3,
        okRules: 3,
        noCandidate: 0,
        avgLatencyMs: 38.6,
        avgSpeedKBps: 12350,
        entryCount: 6,
      },
      {
        timestamp: "2026-11-27T08:00:00Z",
        kind: "apply",
        totalRules: 3,
        okRules: 3,
        noCandidate: 0,
        avgLatencyMs: 35.1,
        avgSpeedKBps: 14820,
        entryCount: 6,
      },
      {
        timestamp: "2026-11-27T08:30:00Z",
        kind: "probe",
        totalRules: 3,
        okRules: 3,
        noCandidate: 0,
        avgLatencyMs: 34.9,
        avgSpeedKBps: 15100,
        entryCount: 6,
      },
    ],
  };
}

export function buildDemoFirefoxPolicy(certPath?: string): FirefoxPolicyResponse {
  const path = certPath || "C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem";
  return {
    policyJson: JSON.stringify(
      {
        policies: {
          Certificates: {
            ImportEnterpriseRoots: true,
            Install: [path],
          },
        },
      },
      null,
      2,
    ),
    paths: {
      windows: "C:\\Program Files\\Mozilla Firefox\\distribution\\policies.json",
      darwin: "/Applications/Firefox.app/Contents/Resources/distribution/policies.json",
      linux: "/etc/firefox/policies/policies.json",
    },
    certPath: path,
  };
}

export function buildDemoAlertTest(provider?: string): AlertTestResponse {
  return {
    sent: true,
    provider: provider || "webhook",
    statusCode: 200,
  };
}

export function buildDemoCoreUpdateCheck(currentVersion = "1.4.3"): CoreUpdateCheckResult {
  return {
    currentVersion,
    latestVersion: currentVersion,
    updateAvailable: false,
    canHotUpdate: false,
    releaseUrl: "https://github.com/Codfish789/NetworkHelper-Core/releases",
    checkedAt: new Date().toISOString(),
    noReleaseYet: false,
  };
}

export function buildDemoSystemDnsResult(active: boolean): SystemDNSResult {
  return {
    applied: active,
    restored: !active,
    active,
    interfaces: ["Ethernet"],
    originalServers: ["192.168.1.1"],
    message: active
      ? "System DNS switched to 127.0.0.1 (1 interface)"
      : "System DNS restored (1 interface)",
  };
}

export function buildDemoFirefoxPolicyApply(installed: boolean): FirefoxPolicyApplyResponse {
  return {
    applied: installed,
    removed: !installed,
    installed,
    path: "C:\\Program Files\\Mozilla Firefox\\distribution\\policies.json",
    certPath: "C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem",
    restartRequired: true,
    message: installed ? "Firefox enterprise policy installed" : "Firefox enterprise policy removed",
  };
}

export function buildDemoGitCaStatus(configured = false): GitCATrustStatus {
  return {
    gitAvailable: true,
    gitVersion: "git version 2.47.1",
    configured,
    mode: configured ? "schannel" : undefined,
    sslBackend: configured ? "schannel" : undefined,
    managedByNetworkHelper: configured,
  };
}

export function buildDemoNetworkInterfaces(configured = ""): NetworkInterfacesResponse {
  return {
    interfaces: DEMO_NETWORK_INTERFACES.interfaces.map((i) => ({
      ...i,
      ipv4: [...(i.ipv4 ?? [])],
      ipv6: [...(i.ipv6 ?? [])],
    })),
    configured: configured.trim() || undefined,
  };
}

export function buildDemoDevToolsCaStatus(
  configuredTools: Iterable<string> = [],
): DevToolsCAStatus {
  const active = new Set(Array.from(configuredTools, (t) => t.toLowerCase()));
  const bundlePath = "C:\\Users\\Demo\\AppData\\Local\\NetworkHelper Desktop\\ca-bundle.pem";
  const specs: Array<{ tool: "node" | "python" | "cargo"; envVars: string[] }> = [
    { tool: "node", envVars: ["NODE_EXTRA_CA_CERTS"] },
    { tool: "python", envVars: ["REQUESTS_CA_BUNDLE", "SSL_CERT_FILE"] },
    { tool: "cargo", envVars: ["CARGO_HTTP_CAINFO"] },
  ];
  return {
    bundlePath: active.size > 0 ? bundlePath : undefined,
    tools: specs.map(({ tool, envVars }) => {
      const configured = active.has(tool);
      return {
        tool,
        envVars,
        configured,
        managedByNetworkHelper: configured,
        currentValue: configured ? bundlePath : undefined,
        customPreserved: false,
      };
    }),
  };
}

export function buildDemoCoreUpgradeResult(
  previousVersion: string,
  targetVersion: string,
): CoreUpgradeResult {
  return {
    upgraded: true,
    previousVersion,
    installedVersion: targetVersion,
    coreSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    checksumVerified: true,
    signatureVerified: true,
    rolledBack: false,
    message: `Core engine upgraded to v${targetVersion}.`,
  };
}

export const DEMO_CA_PEM = [
  "-----BEGIN CERTIFICATE-----",
  "MIIDemoCertificatePlaceholderForBrowserPreviewOnlyNotARealCert==",
  "-----END CERTIFICATE-----",
  "",
].join("\n");
