import type {
  CdnProviderId,
  CoreSnapshot,
  DesktopPreferences,
  PreferFamily,
  ProxySniMode,
  Rule,
  RuleModeOverride,
  RulePreferFamily,
  Subscription,
} from "../types/api";
import { normalizeDesktopPreferences } from "../services/client";
import {
  DNS_MAX_PRIVATE_DOMAINS,
  doLoopbackListenAddrsCollide,
  IP_UPDATE_MAX_ATTEMPTS,
  IP_UPDATE_MAX_BACKOFF_SEC,
  IP_UPDATE_MAX_INTERVAL_SEC,
  IP_UPDATE_MIN_ATTEMPTS,
  IP_UPDATE_MIN_BACKOFF_SEC,
  IP_UPDATE_MIN_INTERVAL_SEC,
  isRoutablePublicIP,
  isRoutablePublicIPOrCIDR,
  isValidCustomCdnProviderId,
  isValidExactRuleDomain,
  isValidLoopbackIP,
  isValidLoopbackListen,
  isValidLoopbackListenOrOff,
  isValidOutboundInterface,
  isValidPrivateDomainSuffix,
  isValidRuleDomain,
  isValidSchedulerInterval,
  isValidSubscriptionInterval,
  isValidSystemDnsListen,
  LOG_MAX_BACKUPS,
  LOG_MAX_FILE_MB,
  LOG_MIN_BACKUPS,
  LOG_MIN_FILE_MB,
  PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC,
  PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC,
  SPEED_TEST_MAX_INTERVAL_SEC,
  SPEED_TEST_MIN_INTERVAL_SEC,
} from "./validation";

export const CONFIG_BACKUP_FORMAT_VERSION = 1;
const MAX_BACKUP_JSON_BYTES = 5 * 1024 * 1024;

export interface ConfigBackupBundle {
  formatVersion: 1;
  exportedAt: string;
  appVersion?: string;
  desktopPrefs: DesktopPreferences;
  coreConfig: Record<string, unknown>;
  customRules: Rule[];
  subscriptions: Subscription[];
}

export interface ParsedConfigBackup {
  desktopPrefs: DesktopPreferences | null;
  coreConfigPatch: Record<string, unknown>;
  customRules: Rule[];
  subscriptions: Subscription[];
}

const VALID_SNI_MODES = new Set<string>([
  "auto",
  "real",
  "random",
  "empty",
  "fragment",
  "passthrough",
  "ech",
]);
const VALID_RULE_MODES = new Set<string>(["hosts_optimize", "sni_guard", "combined"]);
const VALID_PREFER_FAMILIES = new Set<string>([
  "dual",
  "ipv4",
  "ipv6",
  "ipv4_only",
  "ipv6_only",
]);
const VALID_RULE_PREFER_FAMILIES = new Set<string>(["auto", ...VALID_PREFER_FAMILIES]);
const VALID_CDN_PROVIDERS = new Set<string>([
  "cloudflare",
  "fastly",
  "cloudfront",
  "akamai",
  "gcore",
  "bunny",
  "google-gfe",
  "azure-frontdoor",
]);
const VALID_LOG_LEVELS = new Set<string>(["debug", "info", "warn", "error"]);
const SAFE_CORE_CONFIG_SECTIONS = [
  "language",
  "outboundInterface",
  "modes",
  "logging",
  "probe",
  "speed",
  "score",
  "hosts",
  "proxy",
  "dnsServer",
  "scheduler",
  "ipAutoUpdate",
  "speedTestSchedule",
  "resolvers",
  "fallbackToSystem",
] as const;

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asIntInRange(val: unknown, min: number, max: number): number | undefined {
  return typeof val === "number" && Number.isInteger(val) && val >= min && val <= max
    ? val
    : undefined;
}

function sanitizeStringArray(val: unknown, pred: (s: string) => boolean): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const out: string[] = [];
  for (const item of val) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed && pred(trimmed) && !out.includes(trimmed)) {
      out.push(trimmed);
    }
  }
  return out;
}

/**
 * Creates a sanitized full configuration backup bundle excluding sensitive bearer secrets
 * and built-in/subscription-owned rules.
 */
