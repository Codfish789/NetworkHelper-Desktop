/**
 * Client-side validation and formatting utilities aligned with NetworkHelper-Core v1 contracts.
 */

function parseStrictIPv4(raw: string): [number, number, number, number] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isRoutablePublicIPv4(octets: [number, number, number, number]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return false; // 0.0.0.0/8 unspecified / current network
  if (a === 10) return false; // 10.0.0.0/8 RFC1918 private
  if (a === 100 && b >= 64 && b <= 127) return false; // 100.64.0.0/10 CGNAT
  if (a === 127) return false; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return false; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false; // 172.16.0.0/12 RFC1918 private
  if (a === 192 && b === 0 && c === 0) return false; // 192.0.0.0/24 IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return false; // 192.88.99.0/24 6to4 relay anycast
  if (a === 192 && b === 168) return false; // 192.168.0.0/16 RFC1918 private
  if (a === 198 && (b === 18 || b === 19)) return false; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved / broadcast
  return true;
}

function parseStrictIPv6(raw: string): number[] | null {
  if (!raw.includes(":") || raw.includes("%") || raw.includes("/") || raw.includes("[") || raw.includes("]")) {
    return null;
  }
  const doubleColonParts = raw.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (seg: string, allowTrailingV4: boolean): number[] | null => {
    if (seg === "") return [];
    const tokens = seg.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (allowTrailingV4 && i === tokens.length - 1 && tok.includes(".")) {
        const v4 = parseStrictIPv4(tok);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        groups.push(Number.parseInt(tok, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(raw, true);
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0], false);
  const tail = parseSegmentList(doubleColonParts[1], true);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function isRoutablePublicIPv6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // Unmap IPv4-mapped IPv6 (::ffff:0:0/96) and validate embedded IPv4
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isRoutablePublicIPv4([
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ]);
  }

  // Must lie within global unicast 2000::/3 (0x2000..0x3fff)
  // Automatically excludes ::, ::1, fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast,
  // NAT64 (64:ff9b::/96), discard (100::/64), deprecated site-local (fec0::/10).
  if ((g0 & 0xe000) !== 0x2000) return false;

  // Block transition, benchmarking, ORCHID, and documentation ranges inside 2000::/3
  if (g0 === 0x2001 && g1 === 0x0000) return false; // 2001::/32 Teredo
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return false; // 2001:2::/48 benchmarking
  if (g0 === 0x2001 && g1 >= 0x0010 && g1 <= 0x002f) return false; // 2001:10::/28 & 2001:20::/28 ORCHID/v2
  if (g0 === 0x2001 && g1 === 0x0db8) return false; // 2001:db8::/32 documentation
  if (g0 === 0x2002) return false; // 2002::/16 6to4

  return true;
}

/**
 * Returns true strictly for globally routable public IPv4 or IPv6 addresses.
 * Rejects CIDRs, ports, hostnames, private/RFC1918, loopback, link-local, CGNAT,
 * multicast, documentation, and reserved ranges — matching NetworkHelper-Core netguard.
 */
export function isRoutablePublicIP(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s) || s.includes("/")) return false;
  if (s.includes(":")) {
    const v6 = parseStrictIPv6(s);
    return v6 ? isRoutablePublicIPv6(v6) : false;
  }
  const v4 = parseStrictIPv4(s);
  return v4 ? isRoutablePublicIPv4(v4) : false;
}

/**
 * Returns true for any valid IPv4 or IPv6 address suitable for a system hosts file entry
 * (including loopback and private LAN addresses, as well as optional IPv6 zone IDs).
 */
export function isValidHostsIP(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s) || s.includes("/")) return false;
  if (s.includes(":")) {
    const zoneIdx = s.indexOf("%");
    const addr = zoneIdx >= 0 ? s.slice(0, zoneIdx) : s;
    const zone = zoneIdx >= 0 ? s.slice(zoneIdx + 1) : "";
    if (zoneIdx >= 0 && (!zone || /[^\w.-]/.test(zone))) return false;
    return parseStrictIPv6(addr) !== null;
  }
  return parseStrictIPv4(s) !== null;
}

/**
 * Returns true for a valid hosts-file hostname aligned with Core's ValidateRawHosts rules.
 */
export function isValidHostsDomain(raw: string): boolean {
  const h = raw.trim();
  if (h.length === 0 || h.length > 255) return false;
  if (h === "." || h.includes("..")) return false;
  return /^[A-Za-z0-9._-]+$/.test(h);
}

/**
 * Formats download throughput in KB/s or MB/s (or "—" when not measured).
 */
export function formatThroughput(speedKBps?: number): string {
  if (typeof speedKBps !== "number" || !Number.isFinite(speedKBps) || speedKBps <= 0) {
    return "—";
  }
  if (speedKBps >= 1024) {
    return `${(speedKBps / 1024).toFixed(2)} MB/s`;
  }
  return `${speedKBps.toFixed(0)} KB/s`;
}

/**
 * Formats an ISO timestamp concisely while guarding Go zero timestamps (`0001-01-01T00:00:00Z`).
 */
export function formatShortTime(raw?: string): string {
  if (!raw) return "—";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() <= 1) return "—";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Parses a numeric string draft and clamps it to [min, max], falling back when empty/invalid.
 */
