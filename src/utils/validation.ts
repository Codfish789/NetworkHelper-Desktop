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
  if (
    !raw.includes(":") ||
    raw.includes("%") ||
    raw.includes("/") ||
    raw.includes("[") ||
    raw.includes("]")
  ) {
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

  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isRoutablePublicIPv4([
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ]);
  }

  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2001 && g1 === 0x0000) return false;
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return false;
  if (g0 === 0x2001 && g1 >= 0x0010 && g1 <= 0x002f) return false;
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  if (g0 === 0x2002) return false;

  return true;
}

function isLoopbackHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  if (!lower) return false;
  if (lower === "localhost") return true;
  if (lower.includes(":")) {
    const groups = parseStrictIPv6(lower);
    if (!groups) return false;
    return (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    );
  }
  const v4 = parseStrictIPv4(lower);
  return v4 !== null && v4[0] === 127;
}

/**
 * Returns true when `raw` is strictly a loopback IPv4 (`127.0.0.0/8`) or IPv6 (`::1`) address
 * (no hostnames, ports, CIDR prefixes, or non-loopback addresses).
 */
export function isValidLoopbackIP(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("/") || trimmed.includes("%")) {
    return false;
  }
  if (trimmed.includes(":")) {
    const groups = parseStrictIPv6(trimmed);
    if (!groups) return false;
    return (
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0 &&
      groups[6] === 0 &&
      groups[7] === 1
    );
  }
  const v4 = parseStrictIPv4(trimmed);
  return v4 !== null && v4[0] === 127;
}

/**
 * Returns true when `raw` is a valid loopback `host:port` (or `[::1]:port`) listen address
 * with port 1..65535, matching Core's `dnsServer.listen` / `proxy.listen` constraint.
 */
export function isValidLoopbackListen(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  let host = "";
  let portStr = "";
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]:");
    if (closeIdx <= 1) return false;
    host = trimmed.slice(1, closeIdx);
    portStr = trimmed.slice(closeIdx + 2);
  } else {
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx <= 0 || trimmed.indexOf(":") !== colonIdx) return false;
    host = trimmed.slice(0, colonIdx);
    portStr = trimmed.slice(colonIdx + 1);
  }
  if (!isLoopbackHost(host)) return false;
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * Returns true when `raw` is `"off"` (case-insensitive) or a valid loopback `host:port` address.
 */
export function isValidLoopbackListenOrOff(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.toLowerCase() === "off") return true;
  return isValidLoopbackListen(trimmed);
}

/**
 * Normalizes a loopback `host:port` string to detect canonical collisions (e.g. `[::1]:443` vs `[0:0:0:0:0:0:0:1]:443`).
 */
function canonicalLoopbackListenKey(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]:");
    if (closeIdx > 1) {
      const host = trimmed.slice(1, closeIdx);
      const port = trimmed.slice(closeIdx + 2);
      if (parseStrictIPv6(host)) {
        return `[::1]:${port}`;
      }
    }
  }
  return trimmed;
}

export function doLoopbackListenAddrsCollide(a: string, b: string): boolean {
  const normA = canonicalLoopbackListenKey(a);
  const normB = canonicalLoopbackListenKey(b);
  if (!normA || !normB || normA === "off" || normB === "off") return false;
  return normA === normB;
}

/**
 * Returns true strictly for a valid custom CDN provider ID (`^[a-z0-9][a-z0-9-]{1,31}$`).
 */
export function isValidCustomCdnProviderId(raw: string): boolean {
  return /^[a-z0-9][a-z0-9-]{1,31}$/.test(raw.trim());
}

/**
 * Returns true for a globally routable public IP or public CIDR (/12..32 IPv4, /24..128 IPv6).
 */
export function isRoutablePublicIPOrCIDR(raw: string): boolean {
  const s = raw.trim();
  if (!s || /\s/.test(s)) return false;
  if (!s.includes("/")) return isRoutablePublicIP(s);
  const parts = s.split("/");
  if (parts.length !== 2) return false;
  const [addr, bitsStr] = parts;
  if (!/^\d{1,3}$/.test(bitsStr)) return false;
  const bits = Number(bitsStr);
  if (addr.includes(":")) {
    if (!Number.isInteger(bits) || bits < 24 || bits > 128) return false;
    const v6 = parseStrictIPv6(addr);
    return v6 ? isRoutablePublicIPv6(v6) : false;
  }
  if (!Number.isInteger(bits) || bits < 12 || bits > 32) return false;
  const v4 = parseStrictIPv4(addr);
  return v4 ? isRoutablePublicIPv4(v4) : false;
}

