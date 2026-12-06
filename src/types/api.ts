export type NavPage = "home" | "rules" | "proxy" | "activity" | "settings";
export type ThemePreference = "auto" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type AccentPreset = "blue" | "indigo" | "emerald" | "slate";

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

export interface HostsRawDocument {
  path: string;
  writable: boolean;
  digest: string;
  sizeBytes: number;
  content: string;
}

export interface HostsRawWriteOptions {
  content: string;
  expectedDigest?: string;
  createBackup?: boolean;
  flushDns?: boolean;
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

export interface CDNProviderStatus {
  id: string;
  name: string;
  source?: string;
  origin?: "remote" | "cache" | "builtin" | string;
  poolSize: number;
  customIps?: string[];
  sampleIps?: string[];
  updatedAt?: string;
  lastError?: string;
}

export interface CloudflarePoolStatus {
  enabled: boolean;
  source: string;
  origin: string;
  poolSize: number;
  customIps?: string[];
  sampleIps?: string[];
  providers?: CDNProviderStatus[];
  updatedAt?: string;
  lastError?: string;
}

export interface DomainSelection {
  domain: string;
  ipv4?: string;
  ipv6?: string;
  latencyMs: number;
  jitterMs: number;
  speedKBps?: number;
  tlsVerified: boolean;
  source?: string;
}

export interface RuleProbeResult {
  ruleId: string;
  ruleName: string;
  group: string;
  signature?: string;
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
  selections?: DomainSelection[];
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
  modes?: ModeStatus;
  configVersion: number;
  rulesVersion: number;
  hostsDigest: string;
  consumed: boolean;
  entries: HostsEntry[];
  changes: HostsDiffEntry[];
  results?: RuleProbeResult[];
  summary: {
    added: number;
    replaced: number;
    removed: number;
    unchanged: number;
  };
}

export interface ApplyOutcome {
  action: string;
  success: boolean;
  partialSuccess?: boolean;
  hostsCommitted?: boolean;
  entryCount?: number;
  hostsError?: string;
  flushError?: string;
  flush?: {
    status?: string;
    error?: string;
  };
  stateError?: string;
  planId?: string;
  results?: RuleProbeResult[];
  warnings?: string[];
  appliedAt?: string;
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
  fields?: Record<string, unknown>;
}

export interface LoggingStatus {
  level: "debug" | "info" | "warn" | "error" | string;
  fileEnabled: boolean;
  filePath?: string;
  fileSize: number;
  maxFileMB: number;
  maxBackups: number;
  ringCount: number;
  ringCap: number;
  totalLogged: number;
  components?: string[];
  lastError?: string;
}

export interface DesktopLogsSnapshot {
  entries: LogEntry[];
  filePath?: string;
  fileSize: number;
  ringCount: number;
  ringCap: number;
  lastError?: string;
}

export interface LogQueryOptions {
  level?: string;
  minLevel?: string;
  component?: string;
  query?: string;
  limit?: number;
  sinceSeq?: number;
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

export interface SpeedTestEvent {
  timestamp: string;
  kind: string;
  avgKBps?: number;
  maxKBps?: number;
  tested?: number;
  message: string;
}

export interface SpeedTestScheduleStatus {
  running: boolean;
  enabled: boolean;
  intervalSec: number;
  applyOnSuccess: boolean;
  runCount: number;
  lastRunAt?: string;
  nextRunAt?: string;
  lastAvgKBps?: number;
  lastMaxKBps?: number;
  lastError?: string;
  recentEvents?: SpeedTestEvent[];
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
  cachedCustomIps?: string[];
  cachedIpFeeds?: string[];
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

export interface SubscriptionSyncResult {
  subscriptionId: string;
  changed: boolean;
  notModified?: boolean;
  ruleCount: number;
  applied: boolean;
  applyOutcome?: ApplyOutcome;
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
  speedTestSchedule?: SpeedTestScheduleStatus;
  subscriptions?: Subscription[];
  cloudflare: CloudflarePoolStatus;
  logging?: LoggingStatus;
  activeJob?: JobSnapshot | null;
  lastJob?: JobSnapshot | null;
  lastResults?: RuleProbeResult[];
  lastAppliedAt?: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  releaseName?: string;
  releaseNotes?: string;
  publishedAt?: string;
  releaseUrl?: string;
  assetName?: string;
  assetSize?: number;
  sha256?: string;
  canAutoInstall: boolean;
  checkedAt: string;
  noReleaseYet: boolean;
}

export interface UpdateProgressEvent {
  stage: "downloading" | "verifying" | "installing" | string;
  downloadedBytes: number;
  totalBytes?: number;
  percent?: number;
}

export interface UpdateInstallResult {
  version: string;
  assetName: string;
  sha256: string;
  installerPath: string;
  launched: boolean;
  shouldExit: boolean;
}
