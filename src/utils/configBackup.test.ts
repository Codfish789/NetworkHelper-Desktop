import { describe, expect, it } from "vitest";
import { DEMO_SNAPSHOT } from "../services/demoData";
import { DEFAULT_DESKTOP_PREFERENCES } from "../types/api";
import {
  buildConfigBackupBundle,
  CONFIG_BACKUP_FORMAT_VERSION,
  extractSafeCoreConfigPatch,
  parseAndValidateConfigBackup,
  stringifyConfigBackupBundle,
} from "./configBackup";

describe("configBackup utilities", () => {
  it("exports a sanitized formatVersion 1 bundle excluding built-in/subscription rules and unsafe proxy fields", () => {
    const snap = structuredClone(DEMO_SNAPSHOT);
    const unexpectedControl = { token: "super-secret-token", listen: "0.0.0.0:9999" };
    snap.config = {
      ...(snap.config ?? {}),
      control: unexpectedControl,
      proxy: {
        sniMode: "passthrough",
        listen: "127.0.0.1:443",
        httpListen: "off",
        nssUser: "local-user",
        nssDataHome: "/tmp/example",
        insecureUpstream: true,
        allowAll: true,
      },
    };
    snap.subscriptions = [{
      id: "example", name: "Feed", enabled: true, autoApply: false, updateIntervalSec: 0,
      url: "https://example.org/rules", cachedCDNCustomIPs: { fastly: ["1.1.1.1"] },
    }];
    snap.rules.push(
      {
        id: "my-custom-rule",
        name: "My Custom",
        group: "Custom",
        enabled: true,
        domains: ["*.example.com", "example.com"],
        sniMode: "passthrough",
        mode: "combined",
        cdnProvider: "cloudflare",
        preferFamily: "ipv4",
        tlsCheck: false,
        customSni: "www.example.com",
        excludeDomains: ["auth.example.com"],
      },
      {
        id: "sub-rule",
        name: "Sub Rule",
        group: "Community",
        enabled: true,
        domains: ["sub.example.org"],
        subscriptionId: "sub-1",
      },
    );

    const bundle = buildConfigBackupBundle({
      snapshot: snap,
      desktopPrefs: { ...DEFAULT_DESKTOP_PREFERENCES, autostart: true },
      appVersion: "1.7.3",
    });

    expect(bundle.formatVersion).toBe(CONFIG_BACKUP_FORMAT_VERSION);
    expect(bundle.appVersion).toBe("1.7.3");
    expect(bundle.desktopPrefs.autostart).toBe(true);
    // Secret control section and unsafe proxy fields must be stripped
    expect(bundle.coreConfig).not.toHaveProperty("control");
    expect(bundle.coreConfig.proxy).not.toHaveProperty("nssUser");
    expect(bundle.coreConfig.proxy).not.toHaveProperty("nssDataHome");
    expect(bundle.subscriptions[0]).toHaveProperty("id", "example");
    expect(bundle.subscriptions[0]).not.toHaveProperty("cachedCDNCustomIPs");
    expect((bundle.coreConfig.proxy as Record<string, unknown>).insecureUpstream).toBeUndefined();
    expect((bundle.coreConfig.proxy as Record<string, unknown>).allowAll).toBeUndefined();
    // Only user custom rules (not built-in, not subscription-owned) are exported
    expect(bundle.customRules.map((r) => r.id)).toContain("my-custom-rule");
    expect(bundle.customRules.map((r) => r.id)).not.toContain("github-core");
    expect(bundle.customRules.map((r) => r.id)).not.toContain("sub-rule");
    expect(bundle.customRules.every((r) => !r.builtin && !r.subscriptionId)).toBe(true);
    const exportedCustom = bundle.customRules.find((r) => r.id === "my-custom-rule");
    expect(exportedCustom).toMatchObject({
      sniMode: "passthrough",
      mode: "combined",
      cdnProvider: "cloudflare",
      preferFamily: "ipv4",
      tlsCheck: false,
      customSni: "www.example.com",
      excludeDomains: ["auth.example.com"],
    });
  });

  it("extracts only allowlisted safe Core config fields and rejects invalid or dangerous values", () => {
    const patch = extractSafeCoreConfigPatch({
      language: "ja-JP",
      modes: { hostsOptimize: true, sniGuard: true },
      hosts: { mode: "loopback", loopbackIP: "127.0.0.2" },
      proxy: {
        sniMode: "passthrough",
        listen: "127.0.0.1:8443",
        httpListen: "off",
        responseHeaderTimeoutSec: 30,
        insecureUpstream: true,
        allowAll: true,
      },
      probe: {
        preferFamily: "ipv4",
        cloudflareCustomIPs: ["1.1.1.1", "127.0.0.1", "bad-ip"],
      },
      control: { token: "injected" },
    });

    expect(patch).toEqual({
      language: "ja-JP",
      hostsOptimize: true,
      sniGuard: true,
      hostsMode: "loopback",
      loopbackIP: "127.0.0.2",
      proxySniMode: "passthrough",
      proxyListen: "127.0.0.1:8443",
      proxyHttpListen: "off",
      proxyResponseHeaderTimeoutSec: 30,
      preferFamily: "ipv4",
    });
    // Core replaces IP lists wholesale. A partially invalid list is skipped.
    expect(patch).not.toHaveProperty("cloudflareCustomIPs");
    expect(extractSafeCoreConfigPatch({ probe: { cloudflareCustomIPs: ["1.1.1.1"] } }))
      .toEqual({ cloudflareCustomIPs: ["1.1.1.1"] });
    expect(patch).not.toHaveProperty("insecureUpstream");
    expect(patch).not.toHaveProperty("allowAll");
    expect(patch).not.toHaveProperty("control");
  });

  it("parses valid backup JSON and rejects invalid JSON, formatVersion, rules, and subscriptions", () => {
    const valid = parseAndValidateConfigBackup(
      JSON.stringify({
        formatVersion: 1,
        exportedAt: "2026-12-22T00:00:00Z",
        desktopPrefs: { autostart: true, closeToTray: false, logLevel: "debug" },
        coreConfig: {
          modes: { hostsOptimize: true, sniGuard: true },
          proxy: { sniMode: "passthrough" },
        },
        customRules: [
          {
            id: "custom-1",
            name: "Custom One",
            group: "Custom",
            enabled: true,
            domains: ["*.example.com"],
            sniMode: "passthrough",
          },
        ],
        subscriptions: [
          {
            id: "sub-1",
            name: "Community",
            url: "https://example.com/rules.yaml",
            enabled: true,
            updateIntervalSec: 3600,
            autoApply: false,
          },
        ],
      }),
    );

    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.data.coreConfigPatch).toEqual({
        hostsOptimize: true,
        sniGuard: true,
        proxySniMode: "passthrough",
      });
      expect(valid.data.customRules).toHaveLength(1);
      expect(valid.data.subscriptions).toHaveLength(1);
      expect(valid.data.desktopPrefs?.autostart).toBe(true);
      expect(valid.data.desktopPrefs?.logLevel).toBe("debug");
    }

    expect(parseAndValidateConfigBackup("not json").ok).toBe(false);
    expect(parseAndValidateConfigBackup(JSON.stringify({ formatVersion: 99 })).ok).toBe(false);
    expect(
      parseAndValidateConfigBackup(
        JSON.stringify({
          formatVersion: 1,
          customRules: [{ id: "bad", name: "Bad", domains: ["*.com"] }],
        }),
      ).ok,
    ).toBe(false);
    expect(
      parseAndValidateConfigBackup(
        JSON.stringify({
          formatVersion: 1,
          subscriptions: [{ id: "bad", name: "HTTP", url: "http://insecure.example/rules.yaml" }],
        }),
      ).ok,
    ).toBe(false);
  });

  it("round-trips Phase-5 outboundInterface and customPresets and strips invalid outboundInterface", () => {
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.config = { ...(snap.config ?? {}), outboundInterface: "Ethernet" };
    const bundle = buildConfigBackupBundle({
      snapshot: snap,
      desktopPrefs: {
        ...DEFAULT_DESKTOP_PREFERENCES,
        customPresets: [{ id: "work-dev", name: "Work & Dev", groups: ["Developer", "AI"] }],
      },
      appVersion: "1.10.0",
    });

    expect(bundle.coreConfig.outboundInterface).toBe("Ethernet");
    expect(bundle.desktopPrefs).not.toHaveProperty("customPresets");
    expect(bundle.customPresets).toEqual([
      { id: "work-dev", name: "Work & Dev", groups: ["Developer", "AI"] },
    ]);

    const parsed = parseAndValidateConfigBackup(JSON.stringify(bundle));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.coreConfigPatch.outboundInterface).toBe("Ethernet");
      expect(parsed.data.customPresets).toEqual([
        { id: "work-dev", name: "Work & Dev", groups: ["Developer", "AI"] },
      ]);
    }

    const stripped = extractSafeCoreConfigPatch({ outboundInterface: "bad/iface" });
    expect(stripped.outboundInterface).toBeUndefined();
    const old = parseAndValidateConfigBackup(JSON.stringify({
      formatVersion: 1, desktopPrefs: { customPresets: bundle.customPresets },
    }));
    if (!old.ok) throw new Error(old.error);
    expect(old.data.customPresets).toEqual(bundle.customPresets);
    expect(old.data.desktopPrefs?.customPresets).toEqual(bundle.customPresets);
  });
});

