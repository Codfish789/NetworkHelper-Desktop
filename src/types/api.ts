export type NavPage = "home" | "rules" | "proxy" | "activity" | "settings";
export type ThemePreference = "auto" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type AccentPreset = "blue" | "indigo" | "emerald" | "slate";
export type PreferFamily = "dual" | "ipv4" | "ipv6" | "ipv4_only" | "ipv6_only";
export type ProxySniMode = "auto" | "random" | "empty" | "real" | "fragment" | "passthrough";
export type RuleModeOverride = "hosts_optimize" | "sni_guard" | "combined" | "";
export type RulePreferFamily = "auto" | PreferFamily | "";
export type CdnProviderId =
  | "cloudflare"
  | "fastly"
  | "cloudfront"
  | "akamai"
  | "gcore"
  | "bunny"
  | "";
export type DesktopLogLevel = "error" | "warn" | "info" | "debug" | "trace";

export interface HealthCheckItem {
  domain: string;
  ruleId?: string;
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
  sniMode?: ProxySniMode | "";
  mode?: RuleModeOverride;
  preferFamily?: RulePreferFamily;
  tlsCheck?: boolean;
  cdnProvider?: CdnProviderId;
  customSni?: string;
  excludeDomains?: string[];
  note?: string;
  subscriptionId?: string;
  builtin?: boolean;
}

export interface RuleGroup {
  name: string;
  total: number;
  enabled: number;
}

export interface RulesResponse {
  version: number;
  rules: Rule[];
  groups: RuleGroup[];
}

export interface RuleImportResponse {
  version: number;
  imported: number;
  total: number;
  customIpsImported?: number;
  ipFeedsImported?: number;
  warnings?: string[];
}

export interface HostsEntry {
  domain: string;
  ip: string;
  ruleId?: string;
}

