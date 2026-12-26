import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRIVATE_DOMAINS,
  doLoopbackListenAddrsCollide,
  extractHostname,
  extractListenPort,
  formatShortTime,
  formatThroughput,
  isRoutablePublicIP,
  isRoutablePublicIPOrCIDR,
  isValidAlertUrl,
  isValidCustomCdnProviderId,
  isValidExactRuleDomain,
  isValidHostsDomain,
  isValidHostsIP,
  isValidLoopbackIP,
  isValidLoopbackListen,
  isValidLoopbackListenOrOff,
  isValidOutboundInterface,
  isValidPrivateDomainSuffix,
  isValidResolverEntry,
  isValidRuleDomain,
  isValidSniMode,
  isValidSubscriptionInterval,
  isValidSystemDnsListen,
  normalizeRuleDomainInput,
  parseClampedInt,
  parseProxyExtraPorts,
  parseStrictInteger,
  pickEarliestNextTime,
  validateAdvancedSettingsDraft,
  validateIpAutoUpdateDraft,
  validateSchedulerDraft,
  validateSpeedTestDraft,
} from "./validation";

describe("validation helpers", () => {
  it("accepts valid public IPv4 and IPv6 addresses and rejects private/loopback/CIDR/malformed inputs", () => {
    // Valid globally routable IPv4 & IPv6
    expect(isRoutablePublicIP("1.1.1.1")).toBe(true);
    expect(isRoutablePublicIP("104.16.132.229")).toBe(true);
    expect(isRoutablePublicIP("151.101.1.69")).toBe(true);
    expect(isRoutablePublicIP("2606:4700:4700::1111")).toBe(true);
    expect(isRoutablePublicIP("2001:4860:4860::8888")).toBe(true);

    // Invalid syntax, CIDR, ports, hostnames
    expect(isRoutablePublicIP("")).toBe(false);
    expect(isRoutablePublicIP("not-an-ip")).toBe(false);
    expect(isRoutablePublicIP("example.com")).toBe(false);
    expect(isRoutablePublicIP("104.16.132.0/24")).toBe(false);
    expect(isRoutablePublicIP("1.1.1.1:443")).toBe(false);
    expect(isRoutablePublicIP("999.1.1.1")).toBe(false);
    expect(isRoutablePublicIP("01.2.3.4")).toBe(false);
    expect(isRoutablePublicIP("2606:4700::/32")).toBe(false);
    expect(isRoutablePublicIP("fe80::1%eth0")).toBe(false);

    // Non-routable / special-purpose IPv4
    expect(isRoutablePublicIP("0.0.0.0")).toBe(false);
    expect(isRoutablePublicIP("10.0.0.1")).toBe(false);
    expect(isRoutablePublicIP("100.64.0.1")).toBe(false);
    expect(isRoutablePublicIP("127.0.0.1")).toBe(false);
    expect(isRoutablePublicIP("169.254.169.254")).toBe(false);
    expect(isRoutablePublicIP("172.16.0.1")).toBe(false);
    expect(isRoutablePublicIP("192.168.1.1")).toBe(false);
    expect(isRoutablePublicIP("192.0.2.1")).toBe(false);
    expect(isRoutablePublicIP("224.0.0.1")).toBe(false);
    expect(isRoutablePublicIP("255.255.255.255")).toBe(false);

    // Non-routable / special-purpose IPv6
    expect(isRoutablePublicIP("::")).toBe(false);
    expect(isRoutablePublicIP("::1")).toBe(false);
    expect(isRoutablePublicIP("fc00::1")).toBe(false);
    expect(isRoutablePublicIP("fd12:3456:789a::1")).toBe(false);
    expect(isRoutablePublicIP("fe80::1")).toBe(false);
    expect(isRoutablePublicIP("ff02::1")).toBe(false);
    expect(isRoutablePublicIP("2001:db8::1")).toBe(false);
    expect(isRoutablePublicIP("::ffff:127.0.0.1")).toBe(false);
  });

  it("guards Go zero timestamps and invalid dates in formatShortTime", () => {
    expect(formatShortTime(undefined)).toBe("—");
    expect(formatShortTime("")).toBe("—");
    expect(formatShortTime("0001-01-01T00:00:00Z")).toBe("—");
    expect(formatShortTime("not-a-date")).toBe("—");
    expect(formatShortTime("2026-11-27T08:30:00Z")).not.toBe("—");
    expect(formatShortTime("2026-11-27T08:30:00Z", "ja-JP")).not.toBe("—");
    expect(formatShortTime("2026-11-27T08:30:00Z", "zh-CN")).not.toBe("—");
  });

  it("clamps numeric string drafts cleanly on save", () => {
    expect(parseClampedInt("1200", 60, 86400, 1800)).toBe(1200);
    expect(parseClampedInt("10", 60, 86400, 1800)).toBe(60);
    expect(parseClampedInt("999999", 60, 86400, 1800)).toBe(86400);
    expect(parseClampedInt("", 60, 86400, 1800)).toBe(1800);
  });

  it("validates hosts file IPs (including loopback/LAN) and hostnames aligned with Core", () => {
    expect(isValidHostsIP("127.0.0.1")).toBe(true);
    expect(isValidHostsIP("192.168.1.50")).toBe(true);
    expect(isValidHostsIP("140.82.121.4")).toBe(true);
    expect(isValidHostsIP("::1")).toBe(true);
    expect(isValidHostsIP("fe80::1%lo0")).toBe(true);
    expect(isValidHostsIP("not-an-ip")).toBe(false);
    expect(isValidHostsIP("10.0.0.0/24")).toBe(false);

    expect(isValidHostsDomain("localhost")).toBe(true);
    expect(isValidHostsDomain("github.com")).toBe(true);
    expect(isValidHostsDomain("cdn_1.example.com.")).toBe(true);
    expect(isValidHostsDomain("")).toBe(false);
    expect(isValidHostsDomain("https://example.com")).toBe(false);
    expect(isValidHostsDomain("example..com")).toBe(false);
    expect(isValidHostsDomain("bad host")).toBe(false);
  });

  it("formats download throughput in KB/s and MB/s cleanly", () => {
    expect(formatThroughput(undefined)).toBe("—");
    expect(formatThroughput(0)).toBe("—");
    expect(formatThroughput(-10)).toBe("—");
    expect(formatThroughput(742.5)).toBe("743 KB/s");
    expect(formatThroughput(1024)).toBe("1.00 MB/s");
    expect(formatThroughput(12450)).toBe("12.16 MB/s");
  });

  it("strictly validates scheduler intervals without silent clamping or rewriting 0", () => {
    expect(parseStrictInteger("0")).toBe(0);
    expect(parseStrictInteger("604800")).toBe(604800);
    expect(parseStrictInteger("-1")).toBe(-1);
    expect(parseStrictInteger("12.5")).toBeNull();
    expect(parseStrictInteger("10abc")).toBeNull();
    expect(parseStrictInteger("")).toBeNull();

    // 0/600 and 600/0 preserve 0 cleanly
    expect(
      validateSchedulerDraft({ autoStart: true, refreshIntervalDraft: "0", healthCheckDraft: "600" }),
    ).toEqual({ ok: true, values: { autoStart: true, refreshIntervalSec: 0, healthCheckSec: 600 } });
    expect(
      validateSchedulerDraft({ autoStart: true, refreshIntervalDraft: "600", healthCheckDraft: "0" }),
    ).toEqual({ ok: true, values: { autoStart: true, refreshIntervalSec: 600, healthCheckSec: 0 } });

    // Exact 10s and 7-day (604800s) boundaries pass untouched
    expect(
      validateSchedulerDraft({ autoStart: true, refreshIntervalDraft: "10", healthCheckDraft: "604800" }),
    ).toEqual({
      ok: true,
      values: { autoStart: true, refreshIntervalSec: 10, healthCheckSec: 604800 },
    });

    // 0/0 allowed only when autoStart is false
    expect(
      validateSchedulerDraft({ autoStart: false, refreshIntervalDraft: "0", healthCheckDraft: "0" }),
    ).toEqual({ ok: true, values: { autoStart: false, refreshIntervalSec: 0, healthCheckSec: 0 } });
    expect(
      validateSchedulerDraft({ autoStart: true, refreshIntervalDraft: "0", healthCheckDraft: "0" }),
    ).toEqual({ ok: false, errorKey: "settings.validationSchedBothZero" });

    // Invalid intervals rejected without silent clamping
    for (const bad of ["-5", "1", "5", "9", "604801", "700000", "12.5", "abc", ""]) {
      expect(
        validateSchedulerDraft({ autoStart: false, refreshIntervalDraft: bad, healthCheckDraft: "300" }),
      ).toEqual({ ok: false, errorKey: "settings.validationSchedRefreshRange" });
      expect(
        validateSchedulerDraft({ autoStart: false, refreshIntervalDraft: "300", healthCheckDraft: bad }),
      ).toEqual({ ok: false, errorKey: "settings.validationSchedHealthRange" });
    }
  });

  it("strictly validates speed test and IP auto-update bounds matching Core", () => {
    expect(
      validateSpeedTestDraft({ enabled: true, intervalDraft: "60", applyOnSuccess: false }),
    ).toEqual({ ok: true, values: { enabled: true, intervalSec: 60, applyOnSuccess: false } });
    expect(
      validateSpeedTestDraft({ enabled: true, intervalDraft: "86400", applyOnSuccess: true }),
    ).toEqual({ ok: true, values: { enabled: true, intervalSec: 86400, applyOnSuccess: true } });
    for (const bad of ["0", "59", "86401", "604800", "-10", "3.14", ""]) {
      expect(
        validateSpeedTestDraft({ enabled: true, intervalDraft: bad, applyOnSuccess: false }),
      ).toEqual({ ok: false, errorKey: "settings.validationSpeedIntervalRange" });
    }

    // IP Auto-Update boundaries: interval 60..604800, attempts 1..120, backoff 0..3600
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "60",
        attemptsDraft: "1",
        backoffDraft: "0",
        probeOnUpdate: true,
        applyOnUpdate: false,
      }),
    ).toEqual({
      ok: true,
      values: {
        enabled: true,
        intervalSec: 60,
        attemptsPerInterval: 1,
        retryBackoffSec: 0,
        probeOnUpdate: true,
        applyOnUpdate: false,
      },
    });
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "604800",
        attemptsDraft: "120",
        backoffDraft: "3600",
        probeOnUpdate: false,
        applyOnUpdate: true,
      }),
    ).toEqual({
      ok: true,
      values: {
        enabled: true,
        intervalSec: 604800,
        attemptsPerInterval: 120,
        retryBackoffSec: 3600,
        probeOnUpdate: false,
        applyOnUpdate: true,
      },
    });
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "59",
        attemptsDraft: "3",
        backoffDraft: "30",
        probeOnUpdate: true,
        applyOnUpdate: false,
      }),
    ).toEqual({ ok: false, errorKey: "settings.validationIpIntervalRange" });
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "700000",
        attemptsDraft: "3",
        backoffDraft: "30",
        probeOnUpdate: true,
        applyOnUpdate: false,
      }),
    ).toEqual({ ok: false, errorKey: "settings.validationIpIntervalRange" });
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "3600",
        attemptsDraft: "0",
        backoffDraft: "30",
        probeOnUpdate: true,
        applyOnUpdate: false,
      }),
    ).toEqual({ ok: false, errorKey: "settings.validationIpAttemptsRange" });
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "3600",
        attemptsDraft: "121",
        backoffDraft: "30",
        probeOnUpdate: true,
        applyOnUpdate: false,
      }),
    ).toEqual({ ok: false, errorKey: "settings.validationIpAttemptsRange" });
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "3600",
        attemptsDraft: "3",
        backoffDraft: "-1",
        probeOnUpdate: true,
        applyOnUpdate: false,
      }),
    ).toEqual({ ok: false, errorKey: "settings.validationIpBackoffRange" });
    expect(
      validateIpAutoUpdateDraft({
        enabled: true,
        intervalDraft: "3600",
        attemptsDraft: "3",
        backoffDraft: "3601",
        probeOnUpdate: true,
        applyOnUpdate: false,
      }),
    ).toEqual({ ok: false, errorKey: "settings.validationIpBackoffRange" });
  });

  it("validates loopback listen addresses, subscription intervals, advanced settings, and earliest next run", () => {
    expect(isValidLoopbackListen("127.0.0.1:53")).toBe(true);
    expect(isValidLoopbackListen("127.0.0.53:5353")).toBe(true);
    expect(isValidLoopbackListen("[::1]:5353")).toBe(true);
    expect(isValidLoopbackListen("localhost:5353")).toBe(true);
    expect(isValidLoopbackListen("0.0.0.0:53")).toBe(false);
    expect(isValidLoopbackListen("192.168.1.1:53")).toBe(false);
    expect(isValidLoopbackListen("127.0.0.1:0")).toBe(false);
    expect(isValidLoopbackListen("127.0.0.1:70000")).toBe(false);
    expect(isValidLoopbackListen("127.0.0.1")).toBe(false);

    expect(isValidSubscriptionInterval(0)).toBe(true);
    expect(isValidSubscriptionInterval(60)).toBe(true);
    expect(isValidSubscriptionInterval(2592000)).toBe(true);
    expect(isValidSubscriptionInterval(59)).toBe(false);
    expect(isValidSubscriptionInterval(2592001)).toBe(false);
    expect(isValidSubscriptionInterval(-1)).toBe(false);
    expect(isValidSubscriptionInterval(null)).toBe(false);

    const validAdv = {
      logMaxFileMBDraft: "10",
      logMaxBackupsDraft: "5",
      responseHeaderTimeoutSecDraft: "120",
      proxyListen: "127.0.0.1:443",
      proxyHttpListen: "127.0.0.1:80",
      loopbackIP: "127.0.0.1",
      dnsServerEnabled: true,
      dnsServerListen: "127.0.0.1:5353",
      customFeedUrlsText: "https://example.com/ips.txt\nhttps://cdn.example.org/v4.txt",
    };
    expect(validateAdvancedSettingsDraft(validAdv)).toEqual({
      ok: true,
      values: {
        outboundInterface: "",
        logMaxFileMB: 10,
        logMaxBackups: 5,
        proxyResponseHeaderTimeoutSec: 120,
        proxyListen: "127.0.0.1:443",
        proxyHttpListen: "127.0.0.1:80",
        loopbackIP: "127.0.0.1",
        dnsServerListen: "127.0.0.1:5353",
        dnsAutoConfigureSystemDns: false,
        dnsAllowPrivateForward: true,
        dnsPrivateDomains: [...DEFAULT_PRIVATE_DOMAINS],
        customFeedUrls: ["https://example.com/ips.txt", "https://cdn.example.org/v4.txt"],
      },
    });
    // proxyHttpListen accepts "off" (case-insensitive normalized to "off") and IPv6 loopback values pass
    expect(
      validateAdvancedSettingsDraft({
        ...validAdv,
        proxyListen: "[::1]:8443",
        proxyHttpListen: "OFF",
        loopbackIP: "::1",
      }),
    ).toEqual({
      ok: true,
      values: {
        outboundInterface: "",
        logMaxFileMB: 10,
        logMaxBackups: 5,
        proxyResponseHeaderTimeoutSec: 120,
        proxyListen: "[::1]:8443",
        proxyHttpListen: "off",
        loopbackIP: "::1",
        dnsServerListen: "127.0.0.1:5353",
        dnsAutoConfigureSystemDns: false,
        dnsAllowPrivateForward: true,
        dnsPrivateDomains: [...DEFAULT_PRIVATE_DOMAINS],
        customFeedUrls: ["https://example.com/ips.txt", "https://cdn.example.org/v4.txt"],
      },
    });
    expect(validateAdvancedSettingsDraft({ ...validAdv, logMaxFileMBDraft: "0" })).toEqual({
      ok: false,
      errorKey: "settings.validationLogMaxFileMBRange",
    });
    expect(validateAdvancedSettingsDraft({ ...validAdv, logMaxFileMBDraft: "101" })).toEqual({
      ok: false,
      errorKey: "settings.validationLogMaxFileMBRange",
    });
    expect(validateAdvancedSettingsDraft({ ...validAdv, logMaxBackupsDraft: "21" })).toEqual({
      ok: false,
      errorKey: "settings.validationLogMaxBackupsRange",
    });
    expect(
      validateAdvancedSettingsDraft({ ...validAdv, responseHeaderTimeoutSecDraft: "3601" }),
    ).toEqual({ ok: false, errorKey: "settings.validationResponseHeaderTimeoutRange" });
    // Strict loopback checks reject non-loopback proxyListen, proxyHttpListen, and loopbackIP
    for (const badListen of ["0.0.0.0:443", "192.168.1.10:443", "off", "127.0.0.1", ""]) {
      expect(validateAdvancedSettingsDraft({ ...validAdv, proxyListen: badListen })).toEqual({
        ok: false,
        errorKey: "settings.validationProxyListen",
      });
    }
    for (const badHttpListen of ["0.0.0.0:80", "10.0.0.1:8080", "127.0.0.1:0", ""]) {
      expect(
        validateAdvancedSettingsDraft({ ...validAdv, proxyHttpListen: badHttpListen }),
      ).toEqual({
        ok: false,
        errorKey: "settings.validationProxyHttpListen",
      });
    }
    expect(
      validateAdvancedSettingsDraft({
        ...validAdv,
        proxyListen: "127.0.0.1:8443",
        proxyHttpListen: "127.0.0.1:8443",
      }),
    ).toEqual({
      ok: false,
      errorKey: "settings.validationProxyListenCollision",
    });
    for (const badLoopback of ["0.0.0.0", "192.168.1.1", "1.1.1.1", "localhost", "127.0.0.1:443", "127.0.0.0/8", "::", "fe80::1", ""]) {
      expect(validateAdvancedSettingsDraft({ ...validAdv, loopbackIP: badLoopback })).toEqual({
        ok: false,
        errorKey: "settings.validationLoopbackIP",
      });
    }
    expect(isValidLoopbackIP("127.0.0.1")).toBe(true);
    expect(isValidLoopbackIP("127.0.0.53")).toBe(true);
    expect(isValidLoopbackIP("::1")).toBe(true);
    expect(isValidLoopbackIP("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isValidLoopbackIP("192.168.1.1")).toBe(false);
    expect(isValidLoopbackIP("localhost")).toBe(false);
    expect(isValidLoopbackListenOrOff("off")).toBe(true);
    expect(isValidLoopbackListenOrOff("OFF")).toBe(true);
    expect(isValidLoopbackListenOrOff("127.0.0.1:8080")).toBe(true);
    expect(isValidLoopbackListenOrOff("0.0.0.0:8080")).toBe(false);
    expect(doLoopbackListenAddrsCollide("[::1]:443", "[0:0:0:0:0:0:0:1]:443")).toBe(true);
    expect(doLoopbackListenAddrsCollide("127.0.0.1:443", "off")).toBe(false);
    expect(validateAdvancedSettingsDraft({ ...validAdv, dnsServerListen: "0.0.0.0:53" })).toEqual({
      ok: false,
      errorKey: "settings.validationDnsServerListen",
    });
    expect(
      validateAdvancedSettingsDraft({ ...validAdv, customFeedUrlsText: "http://insecure.example/ips" }),
    ).toEqual({ ok: false, errorKey: "settings.validationCustomFeedUrls" });

    expect(
      pickEarliestNextTime([
        { running: true, nextAt: undefined },
        { running: true, nextAt: "0001-01-01T00:00:00Z" },
        { running: false, nextAt: "2099-01-01T00:00:00Z" },
        { running: true, nextAt: "2099-01-02T00:00:00Z" },
        { running: true, nextAt: "2099-01-01T12:00:00Z" },
      ]),
    ).toBe("2099-01-01T12:00:00Z");
    expect(
      pickEarliestNextTime([
        { running: false, nextAt: "2099-01-01T00:00:00Z" },
        { running: true, nextAt: "not-a-date" },
      ]),
    ).toBeUndefined();
  });

  it("extracts hostnames from URLs and validates controlled rule wildcards while keeping hosts exact-only", () => {
    expect(extractHostname("https://GitHub.com/Codfish789/NetworkHelper?tab=1#top")).toBe(
      "github.com",
    );
    expect(extractHostname("http://api.example.com:8443/v1/test")).toBe("api.example.com");
    expect(extractHostname("github.com/foo/bar")).toBe("github.com");
    expect(extractHostname("cdn.example.com:443")).toBe("cdn.example.com");
    expect(extractHostname("*.GitHub.com")).toBe("*.github.com");
    expect(extractHostname("  ")).toBe("");

    // Exact rule domains
    expect(isValidExactRuleDomain("github.com")).toBe(true);
    expect(isValidExactRuleDomain("sub.api.example.co.uk")).toBe(true);
    expect(isValidExactRuleDomain("*.example.com")).toBe(false);
    expect(isValidExactRuleDomain("localhost")).toBe(false);
    expect(isValidExactRuleDomain("app.localhost")).toBe(false);
    expect(isValidExactRuleDomain("printer.local")).toBe(false);
    expect(isValidExactRuleDomain("140.82.121.4")).toBe(false);
    expect(isValidExactRuleDomain("0x7f.0.0.1")).toBe(false);

    // Controlled wildcard & glob rule domains (Core Phase 5)
    expect(isValidRuleDomain("github.com")).toBe(true);
    expect(isValidRuleDomain("*.example.com")).toBe(true);
    expect(isValidRuleDomain("*.sub.example.co.uk")).toBe(true);
    expect(isValidRuleDomain("*.*.example.com")).toBe(true);
    expect(isValidRuleDomain("a.*.example.com")).toBe(true);
    expect(isValidRuleDomain("cdn-*.example.com")).toBe(true);
    expect(isValidRuleDomain("s*.steamstatic.com")).toBe(true);
    expect(isValidRuleDomain("*")).toBe(false);
    expect(isValidRuleDomain("*.com")).toBe(false);
    expect(isValidRuleDomain("cdn-*.com")).toBe(false);
    expect(isValidRuleDomain("**")).toBe(false);
    expect(isValidRuleDomain("cdn-**.example.com")).toBe(false);
    expect(isValidRuleDomain("a*-b*-c*-d*.example.com")).toBe(false);
    expect(isValidRuleDomain("*.localhost")).toBe(false);
    expect(isValidRuleDomain("*.1.1.1")).toBe(false);

    // Manual /etc/hosts domain validation strictly rejects wildcards
    expect(isValidHostsDomain("*.example.com")).toBe(false);
    expect(isValidHostsDomain("github.com")).toBe(true);
  });

  it("validates Phase-3 custom CDN provider IDs, CIDR entries, extra loopback ports, alert URLs, and resolvers", () => {
    expect(isValidCustomCdnProviderId("my-cdn")).toBe(true);
    expect(isValidCustomCdnProviderId("edge01")).toBe(true);
    expect(isValidCustomCdnProviderId("a")).toBe(false);
    expect(isValidCustomCdnProviderId("-bad")).toBe(false);
    expect(isValidCustomCdnProviderId("UpperCase")).toBe(false);
    expect(isValidCustomCdnProviderId("bad_id")).toBe(false);

    expect(isRoutablePublicIPOrCIDR("1.1.1.1")).toBe(true);
    expect(isRoutablePublicIPOrCIDR("104.16.0.0/16")).toBe(true);
    expect(isRoutablePublicIPOrCIDR("2606:4700::/32")).toBe(true);
    expect(isRoutablePublicIPOrCIDR("10.0.0.0/8")).toBe(false);
    expect(isRoutablePublicIPOrCIDR("127.0.0.0/8")).toBe(false);
    expect(isRoutablePublicIPOrCIDR("1.1.1.1/99")).toBe(false);

    expect(extractListenPort("127.0.0.1:443")).toBe(443);
    expect(extractListenPort("[::1]:8443")).toBe(8443);
    expect(extractListenPort("off")).toBeNull();

    expect(parseProxyExtraPorts("", [443, 80])).toEqual({ ok: true, ports: [] });
    expect(parseProxyExtraPorts("8443, 8888", [443, 80])).toEqual({
      ok: true,
      ports: [8443, 8888],
    });
    expect(parseProxyExtraPorts("8443, 8443", [443, 80])).toEqual({
      ok: false,
      errorKey: "proxy.extraPortsCollision",
    });
    expect(parseProxyExtraPorts("443", [443, 80])).toEqual({
      ok: false,
      errorKey: "proxy.extraPortsCollision",
    });
    expect(parseProxyExtraPorts("70000", [443])).toEqual({
      ok: false,
      errorKey: "proxy.extraPortsInvalid",
    });
    expect(parseProxyExtraPorts("8001,8002,8003,8004,8005,8006,8007,8008,8009", [])).toEqual({
      ok: false,
      errorKey: "proxy.extraPortsLimit",
    });

    expect(isValidAlertUrl("")).toBe(true);
    expect(isValidAlertUrl("https://hooks.example.com/notify")).toBe(true);
    expect(isValidAlertUrl("http://127.0.0.1:8080/hook")).toBe(true);
    expect(isValidAlertUrl("http://hooks.example.com/insecure")).toBe(false);
    expect(isValidAlertUrl("ftp://hooks.example.com")).toBe(false);

    expect(
      isValidResolverEntry({ type: "doh", address: "https://1.1.1.1/dns-query" }),
    ).toBe(true);
    expect(
      isValidResolverEntry({ type: "doh", address: "http://1.1.1.1/dns-query" }),
    ).toBe(false);
    expect(
      isValidResolverEntry({
        type: "dot",
        address: "1.1.1.1:853",
        serverName: "cloudflare-dns.com",
      }),
    ).toBe(true);
    expect(isValidResolverEntry({ type: "udp", address: "8.8.8.8:53" })).toBe(true);
    expect(isValidResolverEntry({ type: "udp", address: "8.8.8.8:99999" })).toBe(false);
    expect(isValidResolverEntry({ type: "udp", address: "192.168.1.1:53" })).toBe(false);
  });

  it("validates Phase-4 ECH SNI mode, loopback port 53 System DNS listen, and private/LAN domain suffixes", () => {
    expect(isValidSniMode("ech")).toBe(true);
    expect(isValidSniMode("ECH")).toBe(true);
    expect(isValidSniMode("passthrough")).toBe(true);
    expect(isValidSniMode("unknown-mode")).toBe(false);

    expect(isValidSystemDnsListen("127.0.0.1:53")).toBe(true);
    expect(isValidSystemDnsListen("[::1]:53")).toBe(true);
    expect(isValidSystemDnsListen("localhost:53")).toBe(true);
    expect(isValidSystemDnsListen("127.0.0.1:5353")).toBe(false);
    expect(isValidSystemDnsListen("0.0.0.0:53")).toBe(false);
    expect(isValidSystemDnsListen("192.168.1.10:53")).toBe(false);
    expect(isValidSystemDnsListen("127.0.0.53:53")).toBe(false);

    expect(isValidPrivateDomainSuffix("local")).toBe(true);
    expect(isValidPrivateDomainSuffix("home.arpa")).toBe(true);
    expect(isValidPrivateDomainSuffix("corp.internal.")).toBe(true);
    expect(isValidPrivateDomainSuffix("*.local")).toBe(false);
    expect(isValidPrivateDomainSuffix("-bad")).toBe(false);
    expect(isValidPrivateDomainSuffix("bad host")).toBe(false);

    const baseDraft = {
      logMaxFileMBDraft: "10",
      logMaxBackupsDraft: "5",
      responseHeaderTimeoutSecDraft: "120",
      proxyListen: "127.0.0.1:443",
      proxyHttpListen: "127.0.0.1:80",
      loopbackIP: "127.0.0.1",
      dnsServerEnabled: true,
      dnsServerListen: "127.0.0.1:53",
      dnsAutoConfigureSystemDns: true,
      dnsAllowPrivateForward: true,
      dnsPrivateDomainsText: "local, corp.internal\nhome.arpa\nlocal",
      customFeedUrlsText: "",
    };

    const ok = validateAdvancedSettingsDraft(baseDraft);
    expect(ok).toEqual({
      ok: true,
      values: expect.objectContaining({
        dnsServerListen: "127.0.0.1:53",
        dnsAutoConfigureSystemDns: true,
        dnsAllowPrivateForward: true,
        dnsPrivateDomains: ["local", "corp.internal", "home.arpa"],
      }),
    });

    expect(
      validateAdvancedSettingsDraft({ ...baseDraft, dnsServerListen: "127.0.0.1:5353" }),
    ).toEqual({
      ok: false,
      errorKey: "settings.validationDnsSystemPort53",
    });

    expect(
      validateAdvancedSettingsDraft({ ...baseDraft, dnsPrivateDomainsText: "*.lan" }),
    ).toEqual({
      ok: false,
      errorKey: "settings.validationDnsPrivateDomainInvalid",
    });

    const tooMany = Array.from({ length: 65 }, (_, i) => `lan${i}.internal`).join("\n");
    expect(
      validateAdvancedSettingsDraft({ ...baseDraft, dnsPrivateDomainsText: tooMany }),
    ).toEqual({
      ok: false,
      errorKey: "settings.validationDnsPrivateDomainsLimit",
    });
  });

  it("validates Phase-5 flexible domain patterns (mid-label globs, controlled re: regex) and outboundInterface names", () => {
    expect(normalizeRuleDomainInput("  RE:^Edge-[0-9]+\\.example\\.com$ ")).toBe(
      "re:^Edge-[0-9]+\\.example\\.com$",
    );
    expect(extractHostname("re:^cdn-[0-9]+\\.example\\.com$")).toBe(
      "re:^cdn-[0-9]+\\.example\\.com$",
    );
    expect(extractHostname("CDN-*.Example.com")).toBe("cdn-*.example.com");

    // Valid globs & regexes
    expect(isValidRuleDomain("cdn-*.example.com")).toBe(true);
    expect(isValidRuleDomain("s*.steamstatic.com")).toBe(true);
    expect(isValidRuleDomain("a-*-b-*.example.com")).toBe(true);
    expect(isValidRuleDomain("re:^cdn-[0-9]+\\.example\\.com$")).toBe(true);
    expect(isValidRuleDomain("re:^s[0-9]+\\.steamstatic\\.com$")).toBe(true);

    // Rejected catch-alls, malformed regex, excessive length, and invalid globs
    expect(isValidRuleDomain("re:")).toBe(false);
    expect(isValidRuleDomain("re:.*")).toBe(false);
    expect(isValidRuleDomain("re:.+")).toBe(false);
    expect(isValidRuleDomain("re:[unclosed")).toBe(false);
    expect(isValidRuleDomain(`re:${"a".repeat(129)}`)).toBe(false);
    expect(isValidRuleDomain("a-*-b-*-c-*-d-*.example.com")).toBe(false);
    expect(isValidRuleDomain("cdn-**.example.com")).toBe(false);

    // Outbound interface validation (Core Phase-5 netguard/ifacebind.go parity)
    expect(isValidOutboundInterface("")).toBe(true);
    expect(isValidOutboundInterface("Ethernet")).toBe(true);
    expect(isValidOutboundInterface("Wi-Fi 2")).toBe(true);
    expect(isValidOutboundInterface("en0")).toBe(true);
    expect(isValidOutboundInterface("a".repeat(64))).toBe(true);
    expect(isValidOutboundInterface("a".repeat(65))).toBe(false);
    expect(isValidOutboundInterface("eth/0")).toBe(false);
    expect(isValidOutboundInterface("eth\\0")).toBe(false);
    expect(isValidOutboundInterface("eth0\n")).toBe(false);

    const badIface = validateAdvancedSettingsDraft({
      outboundInterface: "eth/0",
      logMaxFileMBDraft: "10",
      logMaxBackupsDraft: "5",
      responseHeaderTimeoutSecDraft: "120",
      proxyListen: "127.0.0.1:443",
      proxyHttpListen: "127.0.0.1:80",
      loopbackIP: "127.0.0.1",
      dnsServerEnabled: false,
      dnsServerListen: "127.0.0.1:5353",
      customFeedUrlsText: "",
    });
    expect(badIface).toEqual({
      ok: false,
      errorKey: "settings.validationOutboundInterface",
    });
  });
});
