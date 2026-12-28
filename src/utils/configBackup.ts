import type {
  CdnProviderId,
  CoreSnapshot,
  CustomScenarioPreset,
  DesktopPreferences,
  ProxySniMode,
  Rule,
  RuleModeOverride,
  RulePreferFamily,
  Subscription,
} from "../types/api";
import { normalizeDesktopPreferences, sanitizeCustomPresets } from "../services/client";
import {
  DNS_MAX_PRIVATE_DOMAINS,
  doLoopbackListenAddrsCollide,
  extractListenPort,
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
  parseProxyExtraPorts,
  PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC,
  PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC,
  SPEED_TEST_MAX_INTERVAL_SEC,
  SPEED_TEST_MIN_INTERVAL_SEC,
} from "./validation";

export const CONFIG_BACKUP_FORMAT_VERSION = 1;
export const MAX_BACKUP_JSON_BYTES = 5 * 1024 * 1024;
const encoder = new TextEncoder();

export interface ConfigBackupBundle {
  formatVersion: 1;
  source: "desktop";
  customPresets: CustomScenarioPreset[];
  exportedAt: string;
  appVersion?: string;
  desktopPrefs: Omit<DesktopPreferences, "customPresets">;
  coreConfig: Record<string, unknown>;
  customRules: Rule[];
  subscriptions: Subscription[];
}

export interface ParsedConfigBackup {
  desktopPrefs: Partial<DesktopPreferences> | null;
  customPresets?: CustomScenarioPreset[];
  skipped: number;
  coreConfigPatch: Record<string, unknown>;
  customRules: Rule[];
  subscriptions: Subscription[];
}