export const PROXY_MAX_EXTRA_PORTS = 8;

/**
 * Extracts a numeric port (1..65535) from a `host:port` or `[::1]:port` listen string, or null.
 */
export function extractListenPort(addr?: string): number | null {
  const trimmed = (addr ?? "").trim();
  if (!trimmed || trimmed.toLowerCase() === "off") return null;
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx < 0) return null;
  const portStr = trimmed.slice(colonIdx + 1);
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return null;
  const port = Number(portStr);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

/**
 * Parses a comma/whitespace-separated list of loopback extra proxy ports (1..65535, max 8, unique).
 */
export function parseProxyExtraPorts(
  raw: string,
  reservedPorts: number[] = [],
):
  | { ok: true; ports: number[] }
  | { ok: false; errorKey: "proxy.extraPortsInvalid" | "proxy.extraPortsLimit" | "proxy.extraPortsCollision" } {
  const tokens = raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length > PROXY_MAX_EXTRA_PORTS) {
    return { ok: false, errorKey: "proxy.extraPortsLimit" };
  }
  const reserved = new Set(reservedPorts.filter((p) => Number.isInteger(p) && p > 0));
  const seen = new Set<number>();
  const ports: number[] = [];
  for (const tok of tokens) {
    if (!/^[1-9]\d{0,4}$/.test(tok)) {
      return { ok: false, errorKey: "proxy.extraPortsInvalid" };
    }
    const p = Number(tok);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      return { ok: false, errorKey: "proxy.extraPortsInvalid" };
    }
    if (seen.has(p) || reserved.has(p)) {
      return { ok: false, errorKey: "proxy.extraPortsCollision" };
    }
    seen.add(p);
    ports.push(p);
  }
  return { ok: true, ports };
}

/**
 * Validates an alert webhook / push endpoint URL aligned with Core's ValidateAlertURL:
 * https:// to a public host or loopback, or http:// strictly to loopback.
 */
export function isValidAlertUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (/\s/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!host) return false;
    const isLb = isLoopbackHost(host);
    if (scheme === "http:") {
      return isLb;
    }
    if (scheme !== "https:") {
      return false;
    }
    if (isLb) return true;
    if (parseStrictIPv4(host) !== null || parseStrictIPv6(host) !== null) {
      return isRoutablePublicIP(host);
    }
    return isValidExactRuleDomain(host);
  } catch {
    return false;
  }
}

/**
 * Validates a single upstream DNS resolver entry aligned with Core's validateResolver.
 */
export function isValidResolverEntry(resolver: {
  type: string;
  address: string;
  serverName?: string;
}): boolean {
  const kind = resolver.type.trim().toLowerCase();
  const addr = resolver.address.trim();
  if (kind === "system") return true;
  if (!addr || /\s/.test(addr)) return false;
  if (kind === "doh") {
    try {
      const u = new URL(addr);
      if (u.protocol !== "https:") return false;
      const host = u.hostname.replace(/^\[|\]$/g, "");
      if (!host || isLoopbackHost(host)) return false;
      if (parseStrictIPv4(host) !== null || parseStrictIPv6(host) !== null) {
        return isRoutablePublicIP(host);
      }
      return isValidExactRuleDomain(host);
    } catch {
      return false;
    }
  }
  if (kind === "dot" || kind === "udp") {
    let host = addr;
    if (addr.startsWith("[")) {
      const close = addr.indexOf("]");
      if (close <= 1) return false;
      host = addr.slice(1, close);
      const rest = addr.slice(close + 1);
      if (rest) {
        if (!rest.startsWith(":")) return false;
        const p = parseStrictInteger(rest.slice(1));
        if (p === null || p < 1 || p > 65535) return false;
      }
    } else if (addr.includes(":") && addr.indexOf(":") === addr.lastIndexOf(":")) {
      const idx = addr.lastIndexOf(":");
      host = addr.slice(0, idx);
      const p = parseStrictInteger(addr.slice(idx + 1));
      if (p === null || p < 1 || p > 65535) return false;
    }
    const hostOk =
      parseStrictIPv4(host) !== null || parseStrictIPv6(host) !== null
        ? isRoutablePublicIP(host)
        : isValidExactRuleDomain(host);
    if (!hostOk) return false;
    if (kind === "dot" && resolver.serverName?.trim()) {
      return isValidExactRuleDomain(resolver.serverName.trim());
    }
    return true;
  }
  return false;
}

