export type NavPage = "home" | "rules" | "proxy" | "activity" | "settings";
export type ThemePreference = "auto" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type AccentPreset = "blue" | "indigo" | "emerald" | "slate";
export type PreferFamily = "dual" | "ipv4" | "ipv6" | "ipv4_only" | "ipv6_only";
export type ProxySniMode =
  | "auto"
  | "random"
  | "empty"
  | "real"
  | "fragment"
  | "passthrough"
  | "ech";
export type RuleModeOverride = "hosts_optimize" | "sni_guard" | "combined" | "";
export type RulePreferFamily = "auto" | PreferFamily | "";
export type BuiltinCdnProviderId =
  | "cloudflare"
  | "fastly"
  | "cloudfront"
  | "akamai"
  | "gcore"
  | "bunny"
  | "google-gfe"
  | "azure-frontdoor";
export type CdnProviderId = BuiltinCdnProviderId | "" | (string & {});
export type DesktopLogLevel = "error" | "warn" | "info" | "debug" | "trace";
export type AlertProvider = "webhook" | "telegram" | "gotify" | "bark";
export type AlertEventName =
  | "health_fail"
  | "ip_update_fail"
  | "subscription_fail"
  | "ca_expiring";
export type ResolverType = "doh" | "dot" | "udp" | "system";

export interface ResolverConfig {
  type: ResolverType | string;
  address: string;
  name?: string;
  serverName?: string;
  enabled?: boolean;
}

export interface ProbeConfig {
  timeoutMs: number;
  concurrency: number;
  samples: number;
  rounds: number;
  resolveConcurrency?: number;
  resolveTimeoutMs?: number;
  resolveEarlyExitMs?: number;
  icmp: boolean;
  icmpTimeoutMs?: number;
  tlsCheck: boolean;
  maxCandidatesPerRule?: number;
  maxTlsProbes?: number;
  sniRescue?: boolean;
  maxRescueTlsProbes?: number;
  preferFamily: PreferFamily;
  reuseWithinMinutes?: number;
  cloudflareOptimize?: boolean;
  cloudflareSource?: string;
  cloudflareCustomIPs?: string[];
  cdnCustomIPs?: Record<string, string[]>;
  cdnSources?: Record<string, string>;
  cloudflareCacheDays?: number;
}

export interface ProbePatch {
  timeoutMs?: number;
  concurrency?: number;
  samples?: number;
  rounds?: number;
  resolveConcurrency?: number;
  resolveTimeoutMs?: number;
  resolveEarlyExitMs?: number;
  icmp?: boolean;
  icmpTimeoutMs?: number;
  tlsCheck?: boolean;
  maxCandidatesPerRule?: number;
  maxTlsProbes?: number;
  sniRescue?: boolean;
  maxRescueTlsProbes?: number;
  preferFamily?: PreferFamily;
  reuseWithinMinutes?: number;
  cloudflareOptimize?: boolean;
  cloudflareSource?: string;
  cloudflareCacheDays?: number;
}

export interface SpeedConfig {
  enabled: boolean;
  seconds: number;
  maxBytes: number;
  probeUrl: string;
}

export interface SpeedPatch {
  enabled?: boolean;
  seconds?: number;
  maxBytes?: number;
  probeUrl?: string;
}

export interface ScoreConfig {
  latencyWeight: number;
  speedWeight: number;
}

export interface ScorePatch {
  latencyWeight?: number;
  speedWeight?: number;
}

export interface HostsConfig {
  mode: "ip" | "loopback";
  loopbackIP: string;
  dualStackLoopback?: boolean;
  tag: string;
  flushDns: boolean;
  flushTimes: number;
  backup: boolean;
}

export interface HostsPatch {
  loopbackIP?: string;
  dualStackLoopback?: boolean;
  tag?: string;
  flushDns?: boolean;
  flushTimes?: number;
  backup?: boolean;
}

export interface ProxyConfig {
  enabled: boolean;
  listen: string;
  httpListen: string;
  forwardListen?: string;
  extraPorts?: number[];
  blockQuic?: boolean;
  caDir?: string;
  nssUser?: string;
  nssDataHome?: string;
  insecureUpstream?: boolean;
  sniMode: ProxySniMode;
  allowedDomains?: string[];
  allowAll: boolean;
  idleTimeoutSec: number;
  maxConnections: number;
  responseHeaderTimeoutSec: number;
}

export interface AlertsConfig {
  enabled: boolean;
  provider?: AlertProvider | string;
  url?: string;
  tokenConfigured?: boolean;
  chatId?: string;
  events?: string[];
  cooldownSec?: number;
}