export function buildConfigBackupBundle(opts: {
  snapshot: CoreSnapshot;
  desktopPrefs: DesktopPreferences;
  appVersion?: string;
}): ConfigBackupBundle {
  const { snapshot, desktopPrefs, appVersion } = opts;
  const rawCfg = asRecord(snapshot.config) ?? {};
  const coreConfig: Record<string, unknown> = {};
  for (const key of SAFE_CORE_CONFIG_SECTIONS) {
    if (rawCfg[key] !== undefined) {
      coreConfig[key] = structuredClone(rawCfg[key]);
    }
  }
  // Ensure modes are always captured even if snapshot.config omitted them.
  if (!coreConfig.modes) {
    coreConfig.modes = {
      hostsOptimize: Boolean(snapshot.modes.hostsOptimize),
      sniGuard: Boolean(snapshot.modes.sniGuard),
    };
  }
  // Strip any sensitive or security-weakening fields from proxy section if present.
  const proxyCfg = asRecord(coreConfig.proxy);
  if (proxyCfg) {
    delete proxyCfg.insecureUpstream;
    delete proxyCfg.allowAll;
  }

  const customRules: Rule[] = (snapshot.rules ?? [])
    .filter((r) => !r.builtin && !r.subscriptionId)
    .map((r) => {
      const cleaned: Rule = {
        id: r.id,
        name: r.name,
        group: r.group || "Custom",
        enabled: Boolean(r.enabled),
        domains: [...(r.domains ?? [])],
      };
      if (r.resolveDomains?.length) cleaned.resolveDomains = [...r.resolveDomains];
      if (r.staticIPs?.length) cleaned.staticIPs = [...r.staticIPs];
      if (typeof r.port === "number" && r.port > 0) cleaned.port = r.port;
      if (r.probeUrl) cleaned.probeUrl = r.probeUrl;
      if (r.forceCloudflare) cleaned.forceCloudflare = true;
      if (r.sniMode) cleaned.sniMode = r.sniMode;
      if (r.mode) cleaned.mode = r.mode;
      if (r.preferFamily) cleaned.preferFamily = r.preferFamily;
      if (typeof r.tlsCheck === "boolean") cleaned.tlsCheck = r.tlsCheck;
      if (r.cdnProvider) cleaned.cdnProvider = r.cdnProvider;
      if (r.customSni) cleaned.customSni = r.customSni;
      if (r.excludeDomains?.length) cleaned.excludeDomains = [...r.excludeDomains];
      if (r.note) cleaned.note = r.note;
      return cleaned;
    });

  const subscriptions: Subscription[] = (snapshot.subscriptions ?? []).map((s) => ({
    id: s.id,
    name: s.name,
    url: s.url,
    enabled: Boolean(s.enabled),
    updateIntervalSec: s.updateIntervalSec,
    autoApply: Boolean(s.autoApply),
    ...(s.groupPrefix ? { groupPrefix: s.groupPrefix } : {}),
    ...(s.expectedSha256 ? { expectedSha256: s.expectedSha256 } : {}),
    ...(s.ed25519PublicKey ? { ed25519PublicKey: s.ed25519PublicKey } : {}),
    ...(s.signature ? { signature: s.signature } : {}),
  }));

  return {
    formatVersion: CONFIG_BACKUP_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    ...(appVersion ? { appVersion } : {}),
    desktopPrefs: normalizeDesktopPreferences(desktopPrefs),
    coreConfig,
    customRules,
    subscriptions,
  };
}

/**
 * Extracts only allowlisted, validated Core `PATCH /api/v1/config` fields from an untrusted
 * backup `coreConfig` object (never restores control secrets, external bind, or insecure flags).
 */