export const ALERT_MIN_COOLDOWN_SEC = 60;
export const ALERT_MAX_COOLDOWN_SEC = 86400;

/**
 * Returns true strictly for globally routable public IPv4 or IPv6 addresses.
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
 * Returns true for any valid IPv4 or IPv6 address suitable for a system hosts file entry.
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
 * Returns true for a valid hosts-file hostname aligned with Core's ValidateRawHosts rules
 * (strictly exact hostnames; wildcards are never permitted in system hosts entries).
 */
export function isValidHostsDomain(raw: string): boolean {
  const h = raw.trim();
  if (h.length === 0 || h.length > 255) return false;
  if (h === "." || h.includes("..") || h.includes("*")) return false;
  return /^[A-Za-z0-9._-]+$/.test(h);
}

/**
 * Auto-extracts a normalized lowercase hostname, glob pattern, or `re:<expr>` regex
 * when the user pastes a full URL (`https://github.com/foo/bar?x=1`) or `host:port/path`.
 */
export function extractHostname(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length >= 3 && trimmed.slice(0, 3).toLowerCase() === "re:") {
    return `re:${trimmed.slice(3).trim()}`;
  }
  if (trimmed.startsWith("*.")) {
    const rest = trimmed.slice(2).split(/[/?#]/)[0]?.split(":")[0] ?? "";
    return `*.${rest.toLowerCase().replace(/\.+$/, "")}`;
  }
  const hasUrlSyntax =
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#");
  if (hasUrlSyntax) {
    try {
      const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
        ? trimmed
        : `https://${trimmed}`;
      const parsed = new URL(candidate);
      if (parsed.hostname) {
        return parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.+$/, "");
      }
    } catch {
      // fall through to best-effort cleanup
    }
  }
  const withoutPort =
    !trimmed.includes("::") && !trimmed.includes("*") && /^[^:]+:\d+$/.test(trimmed)
      ? trimmed.slice(0, trimmed.lastIndexOf(":"))
      : trimmed;
  return withoutPort.toLowerCase().replace(/\.+$/, "");
}

export function normalizeRuleDomainInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (trimmed.length >= 3 && trimmed.slice(0, 3).toLowerCase() === "re:") {
    return `re:${trimmed.slice(3).trim()}`;
  }
  return trimmed.toLowerCase().replace(/\.$/, "");
}

// A regex owns the rest of its line, including commas inside {min,max}.
export function splitDomainInput(raw: string, pasted = false): string[] {
  return raw.split(/\r?\n/).flatMap((line) => {
    const firstRegex = line.search(/(?:^|,)\s*re:/i);
    const plain = firstRegex < 0 ? line : line.slice(0, firstRegex);
    const parts = plain.split(pasted ? /[,\s]+/ : /,+/).map((s) => s.trim()).filter(Boolean);
    if (firstRegex >= 0) parts.push(line.slice(firstRegex).replace(/^,/, "").trim());
    return parts;
  });
}

export const MAX_OUTBOUND_INTERFACE_LEN = 64;

/**
 * Validates an optional outbound network interface name aligned with Core's
 * `netguard.ValidateOutboundInterfaceName`: empty = OS default routing;
 * non-empty max 64 UTF-8 bytes, no control chars, `/`, or `\`.
 */
export function isValidOutboundInterface(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || raw[i] === "/" || raw[i] === "\\") {
      return false;
    }
  }
  const trimmed = raw.trim();
  return new TextEncoder().encode(trimmed).length <= MAX_OUTBOUND_INTERFACE_LEN;
}

function isLegacyNumericIPv4Label(lbl: string): boolean {
  if (/^0x[0-9a-f]+$/i.test(lbl)) return true;
  if (/^\d+$/.test(lbl)) return true;
  return false;
}