/** Never save a file the Desktop and WebUI v1 importers cannot open. */
export function stringifyConfigBackupBundle(bundle: ConfigBackupBundle): string {
  const pretty = JSON.stringify(bundle, null, 2);
  if (encoder.encode(pretty).length <= MAX_BACKUP_JSON_BYTES) return pretty;
  const compact = JSON.stringify(bundle);
  if (encoder.encode(compact).length > MAX_BACKUP_JSON_BYTES) {
    throw new Error("Backup exceeds the 5 MiB import limit.");
  }
  return compact;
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
// One schema handles both directions. Omit an entire invalid field since Core
// replaces lists and maps wholesale. Only explicit [] and {} request a clear.
type Check = (value: unknown) => boolean;
type Fields = Record<string, Check>;
const bool: Check = (v) => typeof v === "boolean";
const intRange = (min = 0, max = Number.MAX_SAFE_INTEGER): Check =>
  (value) => asIntInRange(value, min, max) !== undefined;
const integer = intRange();
const weight: Check = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1000;
const text = (check: (value: string) => boolean): Check =>
  (value) => typeof value === "string" && check(value);
const list = (check: Check, max = Infinity): Check =>
  (value) => Array.isArray(value) && value.length <= max && value.every(check);
const https = text((url) => /^https:\/\/[^\s/]+(?:\/\S*)?$/i.test(url));
const publicIPs = list(text(isRoutablePublicIP), 512);
const publicIPsOrCIDRs = list(text(isRoutablePublicIPOrCIDR), 512);
const scheduleInterval: Check = (v) => typeof v === "number" && isValidSchedulerInterval(v);

function validProviderMap(value: unknown, sources: boolean): boolean {
  const map = asRecord(value);
  return !!map && Object.entries(map).every(([id, item]) => {
    if (id !== id.trim() || !isValidCustomCdnProviderId(id)) return false;
    if (sources) return https(item);
    return VALID_CDN_PROVIDERS.has(id) ? publicIPs(item) : publicIPsOrCIDRs(item);
  });
}

const SCALARS: Fields = {
  language: text((v) => ["auto", "en-US", "zh-CN", "zh-TW", "ja-JP"].includes(v)),
  outboundInterface: text(isValidOutboundInterface),
  fallbackToSystem: bool,
  resolvers: list((v) => {
    const resolver = asRecord(v);
    return !!resolver && typeof resolver.type === "string" &&
      ["system", "udp", "doh", "dot"].includes(resolver.type) &&
      (resolver.type === "system" || typeof resolver.address === "string") &&
      Object.entries(resolver).every(([key, value]) => key === "enabled"
        ? bool(value)
        : ["type", "address", "name", "serverName"].includes(key) && typeof value === "string");
  }),
};

const SECTIONS: Record<string, Fields> = {
  modes: { hostsOptimize: bool, sniGuard: bool },
  scheduler: {
    refreshIntervalSec: scheduleInterval, healthCheckSec: scheduleInterval,
    refreshOnStartup: bool, autoStart: bool,
  },
  hosts: {
    mode: (v) => v === "ip" || v === "loopback",
    loopbackIP: text(isValidLoopbackIP), dualStackLoopback: bool, flushDns: bool,
    flushTimes: integer, backup: bool,
  },
  proxy: {
    enabled: bool, listen: text(isValidLoopbackListen),
    httpListen: text(isValidLoopbackListenOrOff),
    forwardListen: text((v) => v === "" || isValidLoopbackListen(v)),
    extraPorts: (v) => Array.isArray(v) && v.every(Number.isInteger) && parseProxyExtraPorts(v.join(",")).ok,
    blockQuic: bool, sniMode: text((v) => VALID_SNI_MODES.has(v)),
    idleTimeoutSec: integer, maxConnections: integer,
    responseHeaderTimeoutSec: intRange(PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC, PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC),
  },
  logging: {
    level: text((v) => VALID_LOG_LEVELS.has(v)),
    maxFileMB: intRange(LOG_MIN_FILE_MB, LOG_MAX_FILE_MB),
    maxBackups: intRange(LOG_MIN_BACKUPS, LOG_MAX_BACKUPS), fileEnabled: bool,
  },
  probe: {
    timeoutMs: integer, concurrency: integer, samples: integer, rounds: integer,
    resolveConcurrency: integer, resolveTimeoutMs: integer, resolveEarlyExitMs: integer,
    icmp: bool, icmpTimeoutMs: integer, tlsCheck: bool, maxCandidatesPerRule: integer,
    maxTlsProbes: integer, sniRescue: bool, maxRescueTlsProbes: integer,
    preferFamily: text((v) => VALID_PREFER_FAMILIES.has(v)),
    reuseWithinMinutes: integer, cloudflareOptimize: bool,
    cloudflareSource: (v) => v === "builtin" || https(v),
    cloudflareCacheDays: integer, cloudflareCustomIPs: publicIPs,
    cdnCustomIPs: (v) => validProviderMap(v, false),
    cdnSources: (v) => validProviderMap(v, true),
  },
  speed: { enabled: bool, seconds: integer, maxBytes: integer, probeUrl: https },
  score: { latencyWeight: weight, speedWeight: weight },
  dnsServer: {
    enabled: bool, listen: text(isValidLoopbackListen), autoConfigureSystemDns: bool,
    allowPrivateForward: bool, privateDomains: list(text(isValidPrivateDomainSuffix), DNS_MAX_PRIVATE_DOMAINS),
  },
  ipAutoUpdate: {
    enabled: bool, intervalSec: intRange(IP_UPDATE_MIN_INTERVAL_SEC, IP_UPDATE_MAX_INTERVAL_SEC),
    attemptsPerInterval: intRange(IP_UPDATE_MIN_ATTEMPTS, IP_UPDATE_MAX_ATTEMPTS),
    retryBackoffSec: intRange(IP_UPDATE_MIN_BACKOFF_SEC, IP_UPDATE_MAX_BACKOFF_SEC),
    refreshCloudflarePool: bool, probeOnUpdate: bool, applyOnUpdate: bool,
    customFeedUrls: list(https, 32),
  },
  speedTestSchedule: {
    enabled: bool, intervalSec: intRange(SPEED_TEST_MIN_INTERVAL_SEC, SPEED_TEST_MAX_INTERVAL_SEC),
    applyOnSuccess: bool,
  },
};

function containsPlaceholder(value: unknown, depth = 0): boolean {
  if (typeof value === "string") {
    return /\[(?:REDACTED(?::max-depth)?|HIDDEN)\]|\*{3,}|[?&]redacted(?:[&#]|$)/i.test(value) ||
      /:\/\/[^/\s]*@|[?&](?:token|key|password|api[_-]?key|auth|access_token|signature)=/i.test(value);
  }
  return !!value && typeof value === "object" &&
    (depth >= 8 || Object.values(value).some((item) => containsPlaceholder(item, depth + 1)));
}

function portableConfig(raw: Record<string, unknown>, stats = { skipped: 0 }) {
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Object.hasOwn(SCALARS, key)) {
      if (SCALARS[key](value) && !containsPlaceholder(value)) safe[key] = value;
      else stats.skipped++;
      continue;
    }
    const section = asRecord(value);
    if (!section || !Object.hasOwn(SECTIONS, key)) {
      stats.skipped++;
      continue;
    }
    const clean: Record<string, unknown> = {};
    const fields = SECTIONS[key];
    for (const [field, item] of Object.entries(section)) {
      if (Object.hasOwn(fields, field) && fields[field](item) && !containsPlaceholder(item)) {
        clean[field] = item;
      } else {
        stats.skipped++;
      }
    }
    // Related values must be applied together or left intact. In particular
    // replacing cdnCustomIPs also updates Core's legacy Cloudflare view.
    const discard = (...names: string[]) => {
      for (const name of names) {
        if (Object.hasOwn(clean, name)) {
          delete clean[name];
          stats.skipped++;
        }
      }
    };
    if (key === "probe" && Object.hasOwn(section, "cloudflareCustomIPs") &&
        Object.hasOwn(section, "cdnCustomIPs")) {
      const legacy = clean.cloudflareCustomIPs;
      const providers = asRecord(clean.cdnCustomIPs);
      if (!Array.isArray(legacy) || !providers || (providers.cloudflare !== undefined &&
          JSON.stringify(legacy) !== JSON.stringify(providers.cloudflare))) {
        discard("cloudflareCustomIPs", "cdnCustomIPs");
      } else if (legacy.length && providers.cloudflare === undefined) {
        // The diff can elide an unchanged legacy list. Without this entry,
        // replacing the map would then silently clear that same list in Core.
        clean.cdnCustomIPs = { ...providers, cloudflare: legacy };
      }
    }
    if (key === "proxy") {
      const listeners = [clean.listen, clean.httpListen]
        .filter((v): v is string => typeof v === "string");
      if (typeof clean.listen === "string" && typeof clean.httpListen === "string" &&
          doLoopbackListenAddrsCollide(clean.listen, clean.httpListen)) {
        discard("listen", "httpListen");
      }
      const forward = clean.forwardListen;
      if (typeof forward === "string") {
        if (listeners.some((addr) => doLoopbackListenAddrsCollide(forward, addr))) {
          discard("forwardListen");
        }
        listeners.push(forward);
      }
      const extraPorts = clean.extraPorts;
      if (Array.isArray(extraPorts) && listeners.some((addr) => extraPorts.includes(extractListenPort(addr)))) {
        discard("extraPorts");
      }
    }
    if (key === "dnsServer" && clean.autoConfigureSystemDns === true &&
        Object.hasOwn(section, "listen") &&
        (typeof clean.listen !== "string" || !isValidSystemDnsListen(clean.listen))) {
      discard("autoConfigureSystemDns");
    }
    if (Object.keys(clean).length) safe[key] = clean;
  }
  return safe;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function asIntInRange(val: unknown, min: number, max: number): number | undefined {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= min && val <= max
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
  const { customPresets = [], ...prefs } = normalizeDesktopPreferences(desktopPrefs);
  const probe = asRecord(rawCfg.probe);
  const dns = asRecord(rawCfg.dnsServer);
  const updater = asRecord(rawCfg.ipAutoUpdate);
  // Core uses omitempty. A source with all switches off must be able to
  // clear the corresponding overrides on a different installation.
  const coreConfig = portableConfig({
    ...rawCfg,
    outboundInterface: rawCfg.outboundInterface ?? "",
    modes: rawCfg.modes ?? snapshot.modes,
    hosts: { dualStackLoopback: false, ...asRecord(rawCfg.hosts) },
    proxy: { forwardListen: "", extraPorts: [], blockQuic: false, ...asRecord(rawCfg.proxy) },
    ...(probe && {
      probe: {
        cloudflareCustomIPs: asRecord(probe.cdnCustomIPs)?.cloudflare ?? [],
        cdnCustomIPs: {}, cdnSources: {}, ...probe,
      },
    }),
    ...(dns && { dnsServer: { privateDomains: [], ...dns } }),
    ...(updater && { ipAutoUpdate: { customFeedUrls: [], ...updater } }),
  });

  const customRules: Rule[] = (snapshot.rules ?? [])
    .filter((r) => !r.builtin && !r.subscriptionId && !containsPlaceholder(r))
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
  })).filter((sub) => !containsPlaceholder(sub));

  return {
    formatVersion: CONFIG_BACKUP_FORMAT_VERSION,
    source: "desktop",
    customPresets,
    exportedAt: new Date().toISOString(),
    ...(appVersion ? { appVersion } : {}),
    desktopPrefs: prefs,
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
  current?: Record<string, unknown>,
  stats = { skipped: 0 },
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  const fields = portableConfig(rawCoreConfig, stats);
  for (const [key, value] of Object.entries(fields)) {
    if (Object.hasOwn(SCALARS, key)) {
      if (JSON.stringify(current?.[key]) !== JSON.stringify(value)) patch[key] = value;
      continue;
    }

    const before = asRecord(current?.[key]);
    const nested: Record<string, unknown> = {};
    for (const [field, next] of Object.entries(value as Record<string, unknown>)) {
      // Compare individual properties, so a backup containing one nested edit
      // does not resend unrelated settings from another client.
      if (JSON.stringify(before?.[field]) === JSON.stringify(next)) continue;
      const title = field[0].toUpperCase() + field.slice(1);
      if (key === "proxy") patch["proxy" + title] = next;
      else if (key === "logging") patch["log" + title] = next;
      else if (key === "scheduler" || key === "modes") patch[field] = next;
      else if (key === "hosts" && field === "mode") patch.hostsMode = next;
      else if (key === "hosts" && field === "loopbackIP") patch.loopbackIP = next;
      else if (key === "probe" && [
        "cloudflareCustomIPs", "cdnCustomIPs", "cdnSources", "preferFamily", "cloudflareOptimize",
      ].includes(field)) patch[field] = next;
      else nested[field] = next;
    }
    if (Object.keys(nested).length) patch[key] = nested;
  }
  return patch;
}

