import { describe, expect, it } from "vitest";
import { DEMO_SNAPSHOT } from "../services/demoData";
import { DEFAULT_DESKTOP_PREFERENCES } from "../types/api";
import {
  buildConfigBackupBundle,
  CONFIG_BACKUP_FORMAT_VERSION,
  extractSafeCoreConfigPatch,
  parseAndValidateConfigBackup,
} from "./configBackup";

describe("configBackup utilities", () => {
  it("exports a sanitized formatVersion 1 bundle excluding built-in/subscription rules and unsafe proxy fields", () => {
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.config = {
      ...(snap.config ?? {}),
      control: { token: "super-secret-token", listen: "0.0.0.0:9999" },
      proxy: {
        sniMode: "passthrough",
        listen: "127.0.0.1:443",
        httpListen: "off",
        insecureUpstream: true,
        allowAll: true,
      },
    };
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
      cloudflareCustomIPs: ["1.1.1.1"],
    });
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
    expect(bundle.desktopPrefs.customPresets).toEqual([
      { id: "work-dev", name: "Work & Dev", groups: ["Developer", "AI"] },
    ]);

    const parsed = parseAndValidateConfigBackup(JSON.stringify(bundle));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.data.coreConfigPatch.outboundInterface).toBe("Ethernet");
      expect(parsed.data.desktopPrefs?.customPresets).toEqual([
        { id: "work-dev", name: "Work & Dev", groups: ["Developer", "AI"] },
      ]);
    }

    const stripped = extractSafeCoreConfigPatch({ outboundInterface: "bad/iface" });
    expect(stripped.outboundInterface).toBeUndefined();
  });
});