export function parseClampedInt(
  draft: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const parsed = Number.parseInt(draft.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export const SCHEDULER_MIN_INTERVAL_SEC = 10;
export const SCHEDULER_MAX_INTERVAL_SEC = 604800; // 7 days
export const SPEED_TEST_MIN_INTERVAL_SEC = 60;
export const SPEED_TEST_MAX_INTERVAL_SEC = 604800; // 7 days
export const IP_UPDATE_MIN_INTERVAL_SEC = 60;
export const IP_UPDATE_MAX_INTERVAL_SEC = 604800; // 7 days
export const IP_UPDATE_MIN_ATTEMPTS = 1;
export const IP_UPDATE_MAX_ATTEMPTS = 120;
export const IP_UPDATE_MIN_BACKOFF_SEC = 0;
export const IP_UPDATE_MAX_BACKOFF_SEC = 3600;

/**
 * Parses a strict base-10 integer string without silent truncation or coercion.
 * Rejects empty strings, whitespace, decimals, exponents, and trailing characters.
 */
export function parseStrictInteger(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

export function isValidSchedulerInterval(value: number | null): value is number {
  if (value === null || !Number.isInteger(value)) return false;
  return (
    value === 0 ||
    (value >= SCHEDULER_MIN_INTERVAL_SEC && value <= SCHEDULER_MAX_INTERVAL_SEC)
  );
}

export type ValidationOutcome<T, E extends string> =
  | { ok: true; values: T }
  | { ok: false; errorKey: E };

export type SchedulerValidationErrorKey =
  | "settings.validationSchedRefreshRange"
  | "settings.validationSchedHealthRange"
  | "settings.validationSchedBothZero";

export function validateSchedulerDraft(input: {
  autoStart: boolean;
  refreshIntervalDraft: string;
  healthCheckDraft: string;
}): ValidationOutcome<
  { autoStart: boolean; refreshIntervalSec: number; healthCheckSec: number },
  SchedulerValidationErrorKey
> {
  const refreshIntervalSec = parseStrictInteger(input.refreshIntervalDraft);
  if (!isValidSchedulerInterval(refreshIntervalSec)) {
    return { ok: false, errorKey: "settings.validationSchedRefreshRange" };
  }
  const healthCheckSec = parseStrictInteger(input.healthCheckDraft);
  if (!isValidSchedulerInterval(healthCheckSec)) {
    return { ok: false, errorKey: "settings.validationSchedHealthRange" };
  }
  if (input.autoStart && refreshIntervalSec === 0 && healthCheckSec === 0) {
    return { ok: false, errorKey: "settings.validationSchedBothZero" };
  }
  return {
    ok: true,
    values: {
      autoStart: input.autoStart,
      refreshIntervalSec,
      healthCheckSec,
    },
  };
}

export type SpeedTestValidationErrorKey = "settings.validationSpeedIntervalRange";

export function validateSpeedTestDraft(input: {
  enabled: boolean;
  intervalDraft: string;
  applyOnSuccess: boolean;
}): ValidationOutcome<
  { enabled: boolean; intervalSec: number; applyOnSuccess: boolean },
  SpeedTestValidationErrorKey
> {
  const intervalSec = parseStrictInteger(input.intervalDraft);
  if (
    intervalSec === null ||
    intervalSec < SPEED_TEST_MIN_INTERVAL_SEC ||
    intervalSec > SPEED_TEST_MAX_INTERVAL_SEC
  ) {
    return { ok: false, errorKey: "settings.validationSpeedIntervalRange" };
  }
  return {
    ok: true,
    values: {
      enabled: input.enabled,
      intervalSec,
      applyOnSuccess: input.applyOnSuccess,
    },
  };
}

export type IpAutoUpdateValidationErrorKey =
  | "settings.validationIpIntervalRange"
  | "settings.validationIpAttemptsRange"
  | "settings.validationIpBackoffRange";

export function validateIpAutoUpdateDraft(input: {
  enabled: boolean;
  intervalDraft: string;
  attemptsDraft: string;
  backoffDraft: string;
  probeOnUpdate: boolean;
  applyOnUpdate: boolean;
}): ValidationOutcome<
  {
    enabled: boolean;
    intervalSec: number;
    attemptsPerInterval: number;
    retryBackoffSec: number;
    probeOnUpdate: boolean;
    applyOnUpdate: boolean;
  },
  IpAutoUpdateValidationErrorKey
> {
  const intervalSec = parseStrictInteger(input.intervalDraft);
  if (
    intervalSec === null ||
    intervalSec < IP_UPDATE_MIN_INTERVAL_SEC ||
    intervalSec > IP_UPDATE_MAX_INTERVAL_SEC
  ) {
    return { ok: false, errorKey: "settings.validationIpIntervalRange" };
  }
  const attemptsPerInterval = parseStrictInteger(input.attemptsDraft);
  if (
    attemptsPerInterval === null ||
    attemptsPerInterval < IP_UPDATE_MIN_ATTEMPTS ||
    attemptsPerInterval > IP_UPDATE_MAX_ATTEMPTS
  ) {
    return { ok: false, errorKey: "settings.validationIpAttemptsRange" };
  }
  const retryBackoffSec = parseStrictInteger(input.backoffDraft);
  if (
    retryBackoffSec === null ||
    retryBackoffSec < IP_UPDATE_MIN_BACKOFF_SEC ||
    retryBackoffSec > IP_UPDATE_MAX_BACKOFF_SEC
  ) {
    return { ok: false, errorKey: "settings.validationIpBackoffRange" };
  }
  return {
    ok: true,
    values: {
      enabled: input.enabled,
      intervalSec,
      attemptsPerInterval,
      retryBackoffSec,
      probeOnUpdate: input.probeOnUpdate,
      applyOnUpdate: input.applyOnUpdate,
    },
  };
}