export function extractSafeCoreConfigPatch(
  rawCoreConfig: Record<string, unknown>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};

  if (typeof rawCoreConfig.language === "string") {
    const lang = rawCoreConfig.language.trim();
    if (["auto", "en-US", "zh-CN", "zh-TW", "ja-JP"].includes(lang)) {
      patch.language = lang;
    }
  }

  if (
    typeof rawCoreConfig.outboundInterface === "string" &&
    isValidOutboundInterface(rawCoreConfig.outboundInterface)
  ) {
    patch.outboundInterface = rawCoreConfig.outboundInterface.trim();
  }

  const modes = asRecord(rawCoreConfig.modes);
  if (modes) {
    if (typeof modes.hostsOptimize === "boolean") patch.hostsOptimize = modes.hostsOptimize;
    if (typeof modes.sniGuard === "boolean") patch.sniGuard = modes.sniGuard;
  }

  const hosts = asRecord(rawCoreConfig.hosts);
  if (hosts) {
    if (hosts.mode === "ip" || hosts.mode === "loopback") {
      patch.hostsMode = hosts.mode;
    }
    if (typeof hosts.loopbackIP === "string" && isValidLoopbackIP(hosts.loopbackIP)) {
      patch.loopbackIP = hosts.loopbackIP.trim();
    }
  }

  const scheduler = asRecord(rawCoreConfig.scheduler);
  if (scheduler) {
    if (
      typeof scheduler.refreshIntervalSec === "number" &&
      isValidSchedulerInterval(scheduler.refreshIntervalSec)
    ) {
      patch.refreshIntervalSec = scheduler.refreshIntervalSec;
    }
    if (
      typeof scheduler.healthCheckSec === "number" &&
      isValidSchedulerInterval(scheduler.healthCheckSec)
    ) {
      patch.healthCheckSec = scheduler.healthCheckSec;
    }
    if (typeof scheduler.refreshOnStartup === "boolean") {
      patch.refreshOnStartup = scheduler.refreshOnStartup;
    }
    if (typeof scheduler.autoStart === "boolean") {
      patch.autoStart = scheduler.autoStart;
    }
  }

  const proxy = asRecord(rawCoreConfig.proxy);
  if (proxy) {
    if (typeof proxy.sniMode === "string") {
      const m = proxy.sniMode.trim().toLowerCase();
      if (VALID_SNI_MODES.has(m)) patch.proxySniMode = m as ProxySniMode;
    }
    const listen =
      typeof proxy.listen === "string" && isValidLoopbackListen(proxy.listen)
        ? proxy.listen.trim()
        : undefined;
    const rawHttp =
      typeof proxy.httpListen === "string" && isValidLoopbackListenOrOff(proxy.httpListen)
        ? proxy.httpListen.trim().toLowerCase() === "off"
          ? "off"
          : proxy.httpListen.trim()
        : undefined;
    if (listen && rawHttp && !doLoopbackListenAddrsCollide(listen, rawHttp)) {
      patch.proxyListen = listen;
      patch.proxyHttpListen = rawHttp;
    } else if (listen) {
      patch.proxyListen = listen;
    } else if (rawHttp) {
      patch.proxyHttpListen = rawHttp;
    }
    const hdrTimeout = asIntInRange(
      proxy.responseHeaderTimeoutSec,
      PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC,
      PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC,
    );
    if (hdrTimeout !== undefined) {
      patch.proxyResponseHeaderTimeoutSec = hdrTimeout;
    }
  }

  const probe = asRecord(rawCoreConfig.probe);
  if (probe) {
    if (typeof probe.cloudflareOptimize === "boolean") {
      patch.cloudflareOptimize = probe.cloudflareOptimize;
    }
    const cfIps = sanitizeStringArray(probe.cloudflareCustomIPs, isRoutablePublicIP);
    if (cfIps) {
      patch.cloudflareCustomIPs = cfIps;
    }
    const cdnCustom = asRecord(probe.cdnCustomIPs);
    if (cdnCustom) {
      const safeMap: Record<string, string[]> = {};
      for (const [provider, rawIps] of Object.entries(cdnCustom)) {
        const pid = provider.trim().toLowerCase();
        const isBuiltin = VALID_CDN_PROVIDERS.has(pid);
        if (!isBuiltin && !isValidCustomCdnProviderId(pid)) continue;
        const ips = sanitizeStringArray(
          rawIps,
          isBuiltin ? isRoutablePublicIP : isRoutablePublicIPOrCIDR,
        );
        if (ips && ips.length > 0) safeMap[pid] = ips;
      }
      if (Object.keys(safeMap).length > 0) {
        patch.cdnCustomIPs = safeMap;
      }
    }
    const cdnSources = asRecord(probe.cdnSources);
    if (cdnSources) {
      const safeSources: Record<string, string> = {};
      for (const [provider, rawUrl] of Object.entries(cdnSources)) {
        const pid = provider.trim().toLowerCase();
        if (!VALID_CDN_PROVIDERS.has(pid) && !isValidCustomCdnProviderId(pid)) continue;
        if (typeof rawUrl === "string" && /^https:\/\/\S+$/i.test(rawUrl.trim())) {
          safeSources[pid] = rawUrl.trim();
        }
      }
      if (Object.keys(safeSources).length > 0) {
        patch.cdnSources = safeSources;
      }
    }
    if (typeof probe.preferFamily === "string") {
      const fam = probe.preferFamily.trim().toLowerCase();
      if (VALID_PREFER_FAMILIES.has(fam)) {
        patch.preferFamily = fam as PreferFamily;
      }
    }
  }

  const ipAuto = asRecord(rawCoreConfig.ipAutoUpdate);
  if (ipAuto) {
    const inner: Record<string, unknown> = {};
    if (typeof ipAuto.enabled === "boolean") inner.enabled = ipAuto.enabled;
    const iv = asIntInRange(
      ipAuto.intervalSec,
      IP_UPDATE_MIN_INTERVAL_SEC,
      IP_UPDATE_MAX_INTERVAL_SEC,
    );
    if (iv !== undefined) inner.intervalSec = iv;
    const att = asIntInRange(
      ipAuto.attemptsPerInterval,
      IP_UPDATE_MIN_ATTEMPTS,
      IP_UPDATE_MAX_ATTEMPTS,
    );
    if (att !== undefined) inner.attemptsPerInterval = att;
    const backoff = asIntInRange(
      ipAuto.retryBackoffSec,
      IP_UPDATE_MIN_BACKOFF_SEC,
      IP_UPDATE_MAX_BACKOFF_SEC,
    );
    if (backoff !== undefined) inner.retryBackoffSec = backoff;
    if (typeof ipAuto.refreshCloudflarePool === "boolean") {
      inner.refreshCloudflarePool = ipAuto.refreshCloudflarePool;
    }
    if (typeof ipAuto.probeOnUpdate === "boolean") inner.probeOnUpdate = ipAuto.probeOnUpdate;
    if (typeof ipAuto.applyOnUpdate === "boolean") inner.applyOnUpdate = ipAuto.applyOnUpdate;
    const feeds = sanitizeStringArray(ipAuto.customFeedUrls, (u) => /^https:\/\/\S+$/i.test(u));
    if (feeds) inner.customFeedUrls = feeds;
    if (Object.keys(inner).length > 0) patch.ipAutoUpdate = inner;
  }

  const speedSched = asRecord(rawCoreConfig.speedTestSchedule);
  if (speedSched) {
    const inner: Record<string, unknown> = {};
    if (typeof speedSched.enabled === "boolean") inner.enabled = speedSched.enabled;
    const iv = asIntInRange(
      speedSched.intervalSec,
      SPEED_TEST_MIN_INTERVAL_SEC,
      SPEED_TEST_MAX_INTERVAL_SEC,
    );
    if (iv !== undefined) inner.intervalSec = iv;
    if (typeof speedSched.applyOnSuccess === "boolean") {
      inner.applyOnSuccess = speedSched.applyOnSuccess;
    }
    if (Object.keys(inner).length > 0) patch.speedTestSchedule = inner;
  }

  const logging = asRecord(rawCoreConfig.logging);
  if (logging) {
    if (typeof logging.level === "string") {
      const lv = logging.level.trim().toLowerCase();
      if (VALID_LOG_LEVELS.has(lv)) patch.logLevel = lv;
    }
    if (typeof logging.fileEnabled === "boolean") patch.logFileEnabled = logging.fileEnabled;
    const mb = asIntInRange(logging.maxFileMB, LOG_MIN_FILE_MB, LOG_MAX_FILE_MB);
    if (mb !== undefined) patch.logMaxFileMB = mb;
    const bk = asIntInRange(logging.maxBackups, LOG_MIN_BACKUPS, LOG_MAX_BACKUPS);
    if (bk !== undefined) patch.logMaxBackups = bk;
  }

  const dnsServer = asRecord(rawCoreConfig.dnsServer);
  if (dnsServer) {
    const inner: Record<string, unknown> = {};
    if (typeof dnsServer.enabled === "boolean") inner.enabled = dnsServer.enabled;
    const dnsListen =
      typeof dnsServer.listen === "string" && isValidLoopbackListen(dnsServer.listen)
        ? dnsServer.listen.trim()
        : undefined;
    if (dnsListen) {
      inner.listen = dnsListen;
    }
    if (typeof dnsServer.autoConfigureSystemDns === "boolean") {
      if (
        !dnsServer.autoConfigureSystemDns ||
        isValidSystemDnsListen(dnsListen ?? "127.0.0.1:53")
      ) {
        inner.autoConfigureSystemDns = dnsServer.autoConfigureSystemDns;
      }
    }
    if (typeof dnsServer.allowPrivateForward === "boolean") {
      inner.allowPrivateForward = dnsServer.allowPrivateForward;
    }
    const privDomains = sanitizeStringArray(
      dnsServer.privateDomains,
      isValidPrivateDomainSuffix,
    );
    if (privDomains && privDomains.length <= DNS_MAX_PRIVATE_DOMAINS) {
      inner.privateDomains = privDomains.map((d) => d.toLowerCase().replace(/\.$/, ""));
    }
    if (Object.keys(inner).length > 0) patch.dnsServer = inner;
  }

  return patch;
}