function validateBackupRule(raw: unknown): Rule | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  const name = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!id || id.length > 64 || !/^[A-Za-z0-9._-]+$/.test(id) || !name) return null;
  if ((typeof obj.group === "string" && obj.group.trim() === "*") || obj.builtin || obj.subscriptionId) return null;
  if (["group", "note", "mode", "preferFamily", "sniMode", "customSni", "cdnProvider", "probeUrl"]
      .some((k) => obj[k] !== undefined && typeof obj[k] !== "string") ||
      ["enabled", "forceCloudflare", "tlsCheck"].some((k) => obj[k] !== undefined && !bool(obj[k])) ||
      (obj.port !== undefined && !intRange(0, 65535)(obj.port))) return null;
  // A malformed exclusion or a partial domain list must never silently broaden a rule.
  for (const [list, valid] of [
    [obj.domains, isValidRuleDomain],
    [obj.excludeDomains, isValidRuleDomain],
    [obj.resolveDomains, isValidExactRuleDomain],
    [obj.staticIPs, isRoutablePublicIP],
  ] as const) {
    if (list !== undefined && (!Array.isArray(list) || list.some((v) => typeof v !== "string" || !valid(v)))) {
      return null;
    }
  }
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
    if (!https(obj.probeUrl.trim())) return null;
    rule.probeUrl = obj.probeUrl.trim();
  }
  if (typeof obj.forceCloudflare === "boolean") {
    rule.forceCloudflare = obj.forceCloudflare;
  }
  if (typeof obj.sniMode === "string") {
    const m = obj.sniMode.trim().toLowerCase();
    if (m && !VALID_SNI_MODES.has(m)) return null;
    if (m) rule.sniMode = m as ProxySniMode;
  }
  if (typeof obj.mode === "string") {
    const m = obj.mode.trim().toLowerCase();
    if (m && !VALID_RULE_MODES.has(m)) return null;
    if (m) rule.mode = m as RuleModeOverride;
  }
  if (typeof obj.preferFamily === "string") {
    const fam = obj.preferFamily.trim().toLowerCase();
    if (fam && !VALID_RULE_PREFER_FAMILIES.has(fam)) return null;
    if (fam) rule.preferFamily = fam as RulePreferFamily;
  }
  if (typeof obj.tlsCheck === "boolean") {
    rule.tlsCheck = obj.tlsCheck;
  }
  if (typeof obj.cdnProvider === "string") {
    const prov = obj.cdnProvider.trim().toLowerCase();
    if (prov && !VALID_CDN_PROVIDERS.has(prov) && !isValidCustomCdnProviderId(prov)) return null;
    if (prov) rule.cdnProvider = prov as CdnProviderId;
  }
  if (typeof obj.customSni === "string" && obj.customSni.trim()) {
    if (!isValidExactRuleDomain(obj.customSni)) return null;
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
  if (!https(url) ||
      ["enabled", "autoApply"].some((k) => obj[k] !== undefined && !bool(obj[k])) ||
      ["groupPrefix", "expectedSha256", "ed25519PublicKey", "signature"]
        .some((k) => obj[k] !== undefined && typeof obj[k] !== "string")) return null;
  const updateIntervalSec = obj.updateIntervalSec === undefined ? 3600 : obj.updateIntervalSec;
  if (typeof updateIntervalSec !== "number" || !isValidSubscriptionInterval(updateIntervalSec)) return null;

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
  snapshot?: Pick<CoreSnapshot, "rules" | "config">,
): { ok: true; data: ParsedConfigBackup } | { ok: false; error: string } {
  if (!rawJson || encoder.encode(rawJson).length > MAX_BACKUP_JSON_BYTES) {
    return { ok: false, error: "Backup file is empty or exceeds 5 MiB limit." };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "File is not valid JSON." };
  }
  let root = asRecord(parsed);
  if (!root) {
    return { ok: false, error: "Backup root must be a JSON object." };
  }
  if (root.formatVersion === undefined && root.schemaVersion === 1 &&
      asRecord(root.config) && Array.isArray(root.rules)) {
    root = { ...root, formatVersion: 1, source: "webui", coreConfig: root.config, customRules: root.rules };
  }
  if (root.source !== undefined && root.source !== "desktop" && root.source !== "webui") {
    return { ok: false, error: "Unknown backup source." };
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

  const desktopPrefsObj = asRecord(root.desktopPrefs);
  const presets = root.customPresets !== undefined ? root.customPresets : desktopPrefsObj?.customPresets;
  if (presets !== undefined && !Array.isArray(presets)) {
    return { ok: false, error: "customPresets must be an array." };
  }
  if (!root.coreConfig && !root.customRules && !root.subscriptions && !presets && !desktopPrefsObj) {
    return { ok: false, error: "No recognized backup sections." };
  }
  const customPresets = presets === undefined ? undefined : sanitizeCustomPresets(presets);
  if (presets && (presets.length !== customPresets?.length ||
      presets.some((p) => [p?.ruleIds, p?.groups].some((list) =>
        list !== undefined && (!Array.isArray(list) ||
          list.some((key) => typeof key !== "string" || /[\x00-\x1f\x7f]/.test(key))))))) {
    return { ok: false, error: "Invalid preset selection or too many presets." };
  }
  const stats = { skipped: 0 };
  const coreConfigPatch = extractSafeCoreConfigPatch(
    asRecord(root.coreConfig) ?? {}, snapshot?.config, stats,
  );

  const protectedIds = new Set(
    snapshot?.rules.filter((rule) => rule.builtin || rule.subscriptionId).map((rule) => rule.id),
  );
  const customRules: Rule[] = [];
  const ruleIds = new Set<string>();
  if (Array.isArray(root.customRules)) {
    for (const item of root.customRules) {
      if (item?.builtin || item?.subscriptionId || (typeof item?.id === "string" && protectedIds.has(item.id.trim())) ||
          containsPlaceholder(item)) {
        stats.skipped++;
        continue;
      }
      const valid = validateBackupRule(item);
      if (!valid || ruleIds.has(valid.id)) {
        return { ok: false, error: "One or more entries in customRules are invalid or duplicated." };
      }
      ruleIds.add(valid.id);
      customRules.push(valid);
    }
  }

  const subscriptions: Subscription[] = [];
  const subscriptionIds = new Set<string>();
  if (Array.isArray(root.subscriptions)) {
    for (const item of root.subscriptions) {
      if (containsPlaceholder(item)) {
        stats.skipped++;
        continue;
      }
      const valid = validateBackupSubscription(item);
      if (!valid || subscriptionIds.has(valid.id)) {
        return { ok: false, error: "One or more entries in subscriptions are invalid or duplicated." };
      }
      subscriptionIds.add(valid.id);
      subscriptions.push(valid);
    }
  }

  // Partial and legacy backups must not reset preferences they never exported.
  const prefs: Partial<DesktopPreferences> = {};
  if (root.source !== "webui" && desktopPrefsObj) {
    for (const key of [
      "autostart", "startMinimized", "closeToTray", "autoCheckUpdates", "persistCore",
      "onboardingCompleted", "desktopNotifications",
    ] as const) {
      if (typeof desktopPrefsObj[key] === "boolean") prefs[key] = desktopPrefsObj[key];
      else if (desktopPrefsObj[key] !== undefined) stats.skipped++;
    }
    const level = desktopPrefsObj.logLevel;
    if (typeof level === "string" && VALID_LOG_LEVELS.has(level.trim().toLowerCase())) {
      prefs.logLevel = level.trim().toLowerCase();
    } else if (level !== undefined) stats.skipped++;
    if (customPresets && desktopPrefsObj.customPresets !== undefined) prefs.customPresets = customPresets;
  }
  const desktopPrefs = Object.keys(prefs).length ? prefs : null;
  if (!desktopPrefs && !customPresets && !root.coreConfig && !root.customRules && !root.subscriptions) {
    return { ok: false, error: "No recognized backup sections." };
  }
  return {
    ok: true,
    data: {
      desktopPrefs,
      customPresets,
      skipped: stats.skipped,
      coreConfigPatch,
      customRules,
      subscriptions,
    },
  };
}
