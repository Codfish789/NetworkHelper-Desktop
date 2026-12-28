import type { ConfigPatchRequest, CoreSnapshot } from "../types/api";

export type ForwardPatch = Pick<ConfigPatchRequest,
  "proxyForwardListen" | "proxyExtraPorts" | "proxyBlockQuic"
>;

// Core replaces each CDN map as a unit. Never reconstruct a cleared list from
// runtime status when config is present, even if omitempty dropped the map.
export function configuredProviderIps(snapshot: CoreSnapshot): Record<string, string[]> {
  const probe = snapshot.config?.probe as {
    cdnCustomIPs?: Record<string, string[]>;
    cloudflareCustomIPs?: string[];
  } | undefined;
  const map: Record<string, string[]> = Object.create(null);
  const entries = probe
    ? Object.entries(probe.cdnCustomIPs ?? {})
    : (snapshot.cloudflare.providers ?? []).map((p) => [p.id, p.customIps] as const);
  for (const [id, ips] of entries) {
    if (Array.isArray(ips) && ips.length) map[id] = ips;
  }
  const legacy = probe ? probe.cloudflareCustomIPs : snapshot.cloudflare.customIps;
  if (!map.cloudflare && Array.isArray(legacy) && legacy.length) map.cloudflare = legacy;
  return map;
}

export function configuredProviderSources(snapshot: CoreSnapshot): Record<string, string> {
  const probe = snapshot.config?.probe as { cdnSources?: Record<string, string> } | undefined;
  const map: Record<string, string> = Object.create(null);
  for (const [id, url] of Object.entries(probe?.cdnSources ?? {})) {
    if (typeof url === "string" && url.trim()) map[id] = url.trim();
  }
  return map;
}

export function providerIpPatch(snapshot: CoreSnapshot, id: string, ips: string[]) {
  const cdnCustomIPs = configuredProviderIps(snapshot);
  if (ips.length) cdnCustomIPs[id] = ips;
  else delete cdnCustomIPs[id];
  return id === "cloudflare" ? { cdnCustomIPs, cloudflareCustomIPs: ips } : { cdnCustomIPs };
}

export function providerSourcePatch(snapshot: CoreSnapshot, id: string, url: string) {
  const cdnSources = configuredProviderSources(snapshot);
  if (url.trim()) cdnSources[id] = url.trim();
  else delete cdnSources[id];
  return { cdnSources };
}