function validateBackupRule(raw: unknown): Rule | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!id || id.length > 64 || !/^[A-Za-z0-9._-]+$/.test(id) || !name) return null;
  const domains = sanitizeStringArray(obj.domains, isValidRuleDomain);
  if (!domains || domains.length === 0) return null;

  const rule: Rule = {
    id,
    name,
    group: typeof obj.group === "string" && obj.group.trim() ? obj.group.trim() : "Custom",
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    domains,
  };
  const resolveDomains = sanitizeStringArray(obj.resolveDomains, isValidExactRuleDomain);
  if (resolveDomains?.length) rule.resolveDomains = resolveDomains;
  const staticIPs = sanitizeStringArray(obj.staticIPs, isRoutablePublicIP);
  if (staticIPs?.length) rule.staticIPs = staticIPs;
  const port = asIntInRange(obj.port, 1, 65535);
  if (port !== undefined) rule.port = port;
  if (typeof obj.probeUrl === "string" && obj.probeUrl.trim()) {
    rule.probeUrl = obj.probeUrl.trim();
  }
  if (typeof obj.forceCloudflare === "boolean") {
    rule.forceCloudflare = obj.forceCloudflare;
  }
  if (typeof obj.sniMode === "string") {
    const m = obj.sniMode.trim().toLowerCase();
    if (VALID_SNI_MODES.has(m)) rule.sniMode = m as ProxySniMode;
  }
  if (typeof obj.mode === "string") {
    const m = obj.mode.trim().toLowerCase();
    if (VALID_RULE_MODES.has(m)) rule.mode = m as RuleModeOverride;
  }
  if (typeof obj.preferFamily === "string") {
    const fam = obj.preferFamily.trim().toLowerCase();
    if (VALID_RULE_PREFER_FAMILIES.has(fam)) rule.preferFamily = fam as RulePreferFamily;
  }
  if (typeof obj.tlsCheck === "boolean") {
    rule.tlsCheck = obj.tlsCheck;
  }
  if (typeof obj.cdnProvider === "string") {
    const prov = obj.cdnProvider.trim().toLowerCase();
    if (VALID_CDN_PROVIDERS.has(prov) || isValidCustomCdnProviderId(prov)) {
      rule.cdnProvider = prov as CdnProviderId;
    }
  }
  if (typeof obj.customSni === "string" && isValidExactRuleDomain(obj.customSni)) {
    rule.customSni = obj.customSni.trim().toLowerCase();
  }
  const excludeDomains = sanitizeStringArray(obj.excludeDomains, isValidRuleDomain);
  if (excludeDomains?.length) rule.excludeDomains = excludeDomains;
  if (typeof obj.note === "string" && obj.note.trim()) {
    rule.note = obj.note.trim();
  }
  return rule;
}