export interface AlertsPatch {
  enabled?: boolean;
  provider?: AlertProvider | string;
  url?: string;
  token?: string;
  chatId?: string;
  events?: string[];
  cooldownSec?: number;
}

export interface AlertsStatus {
  enabled: boolean;
  provider?: string;
  urlConfigured: boolean;
  tokenConfigured: boolean;
  sentCount: number;
  failedCount: number;
  lastSentAt?: string;
  lastError?: string;
}

export interface AlertTestResponse {
  sent: boolean;
  provider?: string;
  statusCode?: number;
  error?: string;
}

// Core returns control endpoint metadata only. It is not part of a portable backup.
export interface ControlConfig {
  listen: string;
  ipcPath?: string;
  secretConfigured?: boolean;
  allowExternal?: boolean;
  allowedOrigins?: string[];
}

export interface Config {
  control?: ControlConfig;
  schemaVersion?: number;
  language?: string;
  outboundInterface?: string;
  modes?: { hostsOptimize: boolean; sniGuard: boolean };
  logging?: { level: string; fileEnabled: boolean; maxFileMB: number; maxBackups: number };
  probe?: Partial<ProbeConfig>;
  speed?: Partial<SpeedConfig>;
  score?: Partial<ScoreConfig>;
  hosts?: Partial<HostsConfig>;
  proxy?: Partial<ProxyConfig>;
  dnsServer?: Partial<DNSServerConfig>;
  alerts?: AlertsConfig;
  scheduler?: {
    refreshIntervalSec: number;
    healthCheckSec: number;
    refreshOnStartup: boolean;
    autoStart: boolean;
  };
  ipAutoUpdate?: Record<string, unknown>;
  speedTestSchedule?: Record<string, unknown>;
  resolvers?: ResolverConfig[];
  fallbackToSystem?: boolean;
  [key: string]: unknown;
}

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

export interface RulePatch {
  expectedVersion?: number;
  clearTlsCheck?: boolean;
  name?: string;
  group?: string;
  enabled?: boolean;
  domains?: string[];
  resolveDomains?: string[];
  staticIPs?: string[];
  port?: number;
  probeUrl?: string;
  forceCloudflare?: boolean;
  sniMode?: Rule["sniMode"];
  mode?: Rule["mode"];
  preferFamily?: Rule["preferFamily"];
  tlsCheck?: boolean | null;
  cdnProvider?: Rule["cdnProvider"];
  customSni?: string;
  excludeDomains?: string[];
  note?: string;
}

