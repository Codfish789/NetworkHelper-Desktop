import { afterEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  desktopClient,
  isTauriRuntime,
  normalizeDesktopPreferences,
  normalizeSnapshot,
  normalizeUpdateCheckResult,
} from "./client";
import { DEMO_SNAPSHOT } from "./demoData";
import { DEFAULT_DESKTOP_PREFERENCES, type TrayErrorEvent } from "../types/api";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);
const listenMock = vi.mocked(listen);

function setTauriRuntime(enabled: boolean) {
  if (enabled) {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      value: {},
      configurable: true,
      writable: true,
    });
  } else {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  }
}

describe("desktopClient", () => {
  afterEach(() => {
    setTauriRuntime(false);
    invokeMock.mockReset();
    listenMock.mockReset();
  });

  it("reports non-Tauri runtime outside Tauri", () => {
    expect(isTauriRuntime()).toBe(false);
  });

  it("fails closed when invoked outside Tauri runtime", async () => {
    await expect(desktopClient.snapshot()).rejects.toThrow(/Desktop runtime unavailable/);
  });

  it("returns no-op unlisten handles outside Tauri runtime", async () => {
    const unlisten1 = await desktopClient.onCoreEvent(() => {});
    const unlisten2 = await desktopClient.onCoreConnection(() => {});
    expect(() => unlisten1()).not.toThrow();
    expect(() => unlisten2()).not.toThrow();
  });

  it("invokes all new and updated Tauri commands with exact camelCase arguments", async () => {
    setTauriRuntime(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "desktop_get_preferences" || cmd === "desktop_set_preferences") return {};
      if (cmd === "core_list_audit" || cmd === "core_list_jobs") return [];
      if (cmd === "core_proxy_upstreams") return { upstreams: { "github.com": ["140.82.121.4"] } };
      if (cmd === "core_proxy_sni_cache") return { entries: [] };
      if (cmd === "core_resolve_dns") return { domain: "github.com", ips: null, stats: null };
      if (cmd === "core_sync_all_subscriptions") return [];
      return {};
    });

    await desktopClient.resetRule("github-core");
    expect(invokeMock).toHaveBeenLastCalledWith("core_reset_rule", { id: "github-core" });

    await desktopClient.resetBuiltinRules();
    expect(invokeMock).toHaveBeenLastCalledWith("core_reset_builtin_rules", undefined);

    await desktopClient.flushHosts();
    expect(invokeMock).toHaveBeenLastCalledWith("core_flush_hosts", undefined);

    await desktopClient.getHostsBackup("bak-1");
    expect(invokeMock).toHaveBeenLastCalledWith("core_get_hosts_backup", { backupId: "bak-1" });

    await desktopClient.downloadCaCert();
    expect(invokeMock).toHaveBeenLastCalledWith("core_download_ca_cert", undefined);

    const resolved = await desktopClient.resolveDns("github.com", true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_resolve_dns", {
      domain: "github.com",
      fresh: true,
    });
    expect(resolved.ips).toEqual([]);
    expect(resolved.stats).toEqual([]);

    await desktopClient.clearDnsCache();
    expect(invokeMock).toHaveBeenLastCalledWith("core_clear_dns_cache", undefined);

    const up = await desktopClient.proxyUpstreams();
    expect(invokeMock).toHaveBeenLastCalledWith("core_proxy_upstreams", undefined);
    expect(up.upstreams["github.com"]).toEqual(["140.82.121.4"]);

    await desktopClient.proxySniCache();
    expect(invokeMock).toHaveBeenLastCalledWith("core_proxy_sni_cache", undefined);

    await desktopClient.downloadLogFile("core.log");
    expect(invokeMock).toHaveBeenLastCalledWith("core_download_log_file", { file: "core.log" });

    await desktopClient.resetState();
    expect(invokeMock).toHaveBeenLastCalledWith("core_reset_state", undefined);

    await desktopClient.listAudit(100);
    expect(invokeMock).toHaveBeenLastCalledWith("core_list_audit", { limit: 100 });

    await desktopClient.listJobs();
    expect(invokeMock).toHaveBeenLastCalledWith("core_list_jobs", undefined);

    await desktopClient.saveTextFile("rules.yaml", "rules: []");
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_save_text_file", {
      suggestedName: "rules.yaml",
      content: "rules: []",
    });

    const prefs = await desktopClient.getPreferences();
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_get_preferences", undefined);
    expect(prefs).toEqual(DEFAULT_DESKTOP_PREFERENCES);

    await desktopClient.setPreferences({ ...DEFAULT_DESKTOP_PREFERENCES, autostart: true });
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_set_preferences", {
      prefs: { ...DEFAULT_DESKTOP_PREFERENCES, autostart: true },
    });

    await desktopClient.setDesktopLogLevel("debug");
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_set_log_level", { level: "debug" });

    await desktopClient.cancelUpdateDownload();
    expect(invokeMock).toHaveBeenLastCalledWith("updater_cancel_download", undefined);

    // Updated commands: omit optional flags unless explicitly passed
    await desktopClient.restoreHosts(false);
    expect(invokeMock).toHaveBeenLastCalledWith("core_restore_hosts", { fromBackup: false });
    await desktopClient.restoreHosts(false, true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_restore_hosts", {
      fromBackup: false,
      restoreInitial: true,
    });

    await desktopClient.startProbe(true, false, ["r1"], true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_start_probe", {
      ruleIds: ["r1"],
      fresh: true,
      withSpeed: false,
      force: true,
    });

    await desktopClient.startApply(false, false, undefined, true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_start_apply", {
      ruleIds: undefined,
      fresh: false,
      withSpeed: false,
      force: true,
    });

    await desktopClient.startPreview(false, true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_start_preview", {
      ruleIds: undefined,
      fresh: false,
      withSpeed: true,
    });

    await desktopClient.syncSubscription("sub-1", false, true, true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_sync_subscription", {
      id: "sub-1",
      force: false,
      apply: true,
      asyncJob: true,
    });

    await desktopClient.syncAllSubscriptions(true, false, true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_sync_all_subscriptions", {
      force: true,
      apply: false,
      asyncJob: true,
    });

    await desktopClient.ipUpdateAction("run", true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_ip_update_action", {
      action: "run",
      asyncJob: true,
    });

    await desktopClient.speedTestAction("run", { ruleIds: ["r1"] });
    expect(invokeMock).toHaveBeenLastCalledWith("core_speed_test_action", {
      action: "run",
      payload: { ruleIds: ["r1"] },
    });

    // Background engine status returns null on empty/null responses and normalizes valid ServiceInfo
    const emptyStatus = await desktopClient.engineServiceStatus();
    expect(invokeMock).toHaveBeenLastCalledWith("engine_service_status", undefined);
    expect(emptyStatus).toBeNull();

    invokeMock.mockResolvedValueOnce({
      pid: 4210,
      coreRunning: true,
      corePid: 5396,
      restartCount: 2,
      lastError: "",
    });
    const activeStatus = await desktopClient.engineServiceStatus();
    expect(activeStatus).toEqual({
      pid: 4210,
      coreRunning: true,
      corePid: 5396,
      restartCount: 2,
      lastError: undefined,
    });

    invokeMock.mockResolvedValueOnce({
      pid: 4210,
      coreRunning: true,
      corePid: 6102,
      restartCount: 3,
    });
    const restarted = await desktopClient.engineRestartCore();
    expect(invokeMock).toHaveBeenLastCalledWith("engine_restart_core", undefined);
    expect(restarted).toEqual({
      pid: 4210,
      coreRunning: true,
      corePid: 6102,
      restartCount: 3,
      lastError: undefined,
    });
  });

  it("normalizes preferences, update check results, snapshot hosts.mode, and tray-error events", async () => {
    expect(normalizeDesktopPreferences(null)).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    expect(
      normalizeDesktopPreferences({ autoCheckUpdates: false, logLevel: "  DEBUG " }),
    ).toEqual({
      ...DEFAULT_DESKTOP_PREFERENCES,
      autoCheckUpdates: false,
      logLevel: "debug",
    });

    const normalizedUpdate = normalizeUpdateCheckResult({
      currentVersion: "1.5.7",
      latestVersion: "1.6.0",
      updateAvailable: true,
      sha256: "abc123",
      canAutoInstall: true,
      checkedAt: "2026-12-10T00:00:00Z",
      noReleaseYet: false,
    } as Parameters<typeof normalizeUpdateCheckResult>[0]);
    expect(normalizedUpdate.checksumProvided).toBe(true);
    expect(normalizedUpdate.checksumVerified).toBe(false);
    expect(normalizedUpdate.signatureVerified).toBe(false);
    expect(normalizedUpdate.canDownload).toBe(true);

    const rawSnap = structuredClone(DEMO_SNAPSHOT) as unknown as Record<string, unknown>;
    (rawSnap.hosts as Record<string, unknown>).mode = "unknown";
    expect(normalizeSnapshot(rawSnap as unknown as typeof DEMO_SNAPSHOT).hosts.mode).toBe("ip");
    (rawSnap.hosts as Record<string, unknown>).mode = "loopback";
    expect(normalizeSnapshot(rawSnap as unknown as typeof DEMO_SNAPSHOT).hosts.mode).toBe(
      "loopback",
    );

    setTauriRuntime(true);
    const received: TrayErrorEvent[] = [];
    let handler: ((ev: { payload: unknown }) => void) | null = null;
    listenMock.mockImplementation(async (_event, cb) => {
      handler = cb as (ev: { payload: unknown }) => void;
      return () => {};
    });
    await desktopClient.onTrayError((ev) => received.push(ev));
    handler!({ payload: "plain error" });
    handler!({ payload: { action: "apply", message: "locked", hidden: true } });
    expect(received).toEqual([
      { action: "tray", message: "plain error", hidden: false },
      { action: "apply", message: "locked", hidden: true },
    ]);
  });

  it("wires Phase-2 diagnoseDomain, trayUpdateStatus, onTrayCheckUpdates, and onboardingCompleted normalization", async () => {
    // Omitted onboardingCompleted defaults true (safe for mocks/existing installs); explicit false stays false.
    expect(normalizeDesktopPreferences({}).onboardingCompleted).toBe(true);
    expect(normalizeDesktopPreferences({ onboardingCompleted: false }).onboardingCompleted).toBe(
      false,
    );

    setTauriRuntime(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "core_diagnose_domain") {
        return {
          domain: "github.com",
          effectiveMode: "combined",
          effectiveSniMode: "auto",
          resolvedIps: null,
          strategies: null,
          verdict: "sni_blocked",
          recommendedAction: "use_passthrough",
          summary: "SNI blocked on real",
          durationMs: 120,
        };
      }
      return undefined;
    });

    const diag = await desktopClient.diagnoseDomain("github.com", true);
    expect(invokeMock).toHaveBeenLastCalledWith("core_diagnose_domain", {
      domain: "github.com",
      fresh: true,
    });
    expect(diag.resolvedIps).toEqual([]);
    expect(diag.strategies).toEqual([]);
    expect(diag.verdict).toBe("sni_blocked");
    expect(diag.recommendedAction).toBe("use_passthrough");

    await desktopClient.updateTrayStatus(true, 14, "combined");
    expect(invokeMock).toHaveBeenLastCalledWith("tray_update_status", {
      active: true,
      entryCount: 14,
      effectiveMode: "combined",
    });

    let updateFired = 0;
    let trayUpdateHandler: (() => void) | null = null;
    listenMock.mockImplementation(async (eventName, cb) => {
      if (eventName === "tray-check-updates") {
        trayUpdateHandler = () => cb({ event: eventName, id: 1, payload: null });
      }
      return () => {};
    });
    await desktopClient.onTrayCheckUpdates(() => {
      updateFired += 1;
    });
    trayUpdateHandler!();
    expect(updateFired).toBe(1);
  });

  it("wires Phase-3 IPC commands (proxyStats, resetProxyStats, diagnosticsHistory, caFirefoxPolicy, alertsTest, desktopNotify, checkCoreUpdate) and normalizes Phase-3 fields", async () => {
    expect(normalizeDesktopPreferences({}).desktopNotifications).toBe(true);
    expect(normalizeDesktopPreferences({ desktopNotifications: false }).desktopNotifications).toBe(
      false,
    );

    setTauriRuntime(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "core_proxy_stats":
          return {
            items: null,
            totalBytesIn: 1024,
            totalBytesOut: 2048,
            sniHits: { passthrough: 3 },
          };
        case "core_reset_proxy_stats":
          return { reset: true };
        case "core_diagnostics_history":
          return {
            points: [
              {
                timestamp: "2026-12-25T10:00:00Z",
                avgLatencyMs: 28.5,
                avgSpeedKBps: 10240,
                okRules: 2,
                totalRules: 2,
              },
            ],
          };
        case "core_ca_firefox_policy":
          return {
            policyJson: '{"policies":{"Certificates":{"ImportEnterpriseRoots":true}}}',
            paths: { windows: "C:\\Program Files\\Mozilla Firefox\\distribution\\policies.json" },
            certPath: "C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem",
          };
        case "core_alerts_test":
          return { sent: true, provider: "webhook", statusCode: 200 };
        case "desktop_notify":
          return true;
        case "check_core_update":
          return {
            currentVersion: "1.9.0",
            latestVersion: "1.9.1",
            updateAvailable: true,
            checkedAt: "2026-12-25T10:00:00Z",
            noReleaseYet: false,
          };
        case "core_diagnose_domain":
          return {
            domain: "cloudflare.com",
            resolvedIps: ["104.16.132.229"],
            strategies: [],
            verdict: "healthy",
            durationMs: 95,
            echSupported: true,
          };
        default:
          return undefined;
      }
    });

    const stats = await desktopClient.proxyStats(50);
    expect(invokeMock).toHaveBeenLastCalledWith("core_proxy_stats", { limit: 50 });
    expect(stats.items).toEqual([]);
    expect(stats.totalBytesIn).toBe(1024);
    expect(stats.sniHits).toEqual({ passthrough: 3 });

    await desktopClient.resetProxyStats();
    expect(invokeMock).toHaveBeenLastCalledWith("core_reset_proxy_stats", undefined);

    const hist = await desktopClient.diagnosticsHistory(100);
    expect(invokeMock).toHaveBeenLastCalledWith("core_diagnostics_history", { limit: 100 });
    expect(hist.points).toHaveLength(1);
    expect(hist.points[0].avgLatencyMs).toBe(28.5);

    const ff = await desktopClient.caFirefoxPolicy();
    expect(invokeMock).toHaveBeenLastCalledWith("core_ca_firefox_policy", undefined);
    expect(ff.policyJson).toContain("ImportEnterpriseRoots");
    expect(ff.paths.windows).toContain("policies.json");

    const alertRes = await desktopClient.alertsTest();
    expect(invokeMock).toHaveBeenLastCalledWith("core_alerts_test", undefined);
    expect(alertRes.sent).toBe(true);
    expect(alertRes.statusCode).toBe(200);

    const notified = await desktopClient.desktopNotify("Title", "Body");
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_notify", { title: "Title", body: "Body" });
    expect(notified).toBe(true);

    const coreUpd = await desktopClient.checkCoreUpdate();
    expect(invokeMock).toHaveBeenLastCalledWith("check_core_update", undefined);
    expect(coreUpd.updateAvailable).toBe(true);
    expect(coreUpd.latestVersion).toBe("1.9.1");

    const diag = await desktopClient.diagnoseDomain("cloudflare.com");
    expect(diag.echSupported).toBe(true);

    await desktopClient.updateTrayStatus(true, 10, "combined", true);
    expect(invokeMock).toHaveBeenLastCalledWith("tray_update_status", {
      active: true,
      entryCount: 10,
      effectiveMode: "combined",
      warning: true,
    });
  });

  it("wires Phase-4 IPC commands (System DNS, Firefox Policy, Git CA Trust, Core Hot-Update) and normalizes Phase-4 snapshot fields", async () => {
    setTauriRuntime(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "core_apply_system_dns":
          return {
            applied: true,
            restored: false,
            active: true,
            interfaces: ["Ethernet"],
            originalServers: ["192.168.1.1"],
          };
        case "core_restore_system_dns":
          return {
            applied: false,
            restored: true,
            active: false,
            interfaces: ["Ethernet"],
          };
        case "core_apply_firefox_policy":
          return {
            applied: true,
            removed: false,
            installed: true,
            path: "C:\\Program Files\\Mozilla Firefox\\distribution\\policies.json",
            restartRequired: true,
          };
        case "core_remove_firefox_policy":
          return {
            applied: false,
            removed: true,
            installed: false,
            restartRequired: true,
          };
        case "desktop_git_ca_status":
          return {
            gitAvailable: true,
            gitVersion: "git version 2.47.1",
            configured: false,
            managedByNetworkHelper: false,
          };
        case "desktop_apply_git_ca_trust":
          return {
            gitAvailable: true,
            configured: true,
            mode: "schannel",
            sslBackend: "schannel",
            managedByNetworkHelper: true,
          };
        case "desktop_remove_git_ca_trust":
          return {
            gitAvailable: true,
            configured: false,
            managedByNetworkHelper: false,
          };
        case "install_core_update":
          return {
            upgraded: true,
            previousVersion: "1.9.0",
            installedVersion: "1.9.1",
            coreSha256: "a".repeat(64),
            checksumVerified: true,
            signatureVerified: true,
            rolledBack: false,
            message: "Core engine upgraded to v1.9.1.",
          };
        case "check_core_update":
          return {
            currentVersion: "1.9.0",
            latestVersion: "1.9.1",
            updateAvailable: true,
            canHotUpdate: true,
            checkedAt: "2026-12-26T00:00:00Z",
            noReleaseYet: false,
          };
        default:
          return undefined;
      }
    });

    const sysApply = await desktopClient.applySystemDns();
    expect(invokeMock).toHaveBeenLastCalledWith("core_apply_system_dns", undefined);
    expect(sysApply.active).toBe(true);
    expect(sysApply.interfaces).toEqual(["Ethernet"]);

    const sysRestore = await desktopClient.restoreSystemDns();
    expect(invokeMock).toHaveBeenLastCalledWith("core_restore_system_dns", undefined);
    expect(sysRestore.restored).toBe(true);

    const ffApply = await desktopClient.applyFirefoxPolicy();
    expect(invokeMock).toHaveBeenLastCalledWith("core_apply_firefox_policy", undefined);
    expect(ffApply.installed).toBe(true);
    expect(ffApply.restartRequired).toBe(true);

    const ffRemove = await desktopClient.removeFirefoxPolicy();
    expect(invokeMock).toHaveBeenLastCalledWith("core_remove_firefox_policy", undefined);
    expect(ffRemove.removed).toBe(true);

    const gitSt = await desktopClient.gitCaStatus();
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_git_ca_status", undefined);
    expect(gitSt.gitAvailable).toBe(true);

    const gitApply = await desktopClient.applyGitCaTrust(true);
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_apply_git_ca_trust", {
      preferBundle: true,
    });
    expect(gitApply.configured).toBe(true);

    await desktopClient.removeGitCaTrust();
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_remove_git_ca_trust", undefined);

    const coreCheck = await desktopClient.checkCoreUpdate();
    expect(coreCheck.canHotUpdate).toBe(true);

    const coreUpgrade = await desktopClient.installCoreUpdate("1.9.1");
    expect(invokeMock).toHaveBeenLastCalledWith("install_core_update", {
      expectedVersion: "1.9.1",
    });
    expect(coreUpgrade.upgraded).toBe(true);
    expect(coreUpgrade.signatureVerified).toBe(true);

    const rawSnap = structuredClone(DEMO_SNAPSHOT) as unknown as Record<string, unknown>;
    (rawSnap.ca as Record<string, unknown>).firefoxPolicyInstalled = true;
    (rawSnap.ca as Record<string, unknown>).bundlePath = "/etc/nh/ca-bundle.pem";
    (rawSnap.dnsServer as Record<string, unknown>).systemDnsActive = true;
    (rawSnap.dnsServer as Record<string, unknown>).systemDnsInterfaces = null;
    (rawSnap.dnsServer as Record<string, unknown>).privateForwarded = 7;
    const norm = normalizeSnapshot(rawSnap as unknown as typeof DEMO_SNAPSHOT);
    expect(norm.ca.firefoxPolicyInstalled).toBe(true);
    expect(norm.ca.bundlePath).toBe("/etc/nh/ca-bundle.pem");
    expect(norm.dnsServer?.systemDnsActive).toBe(true);
    expect(norm.dnsServer?.systemDnsInterfaces).toEqual([]);
    expect(norm.dnsServer?.privateForwarded).toBe(7);
  });

  it("wires Phase-5 IPC commands (networkInterfaces, devtoolsCaStatus/apply/remove) and normalizes customPresets", async () => {
    const normPrefs = normalizeDesktopPreferences({
      customPresets: [
        { id: "work-dev", name: "  Work & Dev  ", groups: ["Developer", "Developer", "AI"] },
        { id: "bad/id", name: "", groups: ["Developer"] },
      ],
    });
    expect(normPrefs.customPresets).toEqual([
      { id: "work-dev", name: "Work & Dev", groups: ["Developer", "AI"] },
    ]);

    setTauriRuntime(true);
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "core_network_interfaces":
          return {
            configured: "Ethernet",
            interfaces: [
              { name: "Ethernet", index: 1, ipv4: ["192.168.1.42"], up: true, virtual: false },
              { name: "Meta", index: 9, ipv4: null, up: true, virtual: true },
            ],
          };
        case "desktop_devtools_ca_status":
        case "desktop_apply_devtool_ca":
        case "desktop_remove_devtool_ca":
          return {
            bundlePath: "C:\\Users\\Test\\ca-bundle.pem",
            tools: [
              {
                tool: "node",
                envVars: ["NODE_EXTRA_CA_CERTS"],
                configured: cmd === "desktop_apply_devtool_ca",
                managedByNetworkHelper: cmd === "desktop_apply_devtool_ca",
                customPreserved: false,
              },
            ],
          };
        default:
          return undefined;
      }
    });

    const ifaces = await desktopClient.networkInterfaces();
    expect(invokeMock).toHaveBeenLastCalledWith("core_network_interfaces", undefined);
    expect(ifaces.configured).toBe("Ethernet");
    expect(ifaces.interfaces).toHaveLength(2);
    expect(ifaces.interfaces[1].ipv4).toEqual([]);

    const status = await desktopClient.devtoolsCaStatus();
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_devtools_ca_status", undefined);
    expect(status.tools[0].configured).toBe(false);

    const applied = await desktopClient.applyDevtoolCa("node");
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_apply_devtool_ca", { tool: "node" });
    expect(applied.tools[0].configured).toBe(true);

    const removed = await desktopClient.removeDevtoolCa("node");
    expect(invokeMock).toHaveBeenLastCalledWith("desktop_remove_devtool_ca", { tool: "node" });
    expect(removed.tools[0].configured).toBe(false);
  });
});
