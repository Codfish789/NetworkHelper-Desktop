export interface EndpointConfig {
  httpUrl: string;
  ipcPath?: string | null;
  secretConfigured?: boolean;
  mode: "service" | "sidecar" | "external" | string;
}

export interface HealthCheckItem {
  domain: string;
  ip: string;
  port: number;
  loopbackOnly?: boolean;
  tcpReachable: boolean;
  tlsValid?: boolean;
  healthy: boolean;
  latencyMs?: number;
  error?: string;
}

export interface HealthReport {
  checkedAt: string;
  total: number;
  healthy: number;
  unhealthy: number;
  items: HealthCheckItem[];
}

export interface ServiceInfo {
  serviceName: string;
  version: string;
  protocolVersion: string;
  ipcEndpoint?: string;
  os: string;
  arch: string;
  pid: number;
  coreRunning: boolean;
  corePid?: number | null;
  coreBinary?: string | null;
  coreSha256?: string | null;
  dataDir: string;
  coreHttpUrl?: string | null;
  coreIpcPath?: string | null;
  restartCount: number;
  lastError?: string | null;
}

export interface ServiceBridgeStatus {
  serviceReachable: boolean;
  serviceModeActive: boolean;
  sidecarRunning: boolean;
  coreBinaryPath?: string | null;
  serviceBinaryPath?: string | null;
  serviceInfo?: ServiceInfo | null;
  os: string;
  arch: string;
}

export interface CoreInfo {
  version: string;
  commit: string;
  buildDate: string;
  protocolVersion: string;
  minProtocolVersion: string;
  instanceId: string;
  generation: number;
  os: string;
  arch: string;
  pid: number;
  startedAt: string;
  mode: string;
  capabilities: {
    hostsWritable: boolean;
    proxySupported: boolean;
    caTrustManage: boolean;
    redirectSupport: boolean;
    icmpSupport: boolean;
  };
  paths: {
    dataDir: string;
    configFile: string;
    rulesFile: string;
    stateFile: string;
    caDir: string;
    hostsFile: string;
    ipcAddress?: string;
  };
}

export interface Rule {
  id: string;
  name: string;
  group: string;
  enabled: boolean;
  domains: string[];
  resolveDomains?: string[];
  staticIPs?: string[];
  port?: number;
  probeUrl?: string;
  forceCloudflare?: boolean;
  note?: string;
  subscriptionId?: string;
  builtin?: boolean;
}

export interface RuleGroup {
  name: string;
  total: number;
  enabled: number;
}

export interface HostsEntry {
  domain: string;
  ip: string;
  ruleId?: string;
}

export interface HostsStatus {
  path: string;
  tag: string;
  mode: "direct" | "loopback" | string;
  loopbackIP: string;
  writable: boolean;
  writeError?: string;
  hasBackup: boolean;
  digest: string;
  entryCount: number;
  entries: HostsEntry[];
  lockHolder?: string;
}

export interface ProxyStatus {
  running: boolean;
  listen: string;
  httpListen: string;
  sniMode: string;
  allowAll: boolean;
  allowedCount: number;
  restartRequired: boolean;
  startedAt?: string;
  activeConns: number;
  httpsRequests: number;
  httpRequests: number;
  tunneledConns: number;
  certCacheSize: number;
  lastUpstreamIp?: string;
  lastError?: string;
}

export interface CAStatus {
  caDir: string;
  certPath: string;
  keyPath: string;
  exists: boolean;
  valid: boolean;
  permissionsSafe: boolean;
  fingerprintSha256?: string;
  subject?: string;
  notBefore?: string;
  notAfter?: string;
  systemTrusted: boolean;
  systemUntrusted?: boolean;
  systemTrustDetail?: string;
  nssTrusted: boolean;
  nssDetail?: string;
  error?: string;
}

export interface RedirectStatus {
  supported: boolean;
  needed: boolean;
  installed: boolean;
  loopbackIP: string;
  targetPort: number;
  command?: string;
  detail?: string;
}

export interface SchedulerEvent {
  timestamp: string;
  kind: string;
  message: string;
}

export interface SchedulerStatus {
  running: boolean;
  refreshIntervalSec: number;
  healthCheckSec: number;
  refreshOnStartup: boolean;
  runCount: number;
  healthCount: number;
  lastRefreshAt?: string;
  nextRefreshAt?: string;
  lastHealthAt?: string;
  lastError?: string;
  recentEvents?: SchedulerEvent[];
}

export interface CloudflarePoolStatus {
  enabled: boolean;
  source: string;
  origin: string;
  poolSize: number;
  customIps?: string[];
  sampleIps?: string[];
  updatedAt?: string;
  lastError?: string;
}

export interface RuleProbeResult {
  ruleId: string;
  ruleName: string;
  group: string;
  status: string;
  reused?: boolean;
  sniBlocked?: boolean;
  sniRescued?: boolean;
  systemFallback?: boolean;
  cloudflareActive?: boolean;
  reason?: string;
  selectedIp?: string;
  selectedIpv6?: string;
  bestLatencyMs?: number;
  jitterMs?: number;
  speedKBps?: number;
  durationMs: number;
  measuredAt: string;
}