export interface HostsStatus {
  path: string;
  tag: string;
  mode: "ip" | "loopback";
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
  httpListenError?: string;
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

export interface ProxyUpstreamsResponse {
  upstreams: Record<string, string[]>;
}

export interface ProxySNICacheEntry {
  host: string;
  mode: string;
  expiresAt?: string;
}

export interface ProxySNICacheResponse {
  entries: ProxySNICacheEntry[];
}

export interface DNSServerConfig {
  enabled: boolean;
  listen: string;
}

export interface DNSServerPatch {
  enabled?: boolean;
  listen?: string;
}

export interface DNSServerStatus {
  running: boolean;
  enabled: boolean;
  listen: string;
  queries: number;
  ruleHits: number;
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

export interface CandidateMetric {
  ip: string;
  family: string;
  source: string;
  tcpReachable: boolean;
  tcpLatencyMs: number;
  jitterMs: number;
  icmpLatencyMs?: number;
  tlsChecked: boolean;
  tlsValid: boolean;
  tlsLatencyMs?: number;
  tlsErrorKind?: string;
  tlsError?: string;
  domainTlsValid?: Record<string, boolean>;
  resolvedDomains?: string[];
  speedBytesSec?: number;
  score: number;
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
  cdnProviders?: string[];
  reason?: string;
  selectedIp?: string;
  selectedIpv6?: string;
  bestLatencyMs?: number;
  jitterMs?: number;
  speedKBps?: number;
  selections?: DomainSelection[];
  candidates?: CandidateMetric[];
  resolverStats?: ResolverNodeResult[];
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
  skippedNoCandidate?: number;
  skippedRules?: string[];
  warnings?: string[];
}

export interface FlushResult {
  status: "ok" | "failed" | "skipped" | "unsupported" | string;
  attempts?: number;
  successes?: number;
  commands?: string[];
  error?: string;
}

export interface ApplyOutcome {
  action: string;
  success: boolean;
  partialSuccess?: boolean;
  hostsCommitted?: boolean;
  entryCount?: number;
  skippedNoCandidate?: number;
  skippedRules?: string[];
  flush?: FlushResult;
  stateUpdated?: boolean;
  stateError?: string;
  planId?: string;
  results?: RuleProbeResult[];
  warnings?: string[];
  appliedAt?: string;
}

export interface JobSnapshot {
  jobId: string;
  requestId?: string;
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

export interface DNSResolveResponse {
  domain: string;
  ips: string[];
  systemFallback?: boolean;
  stats?: ResolverNodeResult[];
  durationMs: number;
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

export interface DomainStrategyCheck {
  strategy: string;
  ok: boolean;
  latencyMs?: number;
  errorKind?: string;
  error?: string;
}

export interface DomainDiagnoseReport {
  domain: string;
  matchedRuleId?: string;
  matchedRuleName?: string;
  effectiveMode: string;
  effectiveSniMode: string;
  hostsMappedIp?: string;
  resolvedIps: string[];
  selectedIp?: string;
  tcpLatencyMs?: number;
  strategies: DomainStrategyCheck[];
  httpStatus?: number;
  verdict:
    | "healthy"
    | "sni_blocked"
    | "dns_failed"
    | "tcp_unreachable"
    | "http_error"
    | "no_candidate"
    | string;
  recommendedAction?:
    | "none"
    | "enable_sni_guard"
    | "use_passthrough"
    | "use_fragment"
    | "refresh_cdn_pool"
    | "check_network"
    | string;
  summary: string;
  durationMs: number;
}

export interface AuditEntry {
  timestamp: string;
  action: string;
  actor: string;
  outcome: "ok" | "error" | string;
  detail?: string;
  meta?: Record<string, unknown>;
}

export interface StateResetResponse {
  reset: boolean;
  backupPath?: string;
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
  droppedCount: number;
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

export interface SubscriptionPatch {
  name?: string;
  url?: string;
  enabled?: boolean;
  updateIntervalSec?: number;
  autoApply?: boolean;
  groupPrefix?: string;
  expectedSha256?: string;
  ed25519PublicKey?: string;
  signature?: string;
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

export interface HostsBackupDocument {
  id: string;
  createdAt: string;
  sizeBytes: number;
  content: string;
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
  dnsServer?: DNSServerStatus;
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

export interface DesktopPreferences {
  autostart: boolean;
  startMinimized: boolean;
  closeToTray: boolean;
  autoCheckUpdates: boolean;
  persistCore: boolean;
  logLevel: DesktopLogLevel | string;
  onboardingCompleted: boolean;
}

export const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  autostart: false,
  startMinimized: false,
  closeToTray: true,
  autoCheckUpdates: true,
  persistCore: false,
  logLevel: "info",
  onboardingCompleted: true,
};

export interface TrayErrorEvent {
  action: string;
  message: string;
  hidden: boolean;
}

export interface EngineServiceStatus {
  serviceName?: string;
  version?: string;
  protocolVersion?: string;
  ipcEndpoint?: string;
  os?: string;
  arch?: string;
  pid: number;
  coreRunning: boolean;
  corePid?: number;
  dataDir?: string;
  coreHttpUrl?: string;
  coreIpcPath?: string;
  restartCount: number;
  lastError?: string;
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
  checksumProvided: boolean;
  checksumVerified: boolean;
  signatureVerified: boolean;
  canDownload: boolean;
  canAutoInstall: boolean;
  checkedAt: string;
  noReleaseYet: boolean;
}

export interface UpdateProgressEvent {
  stage: "downloading" | "verifying" | "installing" | "canceled" | string;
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
  checksumVerified: boolean;
  signatureVerified: boolean;
  reusedCached: boolean;
}

export interface ConfigPatchRequest {
  expectedVersion?: number;
  language?: string;
  hostsOptimize?: boolean;
  sniGuard?: boolean;
  hostsMode?: "ip" | "loopback";
  loopbackIP?: string;
  refreshIntervalSec?: number;
  healthCheckSec?: number;
  refreshOnStartup?: boolean;
  autoStart?: boolean;
  proxyEnabled?: boolean;
  proxyListen?: string;
  proxyHttpListen?: string;
  proxySniMode?: ProxySniMode;
  proxyAllowAll?: boolean;
  proxyAllowedDomains?: string[];
  proxyIdleTimeoutSec?: number;
  proxyMaxConnections?: number;
  proxyResponseHeaderTimeoutSec?: number;
  controlAllowedOrigins?: string[];
  cloudflareOptimize?: boolean;
  cloudflareCustomIPs?: string[];
  cdnCustomIPs?: Record<string, string[]>;
  cdnSources?: Record<string, string>;
  speedEnabled?: boolean;
  preferFamily?: PreferFamily;
  ipAutoUpdate?: {
    enabled?: boolean;
    intervalSec?: number;
    attemptsPerInterval?: number;
    retryBackoffSec?: number;
    refreshCloudflarePool?: boolean;
    probeOnUpdate?: boolean;
    applyOnUpdate?: boolean;
    customFeedUrls?: string[];
  };
  speedTestSchedule?: {
    enabled?: boolean;
    intervalSec?: number;
    applyOnSuccess?: boolean;
  };
  logLevel?: string;
  logFileEnabled?: boolean;
  logMaxFileMB?: number;
  logMaxBackups?: number;
  dnsServer?: DNSServerPatch;
}

export interface SpeedTestRunRequest {
  requestId?: string;
  ruleIds?: string[];
  applyOnSuccess?: boolean;
  source?: string;
}

export interface HostsRestoreRequest {
  fromBackup?: boolean;
  restoreInitial?: boolean;
}

export interface ProbeJobRequest {
  requestId?: string;
  ruleIds?: string[];
  fresh?: boolean;
  withSpeed?: boolean;
  force?: boolean;
  source?: string;
}