function validateBackupSubscription(raw: unknown): Subscription | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  if (!id || id.length > 64 || !/^[A-Za-z0-9._-]+$/.test(id) || !name) return null;
  if (!/^https:\/\/\S+$/i.test(url)) return null;
  const rawInterval = typeof obj.updateIntervalSec === "number" ? obj.updateIntervalSec : 3600;
  const updateIntervalSec = isValidSubscriptionInterval(rawInterval) ? rawInterval : 3600;

  return {
    id,
    name,
    url,
    enabled: typeof obj.enabled === "boolean" ? obj.enabled : true,
    updateIntervalSec,
    autoApply: typeof obj.autoApply === "boolean" ? obj.autoApply : false,
    ...(typeof obj.groupPrefix === "string" && obj.groupPrefix.trim()
      ? { groupPrefix: obj.groupPrefix.trim() }
      : {}),
    ...(typeof obj.expectedSha256 === "string" && obj.expectedSha256.trim()
      ? { expectedSha256: obj.expectedSha256.trim() }
      : {}),
    ...(typeof obj.ed25519PublicKey === "string" && obj.ed25519PublicKey.trim()
      ? { ed25519PublicKey: obj.ed25519PublicKey.trim() }
      : {}),
    ...(typeof obj.signature === "string" && obj.signature.trim()
      ? { signature: obj.signature.trim() }
      : {}),
  };
}