/**
 * Returns true strictly for a valid public RFC 1035/1123 exact DNS hostname
 * aligned with Core's `catalog.ValidateExactDomain` (no wildcards, IP literals,
 * legacy numeric IPv4 encodings, or reserved `.localhost` / `.local` / `.internal` names).
 */
export function isValidExactRuleDomain(raw: string): boolean {
  const d = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!d || d.length > 253 || !d.includes(".")) return false;
  if (/[\s\x00*/\\:@?#]/.test(d)) return false;
  if (parseStrictIPv4(d) !== null || parseStrictIPv6(d.replace(/^\[|\]$/g, "")) !== null) {
    return false;
  }
  if (
    d === "localhost" ||
    d.endsWith(".localhost") ||
    d.endsWith(".local") ||
    d.endsWith(".internal")
  ) {
    return false;
  }
  const labels = d.split(".");
  if (labels.length < 2) return false;
  let allLegacyNumeric = labels.length <= 4;
  for (const lbl of labels) {
    if (lbl.length === 0 || lbl.length > 63) return false;
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(lbl)) return false;
    if (allLegacyNumeric && !isLegacyNumericIPv4Label(lbl)) {
      allLegacyNumeric = false;
    }
  }
  if (allLegacyNumeric) return false;
  return true;
}

// Do not run a user-supplied expression through JavaScript's backtracking
// engine. Core compiles RE2 and checks the complete grammar and catch-all
// policy. These inexpensive checks cover common mistakes without stripping
// inline flags, named groups, quoted text or counted repetitions.
function looksLikeRE2(expr: string): boolean {
  if (!expr || new TextEncoder().encode(expr).length > 128 || /^\^?\.[*+]\$?$/.test(expr)) {
    return false;
  }
  let quoted = false;
  let inClass = false;
  let parens = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quoted) {
      if (expr.startsWith("\\E", i)) {
        quoted = false;
        i++;
      }
      continue;
    }
    if (ch === "\\") {
      const escaped = expr[++i];
      if (!escaped) return false;
      if (!inClass && escaped === "Q") quoted = true;
      if (!inClass && /^[1-9]$/.test(escaped) && !/^[0-7]{2}/.test(expr.slice(i))) return false;
    } else if (inClass) {
      const posix = ch === "[" && /^\[:\^?[a-z]+:\]/.exec(expr.slice(i));
      if (posix) i += posix[0].length - 1;
      else if (ch === "]") inClass = false;
    } else if (ch === "[") {
      inClass = true;
      if (expr[i + 1] === "^") i++;
      if (expr[i + 1] === "]") i++;
    } else if (ch === "(") {
      if (/^\(\?(?:[=!]|<[=!])/.test(expr.slice(i))) return false;
      parens++;
    } else if (ch === ")" && --parens < 0) {
      return false;
    }
  }
  return !inClass && parens === 0;
}

/**
 * Returns true for a valid rule domain pattern aligned with Core Phase 5 (`netguard.ValidateRuleDomainPattern`):
 * - Exact public RFC 1035 domain (`example.com`)
 * - Prefix wildcard (`*.example.com`)
 * - Mid-label glob (`cdn-*.example.com`, `s*.steamstatic.com` — `[a-z0-9.*-]`, <=253 chars,
 *   1..3 `*`, no `**`, concrete >=2-label public tail suffix)
 * - Controlled regex (`re:<expr>` — <=128 UTF-8 bytes, final RE2 validation by Core)
 */