describe("portable backup v1", () => {
  const rule = {
    id: "one", name: "One", enabled: true, group: "Development",
    domains: ["re:(?i)^abc\\.audit\\.test$", "re:^cdn-[0-9]{1,3}\\.audit\\.test$"],
    excludeDomains: ["re:^cdn-\\D+\\.audit\\.test$"],
    tlsCheck: false,
  };
  const preset = { id: "only", name: "Only this one", groups: [], ruleIds: ["one"] };
  const config = {
    hosts: { dualStackLoopback: true },
    proxy: { forwardListen: "127.0.0.1:10790", extraPorts: [8443], blockQuic: true },
    outboundInterface: "Ethernet",
    speed: { seconds: 8 }, score: { speedWeight: 0.5 }, probe: { samples: 2 },
  };
  const expected = {
    hosts: { dualStackLoopback: true }, proxyForwardListen: "127.0.0.1:10790",
    proxyExtraPorts: [8443], proxyBlockQuic: true, outboundInterface: "Ethernet",
    speed: { seconds: 8 }, score: { speedWeight: 0.5 }, probe: { samples: 2 },
  };

  it.each([
    { schemaVersion: 1, config, rules: [rule], customPresets: [preset] },
    { formatVersion: 1, source: "webui", coreConfig: config, customRules: [rule], customPresets: [preset] },
  ])("accepts both generations of WebUI backups without resetting Desktop preferences", (data) => {
    const parsed = parseAndValidateConfigBackup(JSON.stringify(data));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.coreConfigPatch).toMatchObject(expected);
    expect(parsed.data.desktopPrefs).toBeNull();
    expect(parsed.data.customRules).toEqual([rule]);
    expect(parsed.data.customPresets).toEqual([preset]);
  });

  it("exports only writable settings and round-trips disabled switches and empty lists", () => {
    const bundle = buildConfigBackupBundle({
      snapshot: {
        ...DEMO_SNAPSHOT, rules: [rule], subscriptions: [],
        config: { ...config, hosts: {}, proxy: { secret: "do-not-copy" }, outboundInterface: "" },
      },
      desktopPrefs: { ...DEFAULT_DESKTOP_PREFERENCES, customPresets: [preset] },
    });
    expect(bundle.source).toBe("desktop");
    expect(bundle.customPresets).toEqual([preset]);
    expect(JSON.stringify(bundle)).not.toContain("do-not-copy");
    const parsed = parseAndValidateConfigBackup(JSON.stringify(bundle));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.coreConfigPatch).toMatchObject({
      proxyForwardListen: "", proxyExtraPorts: [], proxyBlockQuic: false,
      hosts: { dualStackLoopback: false }, outboundInterface: "",
    });
    expect(parsed.data.customRules).toEqual([rule]);
  });

  it("excludes protected IDs, redaction placeholders and secret-bearing subscription URLs", () => {
    const parsed = parseAndValidateConfigBackup(JSON.stringify({
      formatVersion: 1, source: "webui",
      coreConfig: { proxy: { allowAll: true }, ipAutoUpdate: { customFeedUrls: ["https://a.test/?redacted"] } },
      customRules: [rule, { ...rule, id: "sub" }, { ...rule, id: "redacted", probeUrl: "[REDACTED]" }],
      subscriptions: [{ id: "feed", name: "Feed", url: "https://feeds.test/x?token=secret" }],
    }), { config: {}, rules: [{ ...rule, builtin: true }, { ...rule, id: "sub", subscriptionId: "feed" }] });
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.coreConfigPatch).toEqual({});
    expect(parsed.data.customRules).toEqual([]);
    expect(parsed.data.subscriptions).toEqual([]);
    expect(parsed.data.skipped).toBe(6);
  });

  it("rejects broken selections, unknown producers and partial exclusions", () => {
    for (const bad of [
      { formatVersion: 1 },
      { formatVersion: 1, source: "unknown", customRules: [] },
      { formatVersion: 1, customRules: [{ ...rule, excludeDomains: ["re:[unclosed"] }] },
      { formatVersion: 1, customRules: [{ ...rule, group: " * " }] },
      { formatVersion: 1, customRules: [{ ...rule, tlsCheck: "false" }] },
      { formatVersion: 1, customRules: [{ ...rule, port: 100000 }] },
      { formatVersion: 1, subscriptions: [{ id: "one", name: "Feed", url: "https://a.test/list", autoApply: "false" }] },
      { formatVersion: 1, customPresets: [{ ...preset, ruleIds: "oops" }] },
    ]) expect(parseAndValidateConfigBackup(JSON.stringify(bad)).ok).toBe(false);
  });

  it("omits invalid collections as a whole and counts every rejected field", () => {
    const parsed = parseAndValidateConfigBackup(JSON.stringify({
      formatVersion: 1, source: "webui",
      coreConfig: {
        proxy: { extraPorts: [8443, 0], blockQuic: false },
        dnsServer: { privateDomains: ["bad suffix"] },
        ipAutoUpdate: { customFeedUrls: ["not a URL"] },
        resolvers: [{ type: "doh", address: "https://example.test", token: "do-not-copy" }],
        probe: {
          samples: 2, cloudflareCustomIPs: ["1.1.1.1", "bad"],
          cdnCustomIPs: { cloudflare: ["1.1.1.1"] },
          cdnSources: { fastly: "https://source.test", other: "https://source.test/?key=secret" },
        },
      },
    }));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.skipped).toBe(7);
    expect(parsed.data.coreConfigPatch).toEqual({ proxyBlockQuic: false, probe: { samples: 2 } });
  });

  it("restores omitted empty collections and builtin mode without replaying unchanged nested fields", () => {
    const bundle = buildConfigBackupBundle({
      desktopPrefs: DEFAULT_DESKTOP_PREFERENCES,
      snapshot: {
        ...DEMO_SNAPSHOT, rules: [], subscriptions: [],
        config: {
          probe: { cloudflareSource: "builtin", samples: 2 },
          ipAutoUpdate: { enabled: true }, dnsServer: { enabled: false },
        },
      },
    });
    const parsed = parseAndValidateConfigBackup(stringifyConfigBackupBundle(bundle), {
      rules: [],
      config: {
        probe: { samples: 2, cdnCustomIPs: { "test-cdn": ["1.1.1.1"] } },
        ipAutoUpdate: { enabled: true, customFeedUrls: ["https://example.test"] },
        dnsServer: { enabled: false, privateDomains: ["old.test"] },
      },
    });
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.skipped).toBe(0);
    expect(parsed.data.coreConfigPatch).toMatchObject({
      cloudflareCustomIPs: [], cdnCustomIPs: {}, cdnSources: {},
    });
    expect(parsed.data.coreConfigPatch.probe).toEqual({ cloudflareSource: "builtin" });
    expect(parsed.data.coreConfigPatch.ipAutoUpdate).toEqual({ customFeedUrls: [] });
    expect(parsed.data.coreConfigPatch.dnsServer).toEqual({ privateDomains: [] });
  });

  it("keeps the legacy Cloudflare-only list in sync with the multi-provider map", () => {
    const bundle = buildConfigBackupBundle({
      desktopPrefs: DEFAULT_DESKTOP_PREFERENCES,
      snapshot: {
        ...DEMO_SNAPSHOT, rules: [], subscriptions: [],
        config: { probe: { cloudflareCustomIPs: ["1.1.1.1"] } },
      },
    });
    const parsed = parseAndValidateConfigBackup(stringifyConfigBackupBundle(bundle));
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.coreConfigPatch).toMatchObject({
      cloudflareCustomIPs: ["1.1.1.1"],
      cdnCustomIPs: { cloudflare: ["1.1.1.1"] },
    });
  });

  it("does not lose an unchanged Cloudflare list when only the provider map needs a patch", () => {
    const next = { cloudflareCustomIPs: ["1.1.1.1"], cdnCustomIPs: { fastly: ["8.8.8.8"] } };
    const patch = extractSafeCoreConfigPatch({ probe: next }, {
      probe: { cloudflareCustomIPs: ["1.1.1.1"], cdnCustomIPs: { cloudflare: ["1.1.1.1"] } },
    });
    expect(patch).toEqual({ cdnCustomIPs: { cloudflare: ["1.1.1.1"], fastly: ["8.8.8.8"] } });
    expect(next.cdnCustomIPs).not.toHaveProperty("cloudflare");
  });

  it("skips disagreeing Cloudflare aliases and colliding forward listeners while preserving other edits", () => {
    const stats = { skipped: 0 };
    const patch = extractSafeCoreConfigPatch({
      probe: { cloudflareCustomIPs: ["1.1.1.1"], cdnCustomIPs: { cloudflare: ["8.8.8.8"] } },
      proxy: {
        listen: "127.0.0.1:443", forwardListen: "127.0.0.1:443", extraPorts: [443], blockQuic: false,
      },
    }, undefined, stats);
    expect(stats.skipped).toBe(4);
    expect(patch).toEqual({ proxyListen: "127.0.0.1:443", proxyBlockQuic: false });
  });

  it("removes credential-bearing settings on export and preserves complete public provider entries", () => {
    const bundle = buildConfigBackupBundle({
      desktopPrefs: DEFAULT_DESKTOP_PREFERENCES,
      snapshot: {
        ...DEMO_SNAPSHOT, rules: [], subscriptions: [],
        config: {
          resolvers: [{ type: "doh", address: "https://resolver.test", token: "secret" }],
          ipAutoUpdate: { customFeedUrls: ["https://user:secret@sample.test"] },
          probe: {
            cdnSources: { fastly: "https://sample.test/list?api_key=secret" },
            cdnCustomIPs: { cloudflare: ["1.1.1.1"], "my-cdn": ["8.8.8.0/24"] },
          },
        },
      },
    });
    const serialized = stringifyConfigBackupBundle(bundle);
    expect(serialized).not.toContain("secret");
    expect(serialized).not.toContain("customFeedUrls");
    const parsed = parseAndValidateConfigBackup(serialized);
    if (!parsed.ok) throw new Error(parsed.error);
    expect(parsed.data.coreConfigPatch).toMatchObject({
      cloudflareCustomIPs: ["1.1.1.1"],
      cdnCustomIPs: { cloudflare: ["1.1.1.1"], "my-cdn": ["8.8.8.0/24"] },
    });
    expect(parsed.data.coreConfigPatch).not.toHaveProperty("cdnSources");
  });

  it("stores presets once and falls back to compact JSON before enforcing the UTF-8 import limit", () => {
    const ruleIds = Array.from({ length: 3000 }, (_, i) => String(i).padStart(64, "a"));
    const customPresets = Array.from({ length: 16 }, (_, i) => ({
      id: "preset-" + i, name: "Preset " + i, groups: [], ruleIds,
    }));
    const bundle = buildConfigBackupBundle({
      desktopPrefs: { ...DEFAULT_DESKTOP_PREFERENCES, customPresets },
      snapshot: { ...DEMO_SNAPSHOT, rules: [], subscriptions: [] },
    });
    expect(bundle.desktopPrefs).not.toHaveProperty("customPresets");
    expect(stringifyConfigBackupBundle(bundle)).toContain("\n");
    // Add enough real rule records to require compact output.
    bundle.customRules = Array.from({ length: 3000 }, (_, i) => ({
      ...rule, id: ruleIds[i], note: "a".repeat(250),
    }));
    expect(JSON.stringify(bundle, null, 2).length).toBeGreaterThan(5 * 1024 * 1024);
    const compact = stringifyConfigBackupBundle(bundle);
    expect(compact).not.toContain("\n");
    const result = parseAndValidateConfigBackup(compact);
    if (!result.ok) throw new Error(result.error);
    expect(result.data.customPresets?.at(-1)?.ruleIds).toHaveLength(3000);
    expect(result.data.customRules).toHaveLength(3000);
    expect(() => stringifyConfigBackupBundle({
      ...bundle, appVersion: "网".repeat(500_000),
    })).toThrow(/5 MiB/);
  });
});

it("retains unspecified desktop preferences in partial older backups", () => {
  const result = parseAndValidateConfigBackup(JSON.stringify({
    formatVersion: 1, desktopPrefs: { logLevel: "debug" },
  }));
  if (!result.ok) throw new Error(result.error);
  expect(result.data.desktopPrefs).toEqual({ logLevel: "debug" });
  expect(result.data.customPresets).toBeUndefined();
  expect(parseAndValidateConfigBackup('{"formatVersion":1,"desktopPrefs":{}}').ok).toBe(false);
});