export interface RuleSelectionRequest {
  expectedVersion: number;
  enabledRuleIds: string[];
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

export interface RuleRestoreRequest {
  expectedVersion: number;
  rules: Rule[];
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
  dynamicEntryCount?: number;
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
  forwardListen?: string;
  forwardListenError?: string;
  forwardConns: number;
  extraPorts?: number[];
  blockQuic?: boolean;
  quicBlockedCount?: number;
  sniMode: string;
  allowAll: boolean;
  allowedCount: number;
  restartRequired: boolean;
  startedAt?: string;
  activeConns: number;
  httpsRequests: number;
  httpRequests: number;
  tunneledConns: number;
  bytesIn?: number;
  bytesOut?: number;
  certCacheSize: number;
  lastUpstreamIp?: string;
  lastError?: string;
}

export interface DomainTrafficStat {
  host: string;
  requests: number;
  successes: number;
  errors: number;
  caTrustErrors: number;
  bytesIn: number;
  bytesOut: number;
  avgLatencyMs: number;
  lastLatencyMs: number;
  lastSniMode?: string;
  lastUpstreamIp?: string;
  lastStatus?: number;
  lastError?: string;
  lastSeenAt?: string;
}

export interface ProxyDomainStatsResponse {
  items: DomainTrafficStat[];
  totalBytesIn: number;
  totalBytesOut: number;
  sniHits: Record<string, number>;
}

export interface FirefoxPolicyResponse {
  policyJson: string;
  paths: Record<string, string>;
  certPath: string;
}

export interface FirefoxPolicyApplyResponse {
  applied: boolean;
  removed: boolean;
  installed: boolean;
  path?: string;
  certPath?: string;
  message?: string;
  restartRequired: boolean;
}

export interface GitCATrustStatus {
  gitAvailable: boolean;
  gitVersion?: string;
  configured: boolean;
  mode?: "schannel" | "bundle" | string;
  sslBackend?: string;
  sslCAInfo?: string;
  bundlePath?: string;
  managedByNetworkHelper: boolean;
  message?: string;
}

export type DevToolCAId = "node" | "python" | "cargo";

export interface DevToolCAItem {
  tool: DevToolCAId | string;
  envVars: string[];
  configured: boolean;
  managedByNetworkHelper: boolean;
  currentValue?: string;
  customPreserved: boolean;
}

export interface DevToolsCAStatus {
  bundlePath?: string;
  bundleStatus?: "current" | "missing" | "stale" | "unreadable" | "unknown";
  tools: DevToolCAItem[];
}

export interface NetworkInterfaceInfo {
  name: string;
  index: number;
  ipv4?: string[];
  ipv6?: string[];
  up: boolean;
  virtual: boolean;
}

export interface NetworkInterfacesResponse {
  interfaces: NetworkInterfaceInfo[];
  configured?: string;
}

export interface ProbeHistoryPoint {
  timestamp: string;
  kind: "probe" | "apply" | "speedtest" | "health" | string;
  totalRules: number;
  okRules: number;
  noCandidate: number;
  avgLatencyMs: number;
  avgSpeedKBps?: number;
  entryCount?: number;
}

export interface DiagnosticsHistoryResponse {
  points: ProbeHistoryPoint[];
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
  autoConfigureSystemDns: boolean;
  allowPrivateForward: boolean;
  privateDomains?: string[];
}

export interface DNSServerPatch {
  enabled?: boolean;
  listen?: string;
  autoConfigureSystemDns?: boolean;
  allowPrivateForward?: boolean;
  privateDomains?: string[];
}

export interface DNSServerStatus {
  running: boolean;
  enabled: boolean;
  listen: string;
  autoConfigureSystemDns: boolean;
  allowPrivateForward: boolean;
  privateDomains?: string[];
  systemDnsActive: boolean;
  systemDnsInterfaces?: string[];
  systemDnsError?: string;
  queries: number;
  ruleHits: number;
  httpsSuppressed?: number;
  privateForwarded: number;
  lastError?: string;
}

export interface SystemDNSResult {
  applied: boolean;
  restored: boolean;
  active: boolean;
  interfaces?: string[];
  originalServers?: string[];
  backupPath?: string;
  message?: string;
  error?: string;
}

export interface CAStatus {
  caDir: string;
  certPath: string;
  keyPath: string;
  bundlePath?: string;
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
  firefoxPolicyInstalled: boolean;
  firefoxPolicyPath?: string;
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
  tcpSuccesses?: number;
  tcpAttempts?: number;
  packetLoss?: number;
  icmpLatencyMs?: number;
  tlsChecked: boolean;
  tlsValid: boolean;
  tlsLatencyMs?: number;
  tlsErrorKind?: string;
  tlsError?: string;
  httpStatus?: number;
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
  dynamicEntryCount?: number;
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
  appliedIps?: string[];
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
  echSupported?: boolean;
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
    | "use_ech"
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
  cachedCDNCustomIPs?: Record<string, string[]>;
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
  alerts?: AlertsStatus;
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

export interface CustomScenarioPreset {
  id: string;
  name: string;
  groups: string[];
  ruleIds?: string[];
}

export interface DesktopPreferences {
  autostart: boolean;
  startMinimized: boolean;
  closeToTray: boolean;
  autoCheckUpdates: boolean;
  persistCore: boolean;
  logLevel: DesktopLogLevel | string;
  onboardingCompleted: boolean;
  desktopNotifications: boolean;
  customPresets?: CustomScenarioPreset[];
}

export const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  autostart: false,
  startMinimized: false,
  closeToTray: true,
  autoCheckUpdates: true,
  persistCore: false,
  logLevel: "info",
  onboardingCompleted: true,
  desktopNotifications: true,
  customPresets: [],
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

export interface CoreUpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
  canHotUpdate?: boolean;
  releaseName?: string;
  publishedAt?: string;
  releaseUrl?: string;
  checkedAt: string;
  noReleaseYet: boolean;
}

export interface CoreUpgradeResult {
  upgraded: boolean;
  previousVersion?: string;
  installedVersion: string;
  coreSha256: string;
  checksumVerified: boolean;
  signatureVerified: boolean;
  rolledBack: boolean;
  message: string;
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
  guidance?: string;
}

export interface ConfigPatchRequest {
  expectedVersion?: number;
  language?: string;
  outboundInterface?: string;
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
  proxyForwardListen?: string;
  proxyExtraPorts?: number[];
  proxyBlockQuic?: boolean;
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
  resolvers?: ResolverConfig[];
  fallbackToSystem?: boolean;
  probe?: ProbePatch;
  speed?: SpeedPatch;
  score?: ScorePatch;
  hosts?: HostsPatch;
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
  alerts?: AlertsPatch;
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