export function isValidRuleDomain(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const trimmed = raw.trim();
  if (!trimmed) return false;

  // 1. Controlled regex ("re:<expr>")
  if (trimmed.length >= 3 && trimmed.slice(0, 3).toLowerCase() === "re:") {
    return looksLikeRE2(trimmed.slice(3).trim());
  }

  // 2. Exact domain or wildcard/glob pattern
  const d = trimmed.toLowerCase().replace(/\.$/, "");
  if (!d || d.length > 253) return false;
  if (!d.includes("*")) {
    return isValidExactRuleDomain(d);
  }

  if (!/^[a-z0-9.*-]+$/.test(d)) return false;
  if (d.includes("**") || d.startsWith(".") || d.endsWith(".") || d.includes("..")) {
    return false;
  }
  const starCount = (d.match(/\*/g) ?? []).length;
  if (starCount < 1 || starCount > 3) return false;

  const labels = d.split(".");
  let lastWildIdx = -1;
  for (let i = 0; i < labels.length; i++) {
    const lbl = labels[i];
    if (lbl.length === 0 || lbl.length > 63) return false;
    if (lbl.startsWith("-") || lbl.endsWith("-")) return false;
    if (lbl.includes("*")) lastWildIdx = i;
  }
  const tailLabels = labels.slice(lastWildIdx + 1);
  if (tailLabels.length < 2) return false;
  return isValidExactRuleDomain(tailLabels.join("."));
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
 * Formats a byte size concisely.
 */
export function formatByteSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Formats an ISO timestamp concisely while guarding Go zero timestamps (`0001-01-01T00:00:00Z`).
 */
export function formatShortTime(raw?: string, locale?: string): string {
  if (!raw) return "—";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() <= 1) return "—";
  return d.toLocaleString(locale || undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/**
 * Picks the earliest valid future (or next) ISO timestamp among running background jobs,
 * ignoring non-running tasks and Go zero timestamps.
 */
export function pickEarliestNextTime(
  entries: ReadonlyArray<{ running?: boolean; nextAt?: string }>,
  nowMs = Date.now(),
): string | undefined {
  let bestFuture: { raw: string; ms: number } | null = null;
  let bestAny: { raw: string; ms: number } | null = null;
  for (const entry of entries) {
    if (!entry.running || !entry.nextAt) continue;
    const d = new Date(entry.nextAt);
    const ms = d.getTime();
    if (Number.isNaN(ms) || d.getUTCFullYear() <= 1) continue;
    if (ms >= nowMs && (!bestFuture || ms < bestFuture.ms)) {
      bestFuture = { raw: entry.nextAt, ms };
    }
    if (!bestAny || ms < bestAny.ms) {
      bestAny = { raw: entry.nextAt, ms };
    }
  }
  return bestFuture?.raw ?? bestAny?.raw;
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
export const SPEED_TEST_MAX_INTERVAL_SEC = 86400; // 24 hours (aligned with Core)
export const IP_UPDATE_MIN_INTERVAL_SEC = 60;
export const IP_UPDATE_MAX_INTERVAL_SEC = 604800; // 7 days
export const IP_UPDATE_MIN_ATTEMPTS = 1;
export const IP_UPDATE_MAX_ATTEMPTS = 120;
export const IP_UPDATE_MIN_BACKOFF_SEC = 0;
export const IP_UPDATE_MAX_BACKOFF_SEC = 3600;
export const SUBSCRIPTION_MIN_INTERVAL_SEC = 60;
export const SUBSCRIPTION_MAX_INTERVAL_SEC = 2592000; // 30 days (aligned with Core)
export const LOG_MIN_FILE_MB = 1;
export const LOG_MAX_FILE_MB = 100;
export const LOG_MIN_BACKUPS = 1;
export const LOG_MAX_BACKUPS = 20;
export const PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC = 0; // 0 = unlimited
export const PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC = 3600;

/**
 * Parses a strict base-10 integer string without silent truncation or coercion.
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

export function isValidSubscriptionInterval(value: number | null): value is number {
  if (value === null || !Number.isInteger(value)) return false;
  return (
    value === 0 ||
    (value >= SUBSCRIPTION_MIN_INTERVAL_SEC && value <= SUBSCRIPTION_MAX_INTERVAL_SEC)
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

export const DEFAULT_PRIVATE_DOMAINS: readonly string[] = [
  "local",
  "lan",
  "internal",
  "home.arpa",
  "localdomain",
  "corp",
  "intranet",
];
export const DNS_MAX_PRIVATE_DOMAINS = 64;

export const VALID_SNI_MODES = [
  "auto",
  "real",
  "random",
  "empty",
  "fragment",
  "passthrough",
  "ech",
] as const;

export function isValidSniMode(raw: string): boolean {
  return (VALID_SNI_MODES as readonly string[]).includes(raw.trim().toLowerCase());
}

/**
 * Returns true strictly for a valid lowercase DNS label/suffix entry in `dnsServer.privateDomains`
 * aligned with Core's `config.ValidatePrivateDomainSuffix` (1..253 chars, labels 1..63, no wildcards).
 */
export function isValidPrivateDomainSuffix(raw: string): boolean {
  const s = raw.trim().toLowerCase().replace(/\.$/, "");
  if (!s || s.length > 253) return false;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(s)) {
    return false;
  }
  for (const lbl of s.split(".")) {
    if (lbl.length === 0 || lbl.length > 63) return false;
  }
  return true;
}

/**
 * Returns true when `raw` is strictly loopback (`127.0.0.1`, `::1`, or `localhost`) on port 53,
 * required for OS System DNS auto-configuration.
 */
export function isValidSystemDnsListen(raw: string): boolean {
  const trimmed = raw.trim();
  if (!isValidLoopbackListen(trimmed)) return false;
  const port = extractListenPort(trimmed);
  if (port !== 53) return false;
  let host = "";
  if (trimmed.startsWith("[")) {
    host = trimmed.slice(1, trimmed.indexOf("]:")).trim().toLowerCase();
  } else {
    host = trimmed.slice(0, trimmed.lastIndexOf(":")).trim().toLowerCase();
  }
  if (host === "127.0.0.1" || host === "localhost") return true;
  if (host.includes(":")) {
    const groups = parseStrictIPv6(host);
    return Boolean(
      groups &&
        groups[0] === 0 &&
        groups[1] === 0 &&
        groups[2] === 0 &&
        groups[3] === 0 &&
        groups[4] === 0 &&
        groups[5] === 0 &&
        groups[6] === 0 &&
        groups[7] === 1,
    );
  }
  return false;
}

export type AdvancedValidationErrorKey =
  | "settings.validationLogMaxFileMBRange"
  | "settings.validationLogMaxBackupsRange"
  | "settings.validationResponseHeaderTimeoutRange"
  | "settings.validationProxyListen"
  | "settings.validationProxyHttpListen"
  | "settings.validationProxyListenCollision"
  | "settings.validationLoopbackIP"
  | "settings.validationOutboundInterface"
  | "settings.validationDnsServerListen"
  | "settings.validationDnsSystemPort53"
  | "settings.validationDnsPrivateDomainsLimit"
  | "settings.validationDnsPrivateDomainInvalid"
  | "settings.validationCustomFeedUrls";

export function validateAdvancedSettingsDraft(input: {
  logMaxFileMBDraft: string;
  logMaxBackupsDraft: string;
  responseHeaderTimeoutSecDraft: string;
  proxyListen?: string;
  proxyHttpListen?: string;
  loopbackIP?: string;
  outboundInterface?: string;
  dnsServerEnabled: boolean;
  dnsServerListen: string;
  dnsAutoConfigureSystemDns?: boolean;
  dnsAllowPrivateForward?: boolean;
  dnsPrivateDomainsText?: string;
  customFeedUrlsText: string;
}): ValidationOutcome<
  {
    logMaxFileMB: number;
    logMaxBackups: number;
    proxyResponseHeaderTimeoutSec: number;
    proxyListen: string;
    proxyHttpListen: string;
    loopbackIP: string;
    outboundInterface: string;
    dnsServerListen: string;
    dnsAutoConfigureSystemDns: boolean;
    dnsAllowPrivateForward: boolean;
    dnsPrivateDomains: string[];
    customFeedUrls: string[];
  },
  AdvancedValidationErrorKey
> {
  const logMaxFileMB = parseStrictInteger(input.logMaxFileMBDraft);
  if (logMaxFileMB === null || logMaxFileMB < LOG_MIN_FILE_MB || logMaxFileMB > LOG_MAX_FILE_MB) {
    return { ok: false, errorKey: "settings.validationLogMaxFileMBRange" };
  }
  const logMaxBackups = parseStrictInteger(input.logMaxBackupsDraft);
  if (
    logMaxBackups === null ||
    logMaxBackups < LOG_MIN_BACKUPS ||
    logMaxBackups > LOG_MAX_BACKUPS
  ) {
    return { ok: false, errorKey: "settings.validationLogMaxBackupsRange" };
  }
  const proxyResponseHeaderTimeoutSec = parseStrictInteger(input.responseHeaderTimeoutSecDraft);
  if (
    proxyResponseHeaderTimeoutSec === null ||
    proxyResponseHeaderTimeoutSec < PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC ||
    proxyResponseHeaderTimeoutSec > PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC
  ) {
    return { ok: false, errorKey: "settings.validationResponseHeaderTimeoutRange" };
  }
  const proxyListen =
    input.proxyListen === undefined ? "127.0.0.1:443" : input.proxyListen.trim();
  if (!isValidLoopbackListen(proxyListen)) {
    return { ok: false, errorKey: "settings.validationProxyListen" };
  }
  const rawProxyHttpListen =
    input.proxyHttpListen === undefined ? "127.0.0.1:80" : input.proxyHttpListen.trim();
  if (!isValidLoopbackListenOrOff(rawProxyHttpListen)) {
    return { ok: false, errorKey: "settings.validationProxyHttpListen" };
  }
  const proxyHttpListen =
    rawProxyHttpListen.toLowerCase() === "off" ? "off" : rawProxyHttpListen;
  if (doLoopbackListenAddrsCollide(proxyListen, proxyHttpListen)) {
    return { ok: false, errorKey: "settings.validationProxyListenCollision" };
  }
  const loopbackIP = input.loopbackIP === undefined ? "127.0.0.1" : input.loopbackIP.trim();
  if (!isValidLoopbackIP(loopbackIP)) {
    return { ok: false, errorKey: "settings.validationLoopbackIP" };
  }
  const rawOutboundInterface = input.outboundInterface ?? "";
  if (!isValidOutboundInterface(rawOutboundInterface)) {
    return { ok: false, errorKey: "settings.validationOutboundInterface" };
  }
  const outboundInterface = rawOutboundInterface.trim();
  const dnsServerListen = input.dnsServerListen.trim();
  if (input.dnsServerEnabled) {
    if (!isValidLoopbackListen(dnsServerListen)) {
      return { ok: false, errorKey: "settings.validationDnsServerListen" };
    }
  } else if (dnsServerListen && !isValidLoopbackListen(dnsServerListen)) {
    return { ok: false, errorKey: "settings.validationDnsServerListen" };
  }
  const normalizedDnsListen = dnsServerListen || "127.0.0.1:53";
  const dnsAutoConfigureSystemDns = Boolean(input.dnsAutoConfigureSystemDns);
  if (dnsAutoConfigureSystemDns && !isValidSystemDnsListen(normalizedDnsListen)) {
    return { ok: false, errorKey: "settings.validationDnsSystemPort53" };
  }
  const dnsAllowPrivateForward =
    input.dnsAllowPrivateForward === undefined ? true : Boolean(input.dnsAllowPrivateForward);
  const rawPrivateTokens =
    input.dnsPrivateDomainsText === undefined
      ? [...DEFAULT_PRIVATE_DOMAINS]
      : input.dnsPrivateDomainsText
          .split(/[\n,]+/)
          .map((s) => s.trim().toLowerCase().replace(/\.$/, ""))
          .filter(Boolean);
  const dnsPrivateDomains: string[] = [];
  for (const tok of rawPrivateTokens) {
    if (!isValidPrivateDomainSuffix(tok)) {
      return { ok: false, errorKey: "settings.validationDnsPrivateDomainInvalid" };
    }
    if (!dnsPrivateDomains.includes(tok)) {
      dnsPrivateDomains.push(tok);
    }
  }
  if (dnsPrivateDomains.length > DNS_MAX_PRIVATE_DOMAINS) {
    return { ok: false, errorKey: "settings.validationDnsPrivateDomainsLimit" };
  }
  const customFeedUrls = input.customFeedUrlsText
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const url of customFeedUrls) {
    if (!/^https:\/\/\S+$/i.test(url)) {
      return { ok: false, errorKey: "settings.validationCustomFeedUrls" };
    }
  }
  return {
    ok: true,
    values: {
      logMaxFileMB,
      logMaxBackups,
      proxyResponseHeaderTimeoutSec,
      proxyListen,
      proxyHttpListen,
      loopbackIP,
      outboundInterface,
      dnsServerListen: normalizedDnsListen,
      dnsAutoConfigureSystemDns,
      dnsAllowPrivateForward,
      dnsPrivateDomains,
      customFeedUrls,
    },
  };
}