export function parseAndValidateConfigBackup(
  rawJson: string,
): { ok: true; data: ParsedConfigBackup } | { ok: false; error: string } {
  if (!rawJson || rawJson.length > MAX_BACKUP_JSON_BYTES) {
    return { ok: false, error: "Backup file is empty or exceeds 5 MB limit." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "File is not valid JSON." };
  }
  const root = asRecord(parsed);
  if (!root) {
    return { ok: false, error: "Backup root must be a JSON object." };
  }
  if (root.formatVersion !== CONFIG_BACKUP_FORMAT_VERSION) {
    return {
      ok: false,
      error: `Unsupported formatVersion (${String(root.formatVersion ?? "missing")}); expected ${CONFIG_BACKUP_FORMAT_VERSION}.`,
    };
  }
  if (root.coreConfig !== undefined && !asRecord(root.coreConfig)) {
    return { ok: false, error: "coreConfig must be a JSON object." };
  }
  if (root.customRules !== undefined && !Array.isArray(root.customRules)) {
    return { ok: false, error: "customRules must be an array." };
  }
  if (root.subscriptions !== undefined && !Array.isArray(root.subscriptions)) {
    return { ok: false, error: "subscriptions must be an array." };
  }
  if (root.desktopPrefs !== undefined && !asRecord(root.desktopPrefs)) {
    return { ok: false, error: "desktopPrefs must be a JSON object." };
  }

  const coreConfigObj = asRecord(root.coreConfig);
  const coreConfigPatch = coreConfigObj ? extractSafeCoreConfigPatch(coreConfigObj) : {};

  const customRules: Rule[] = [];
  if (Array.isArray(root.customRules)) {
    for (const item of root.customRules) {
      const valid = validateBackupRule(item);
      if (!valid) {
        return { ok: false, error: "One or more entries in customRules are invalid." };
      }
      customRules.push(valid);
    }
  }

  const subscriptions: Subscription[] = [];
  if (Array.isArray(root.subscriptions)) {
    for (const item of root.subscriptions) {
      const valid = validateBackupSubscription(item);
      if (!valid) {
        return { ok: false, error: "One or more entries in subscriptions are invalid." };
      }
      subscriptions.push(valid);
    }
  }

  const desktopPrefsObj = asRecord(root.desktopPrefs);
  const desktopPrefs = desktopPrefsObj
    ? normalizeDesktopPreferences(desktopPrefsObj as Partial<DesktopPreferences>)
    : null;

  return {
    ok: true,
    data: {
      desktopPrefs,
      coreConfigPatch,
      customRules,
      subscriptions,
    },
  };
}