export interface HostsDiffEntry {
  action: "add" | "replace" | "remove" | "unchanged";
  domain: string;
  oldIp?: string;
  newIp?: string;
  ruleId?: string;
}

export interface ApplyPlan {
  planId: string;
  createdAt: string;
  expiresAt: string;
  mode: string;
  configVersion: number;
  rulesVersion: number;
  hostsDigest: string;
  consumed: boolean;
  entries: HostsEntry[];
  changes: HostsDiffEntry[];
  summary: {
    added: number;
    replaced: number;
    removed: number;
    unchanged: number;
  };
}

export interface JobSnapshot {
  jobId: string;
  kind: string;
  source: string;
  status: "queued" | "running" | "canceling" | "completed" | "failed" | "canceled";
  seq: number;
  phase?: string;
  message?: string;
  done: number;
  total: number;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  report?: unknown;
  error?: { code: string; message: string };
}

export interface ResolverNodeResult {
  name: string;
  type: string;
  address: string;
  success: boolean;
  latencyMs: number;
  ips?: string[];
  error?: string;
}

export interface DoctorReport {
  checkedAt: string;
  problems: number;
  warnings: number;
  items: {
    id: string;
    name: string;
    status: "ok" | "warn" | "fail" | "skip";
    detail: string;
    hint?: string;
  }[];
}

export interface LogEntry {
  seq: number;
  timestamp: string;
  level: string;
  component: string;
  message: string;
}

export interface IPAutoUpdateConfig {
  enabled: boolean;
  intervalSec: number;
  attemptsPerInterval: number;
  retryBackoffSec: number;
  refreshCloudflarePool: boolean;
  probeOnUpdate: boolean;
  applyOnUpdate: boolean;
  customFeedUrls?: string[];
}

export interface IPAutoUpdateEvent {
  timestamp: string;
  kind: string;
  attemptNum?: number;
  poolSize?: number;
  message: string;
}

export interface IPAutoUpdateStatus {
  running: boolean;
  enabled: boolean;
  intervalSec: number;
  attemptsPerInterval: number;
  attemptSpacingSec: number;
  retryBackoffSec: number;
  refreshCloudflarePool: boolean;
  probeOnUpdate: boolean;
  applyOnUpdate: boolean;
  customFeedUrls?: string[];
  attemptsInWindow: number;
  totalAttempts: number;
  lastAttemptAt?: string;
  nextAttemptAt?: string;
  lastSuccessAt?: string;
  lastPoolSize?: number;
  lastError?: string;
  recentEvents?: IPAutoUpdateEvent[];
}

export interface Subscription {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  updateIntervalSec: number;
  autoApply: boolean;
  groupPrefix?: string;
  expectedSha256?: string;
  ed25519PublicKey?: string;
  signature?: string;
  lastSyncAt?: string;
  lastSuccessAt?: string;
  nextSyncAt?: string;
  lastAppliedAt?: string;
  lastEtag?: string;
  lastHash?: string;
  ruleCount?: number;
  lastError?: string;
}

export interface SubscriptionPreviewResult {
  subscriptionId: string;
  sha256: string;
  signatureValid?: boolean;
  incomingRules: number;
  addedIds?: string[];
  updatedIds?: string[];
  removedIds?: string[];
  customIpsCount?: number;
  checkedAt: string;
}

export interface HostsBackupInfo {
  id: string;
  createdAt: string;
  sizeBytes: number;
  entryCount: number;
}

export interface AuditEntry {
  timestamp: string;
  action: string;
  actor: string;
  outcome: string;
  detail?: string;
  meta?: Record<string, unknown>;
}

export interface SubscriptionSyncResult {
  subscriptionId: string;
  changed: boolean;
  notModified?: boolean;
  ruleCount: number;
  applied: boolean;
  syncedAt: string;
  error?: string;
}

export interface ModeStatus {
  hostsOptimize: boolean;
  sniGuard: boolean;
  effectiveMode: "hosts_optimize" | "sni_guard" | "combined" | "disabled" | string;
}

export interface CoreSnapshot {
  info: CoreInfo;
  activeLocale?: string;
  modes: ModeStatus;
  configVersion: number;
  rulesVersion: number;
  eventCursor: number;
  config: Record<string, unknown>;
  rules: Rule[];
  groups: RuleGroup[];
  hosts: HostsStatus;
  proxy: ProxyStatus;
  ca: CAStatus;
  redirect: RedirectStatus;
  scheduler: SchedulerStatus;
  ipAutoUpdate?: IPAutoUpdateStatus;
  subscriptions?: Subscription[];
  cloudflare: CloudflarePoolStatus;
  activeJob?: JobSnapshot | null;
  lastJob?: JobSnapshot | null;
  lastResults?: RuleProbeResult[];
  lastAppliedAt?: string;
}
