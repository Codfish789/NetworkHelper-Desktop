import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const invokeMock = vi.fn();
const listeners = new Map<string, (ev: { payload: unknown }) => void>();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (eventName: string, cb: (ev: { payload: unknown }) => void) => {
    listeners.set(eventName, cb);
    return () => {
      listeners.delete(eventName);
    };
  }),
}));

import { App } from "./App";
import { DEMO_BACKUPS, DEMO_HOSTS_RAW, DEMO_SNAPSHOT } from "./services/demoData";

function emitTauri(eventName: string, payload: unknown) {
  const cb = listeners.get(eventName);
  if (!cb) throw new Error(`No listener registered for '${eventName}'`);
  cb({ payload });
}

describe("Desktop <-> Core Control API v1 contracts (mocked Tauri)", () => {
  beforeEach(() => {
    listeners.clear();
    invokeMock.mockReset();
    localStorage.clear();
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return structuredClone(DEMO_BACKUPS);
        case "core_get_hosts_raw":
          return structuredClone(DEMO_HOSTS_RAW);
        case "core_logs":
          return [];
        default:
          return {};
      }
    });
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("sends exact Core v1 PATCH /config fields (hostsOptimize, sniGuard, language, proxySniMode, cloudflareCustomIPs)", async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
    });

    // 1. Mode switch must send flat hostsOptimize / sniGuard (never nested `modes`)
    expect(screen.getByRole("tab", { name: "Hosts + SNI" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "SNI Proxy" })).toBeDisabled();
    await user.click(screen.getByRole("tab", { name: "Hosts Optimize" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: { expectedVersion: 12, hostsOptimize: true, sniGuard: false },
      });
    });

    // 2. Proxy SNI strategy must use Core enum (`auto`/`random`/`empty`/`real`) and exact `cloudflareCustomIPs`
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("tab", { name: "Random" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: { expectedVersion: 12, proxySniMode: "random" },
      });
    });

    await user.click(screen.getByRole("button", { name: /CDN Edge IPs/i }));
    await user.type(screen.getByPlaceholderText("e.g. 104.16.132.229"), "1.1.1.1");
    await user.click(screen.getByRole("button", { name: "Add IP" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: {
          expectedVersion: 12,
          cloudflareCustomIPs: ["104.16.132.229", "172.64.155.209", "1.1.1.1"],
          cdnCustomIPs: {
            cloudflare: ["104.16.132.229", "172.64.155.209", "1.1.1.1"],
          },
        },
      });
    });

    // Switch to Fastly CDN provider and add a Fastly edge IP
    const providerTabs = screen.getByRole("tablist", { name: "CDN Edge IPs" });
    await user.click(within(providerTabs).getByRole("tab", { name: /Fastly/i }));
    await user.type(screen.getByPlaceholderText("e.g. 151.101.1.69"), "151.101.1.77");
    await user.click(screen.getByRole("button", { name: "Add IP" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: {
          expectedVersion: 12,
          cdnCustomIPs: {
            cloudflare: ["104.16.132.229", "172.64.155.209"],
            fastly: ["151.101.1.77"],
          },
        },
      });
    });

    // 2b. Rules Probe and Enable All actions invoke Core commands cleanly
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Probe" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_start_probe", {
        ruleIds: undefined,
        fresh: false,
        withSpeed: false,
      });
    });
    await user.click(screen.getByRole("button", { name: "Enable All" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_toggle_group", {
        group: "*",
        enabled: true,
      });
    });

    // 3. Language switch must send `language` (never `locale`)
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.selectOptions(await screen.findByRole("combobox", { name: "Language" }), "zh-CN");
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: { expectedVersion: 12, language: "zh-CN" },
      });
    });
    expect(document.documentElement.lang).toBe("zh-CN");
  });

  it("ignores legacy preview events without opening modals, streams log.entry, renders direct ResolverNodeResult[], and surfaces tray-error", async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
    });

    // Legacy preview job completions must not open any removed Preview modal
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "job-1",
          kind: "preview",
          source: "desktop",
          status: "completed",
          seq: 1,
          done: 1,
          total: 1,
          startedAt: "2026-12-05T00:00:00Z",
          updatedAt: "2026-12-05T00:00:01Z",
          report: {
            planId: "plan-abc",
            createdAt: "2026-12-05T00:00:01Z",
            expiresAt: "2026-12-05T00:05:01Z",
            mode: "combined",
            configVersion: 1,
            rulesVersion: 1,
            hostsDigest: "sha256:abc",
            consumed: false,
            entries: [],
            changes: [{ action: "add", domain: "github.com", newIp: "140.82.121.4" }],
            summary: { added: 1, replaced: 0, removed: 0, unchanged: 0 },
          },
        },
      });
    });

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Direct ResolverNodeResult[] array + live `log.entry` SSE
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "job-2",
          kind: "resolvers",
          source: "desktop",
          status: "completed",
          seq: 2,
          done: 1,
          total: 1,
          startedAt: "2026-12-05T00:00:00Z",
          updatedAt: "2026-12-05T00:00:01Z",
          report: [
            { name: "Cloudflare DoH", type: "doh", address: "https://1.1.1.1/dns-query", success: true, latencyMs: 15.2 },
          ],
        },
      });
      emitTauri("core-event", {
        type: "log.entry",
        payload: {
          seq: 99,
          timestamp: "07:00:00",
          level: "info",
          component: "proxy",
          message: "SSE live log verified",
        },
      });
      emitTauri("tray-error", { message: "Tray hosts locked" });
    });

    expect(await screen.findByText(/Tray hosts locked/)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByText("Cloudflare DoH")).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "Logs" }));
    expect(await screen.findByText("SSE live log verified")).toBeInTheDocument();
  });

  it("retains keyboard focus while typing in Dialog inputs and keeps dirty/modal state on backend failure", async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Rules" })).toBeInTheDocument();
    });

    // Typing multiple characters in Add Subscription must NOT lose focus to the Close button
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("tab", { name: "Subscriptions" }));
    await user.click(screen.getByRole("button", { name: "Add Subscription" }));

    const dialog = screen.getByRole("dialog");
    const nameInput = within(dialog).getByLabelText("Name");
    await user.type(nameInput, "My Pack");
    expect(nameInput).toHaveValue("My Pack");
    expect(document.activeElement).toBe(nameInput);
    await user.keyboard("{Escape}");

    // Backend failure during Settings Scheduler save must preserve dirty state
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "core_patch_config") throw new Error("disk full");
      if (cmd === "core_snapshot") return structuredClone(DEMO_SNAPSHOT);
      if (cmd === "core_hosts_backups") return [];
      return {};
    });

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("switch", { name: "Auto-start" }));
    const saveButtons = screen.getAllByRole("button", { name: "Save" });
    expect(saveButtons[0]).toBeEnabled();
    await user.click(saveButtons[0]);

    await waitFor(() => {
      expect(screen.getByText(/disk full/)).toBeInTheDocument();
    });
    expect(saveButtons[0]).toBeEnabled();
  });

  it("uses PATCH (not POST) when editing an existing rule and preserves all ipAutoUpdate fields on save", async () => {
    const user = userEvent.setup();
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Rules" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Edit GitHub Core & API" }));
    const dialog = screen.getByRole("dialog");
    const editedName = within(dialog).getByLabelText("Display Name");
    await user.clear(editedName);
    await user.type(editedName, "Edited name");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "core_patch_rule",
        expect.objectContaining({
          id: "github-core",
          patch: { name: "Edited name", expectedVersion: DEMO_SNAPSHOT.rulesVersion },
        }),
      );
    });
    expect(invokeMock).not.toHaveBeenCalledWith("core_upsert_rule", expect.anything());

    // Saving Edge IP Auto-Update sends only the edited field so untouched server-side fields are preserved
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("switch", { name: "Auto-apply" }));
    const saveButtons = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveButtons[2]);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: {
          expectedVersion: 12,
          ipAutoUpdate: {
            applyOnUpdate: true,
          },
        },
      });
    });
  });

  it("renders all 5 pages cleanly when Go serializes empty slices as JSON null", async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "connected_service", detail: "ok" };
        case "core_snapshot":
          return {
            ...structuredClone(DEMO_SNAPSHOT),
            rules: null,
            groups: null,
            subscriptions: null,
            lastResults: null,
            hosts: {
              ...structuredClone(DEMO_SNAPSHOT.hosts),
              entryCount: 0,
              entries: null,
            },
            cloudflare: {
              ...structuredClone(DEMO_SNAPSHOT.cloudflare),
              customIps: null,
              sampleIps: null,
              providers: null,
            },
            scheduler: {
              ...structuredClone(DEMO_SNAPSHOT.scheduler),
              recentEvents: null,
            },
            ipAutoUpdate: {
              ...structuredClone(DEMO_SNAPSHOT.ipAutoUpdate),
              customFeedUrls: null,
              recentEvents: null,
            },
            speedTestSchedule: {
              ...structuredClone(DEMO_SNAPSHOT.speedTestSchedule),
              recentEvents: null,
            },
            logging: {
              ...structuredClone(DEMO_SNAPSHOT.logging),
              components: null,
            },
          };
        case "core_hosts_backups":
          return null;
        case "core_logs":
          return null;
        case "core_doctor":
          return { checkedAt: "2026-12-05T00:00:00Z", problems: 0, warnings: 0, items: null };
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
    });

    const nav = screen.getByRole("navigation", { name: "Primary" });
    for (const label of ["Home", "Rules", "Proxy", "Activity", "Settings"]) {
      await user.click(within(nav).getByRole("button", { name: label }));
      expect(screen.queryByText("Application Render Error")).not.toBeInTheDocument();
    }
  });

  it("requires HTTPS certificate installation before enabling SNI Proxy or SNI Guard and supports Stop when Activated", async () => {
    const user = userEvent.setup();
    let trusted = false;
    let entryCount = 2;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "connected_service", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.modes = { hostsOptimize: true, sniGuard: false, effectiveMode: "hosts_optimize" };
          snap.proxy.running = false;
          snap.ca.systemTrusted = trusted;
          snap.hosts.entryCount = entryCount;
          snap.hosts.entries =
            entryCount > 0
              ? [{ domain: "github.com", ip: "140.82.121.4", ruleId: "github-core" }]
              : [];
          return snap;
        }
        case "core_ca_action":
          if (args?.action === "install") {
            trusted = true;
            return { ...structuredClone(DEMO_SNAPSHOT.ca), systemTrusted: true };
          }
          return structuredClone(DEMO_SNAPSHOT.ca);
        case "core_restore_hosts":
          entryCount = 0;
          return { success: true };
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        default:
          return {};
      }
    });

    render(<App />);

    // Activated state shows Activated badge and Stop button
    await waitFor(() => {
      expect(screen.getByText("Activated")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Restore mappings" })).toBeInTheDocument();
    });

    // Clicking Stop invokes core_restore_hosts and returns to Not Enabled + Start
    await user.click(screen.getByRole("button", { name: "Restore mappings" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_restore_hosts", { fromBackup: false });
      expect(screen.getByText("Not Enabled")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
    });

    // Switching to SNI Guard without a trusted HTTPS cert must prompt first and NOT call patch_config yet
    await user.click(screen.getByRole("tab", { name: "SNI Guard" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Install HTTPS Certificate")).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("core_patch_config", expect.anything());

    // Confirming installs the cert first, then patches config to enable SNI Guard
    await user.click(within(dialog).getByRole("button", { name: "Install & Enable" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_ca_action", { action: "install" });
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: { expectedVersion: 12, hostsOptimize: false, sniGuard: true },
      });
    });
  });

  it("starts direct apply without Review Changes modal, survives fast SSE race, and handles PreviewApplyModal edge states", async () => {
    const user = userEvent.setup();
    let resolveApply!: (job: Record<string, unknown>) => void;

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "connected_service", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return [];
        case "core_start_apply":
          return new Promise((res) => {
            resolveApply = res;
          });
        case "core_commit_preview":
          return { action: "apply", success: true, partialSuccess: true, warnings: ["DNS flush skipped"] };
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Start" }));
    expect(invokeMock).toHaveBeenCalledWith("core_start_apply", {
      ruleIds: undefined,
      fresh: false,
      withSpeed: false,
    });
    expect(invokeMock).not.toHaveBeenCalledWith("core_start_preview", expect.anything());

    // SSE delivers job.completed BEFORE startApply's HTTP 202 promise resolves!
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "fast-apply-1",
          kind: "apply",
          source: "desktop",
          status: "completed",
          seq: 10,
          done: 1,
          total: 1,
          startedAt: "2026-12-05T00:00:00Z",
          updatedAt: "2026-12-05T00:00:00Z",
          report: {
            action: "apply",
            success: true,
            partialSuccess: true,
            warnings: ["DNS flush skipped"],
          },
        },
      });
    });

    // Late HTTP 202 arrives carrying stale "running" status
    await act(async () => {
      resolveApply({
        jobId: "fast-apply-1",
        kind: "apply",
        source: "desktop",
        status: "running",
        seq: 9,
        done: 0,
        total: 1,
        startedAt: "2026-12-05T00:00:00Z",
        updatedAt: "2026-12-05T00:00:00Z",
      });
    });

    // Hero MUST NOT be stuck in "Starting…", MUST NOT pop up Review Changes modal, and MUST surface apply warning!
    expect(screen.queryByText("Starting…")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(await screen.findByText(/DNS flush skipped/)).toBeInTheDocument();

    // Direct apply failure surfaces error toast
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "failed-apply-2",
          kind: "apply",
          source: "desktop",
          status: "completed",
          seq: 11,
          done: 1,
          total: 1,
          startedAt: "2026-12-05T00:00:01Z",
          updatedAt: "2026-12-05T00:00:01Z",
          report: {
            action: "apply",
            success: false,
            hostsCommitted: false,
            warnings: ["hosts file is read-only"],
          },
        },
      });
    });
    expect(await screen.findByText(/hosts file is read-only/)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("guards Subscription Sync & Apply Now and tray-cert-required with HTTPS cert prompt, and surfaces cloudflareRefresh lastError", async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "connected_service", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.modes = { hostsOptimize: false, sniGuard: true, effectiveMode: "sni_guard" };
          snap.ca.systemTrusted = false;
          snap.hosts.writeError = "Hosts locked by antivirus";
          return snap;
        }
        case "core_preview_subscription":
          return {
            subscriptionId: "community-dev",
            sha256: "abc123",
            signatureValid: true,
            incomingRules: 2,
            addedIds: ["r1"],
            updatedIds: [],
            removedIds: [],
            checkedAt: "2026-12-05T00:00:00Z",
          };
        case "core_cloudflare_refresh":
          return { ...structuredClone(DEMO_SNAPSHOT.cloudflare), lastError: "upstream 503" };
        case "core_hosts_backups":
          return [];
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText("Hosts locked by antivirus")).toBeInTheDocument();
    });

    // tray-cert-required opens the HTTPS Certificate Install dialog
    act(() => {
      emitTauri("tray-cert-required", { action: "optimize" });
    });
    const trayDialog = await screen.findByRole("dialog");
    expect(within(trayDialog).getByText("Install HTTPS Certificate")).toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Subscription Preview displays signatureValid and Sync & Apply Now triggers cert prompt when untrusted
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("tab", { name: "Subscriptions" }));
    const previewBtns = screen.getAllByRole("button", { name: "Preview" });
    await user.click(previewBtns[0]);
    const subDialog = await screen.findByRole("dialog");
    expect(within(subDialog).getByText("Signature verified")).toBeInTheDocument();
    await user.click(within(subDialog).getByRole("button", { name: "Sync & Apply" }));
    const certPrompt = await screen.findByRole("dialog");
    expect(within(certPrompt).getByText("Install HTTPS Certificate")).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("core_sync_subscription", expect.anything());
    await user.keyboard("{Escape}");

    // Cloudflare refresh soft lastError displays error toast rather than success
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: /CDN Edge IPs/i }));
    await user.click(screen.getByRole("button", { name: "Refresh Public Lists" }));
    expect(await screen.findByText(/upstream 503/)).toBeInTheDocument();
  });

  it("integrates Manual Hosts Editor IPC (load, save with expectedDigest, and error preservation)", async () => {
    const user = userEvent.setup();
    let hostsDoc = structuredClone(DEMO_HOSTS_RAW);
    let failNextSave = false;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return structuredClone(DEMO_BACKUPS);
        case "core_get_hosts_raw":
          return structuredClone(hostsDoc);
        case "core_save_hosts_raw":
          if (failNextSave) {
            throw new Error('[VALIDATION_FAILED] hosts syntax error on line 3: invalid IP address "bad"');
          }
          hostsDoc = {
            ...hostsDoc,
            content: String(args?.content ?? ""),
            digest: "sha256:fresh-digest-2",
          };
          return { action: "manual", success: true };
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Edit Hosts" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("tab", { name: "Edit Hosts" }));
    const editor = await screen.findByRole("textbox", { name: "Edit Hosts" });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_get_hosts_raw", undefined);
      expect((editor as HTMLTextAreaElement).value).toContain("127.0.0.1 localhost");
    });

    // Quick-Add entry & save -> sends expectedDigest and refreshes hosts raw document
    await user.type(screen.getByLabelText(/IP \(e\.g\./i), "185.152.64.1");
    await user.type(screen.getByLabelText(/Domain \(e\.g\./i), "cdn.example.net");
    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_save_hosts_raw", {
        content: expect.stringContaining("185.152.64.1 cdn.example.net"),
        expectedDigest: "sha256:88ad19f2",
        createBackup: true,
        flushDns: true,
      });
    });
    expect(await screen.findByText("Hosts saved")).toBeInTheDocument();

    // Validation failure retains user edits and shows inline error banner
    failNextSave = true;
    await user.type(editor, "bad broken.host\n");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "core_save_hosts_raw",
        expect.objectContaining({ expectedDigest: "sha256:fresh-digest-2" }),
      );
    });
    expect(
      await within(screen.getByRole("main")).findByRole("alert"),
    ).toHaveTextContent(/hosts syntax error on line 3/);
    expect((editor as HTMLTextAreaElement).value).toContain("bad broken.host");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("invokes core_cloudflare_refresh with and without provider, and integrates Scheduled Speed Test IPC + Diagnostics Speed column", async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          const bunny = snap.cloudflare.providers?.find((p) => p.id === "bunny");
          if (bunny) bunny.lastError = "bunny edge fetch timeout";
          return snap;
        }
        case "core_hosts_backups":
          return [];
        case "core_cloudflare_refresh":
          return structuredClone(DEMO_SNAPSHOT.cloudflare);
        case "core_speed_test_action":
          if (args?.action === "run") {
            return {
              jobId: "speed-job-1",
              kind: "probe",
              source: "speed-scheduler",
              status: "running",
              seq: 1,
              message: "Benchmarking throughput…",
              done: 0,
              total: 3,
              startedAt: "2026-12-05T00:00:00Z",
              updatedAt: "2026-12-05T00:00:00Z",
            };
          }
          return structuredClone(DEMO_SNAPSHOT.speedTestSchedule);
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Proxy" })).toBeInTheDocument();
    });

    // 1. Proxy: refresh all vs single provider (Bunny CDN) + inline lastError display
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: /CDN Edge IPs/i }));
    await user.click(screen.getByRole("button", { name: "Refresh Public Lists" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_cloudflare_refresh", undefined);
    });

    const providerTabs = screen.getByRole("tablist", { name: "CDN Edge IPs" });
    await user.click(within(providerTabs).getByRole("tab", { name: /Bunny CDN/i }));
    expect(screen.getByRole("alert")).toHaveTextContent("bunny edge fetch timeout");
    await user.click(screen.getByRole("button", { name: "Refresh Bunny CDN" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_cloudflare_refresh", { provider: "bunny" });
    });

    // 2. Settings: Scheduled Speed Test independent save + Run Now tracking returned JobSnapshot
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const intervalInputs = (await screen.findAllByLabelText("Interval (sec)"));
    const intervalInput = intervalInputs[0];
    await user.clear(intervalInput);
    await user.type(intervalInput, "1800");
    await user.click(screen.getByRole("switch", { name: "Apply fastest automatically" }));
    const saveButtons = screen.getAllByRole("button", { name: "Save" });
    expect(saveButtons[0]).toBeDisabled();
    expect(saveButtons[1]).toBeEnabled();
    expect(saveButtons[2]).toBeDisabled();
    await user.click(saveButtons[1]);

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: {
          expectedVersion: 12,
          speedTestSchedule: {
            intervalSec: 1800,
            applyOnSuccess: true,
          },
        },
      });
    });
    expect(invokeMock).not.toHaveBeenCalledWith("core_speed_test_action", { action: "start" });

    const runNowButtons = screen.getAllByRole("button", { name: "Run Now" });
    await user.click(runNowButtons[0]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_speed_test_action", { action: "run" });
    });

    // Verify tracked JobSnapshot appears on Home and speedtest.event refreshes snapshot
    await user.click(screen.getByRole("button", { name: "Home" }));
    expect(screen.getByText("Benchmarking throughput…")).toBeInTheDocument();

    const snapCallsBefore = invokeMock.mock.calls.filter(([c]) => c === "core_snapshot").length;
    act(() => {
      emitTauri("core-event", { type: "speedtest.event", payload: {} });
    });
    await waitFor(() => {
      const snapCallsAfter = invokeMock.mock.calls.filter(([c]) => c === "core_snapshot").length;
      expect(snapCallsAfter).toBeGreaterThan(snapCallsBefore);
    });

    // 3. Activity: Speed column shows formatted throughput
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByRole("columnheader", { name: "Speed" })).toBeInTheDocument();
    expect(screen.getByText("12.16 MB/s")).toBeInTheDocument();
    expect(screen.getByText("743 KB/s")).toBeInTheDocument();
  });

  it("integrates Detailed Logging IPC contracts (logLevel, logFileEnabled, core_clear_logs, desktop_logs, open_logs_folder)", async () => {
    const user = userEvent.setup();
    let logLevel = "info";
    let fileEnabled = true;

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.logging = {
            ...snap.logging!,
            level: logLevel,
            fileEnabled,
            lastError: "disk quota warning",
          };
          return snap;
        }
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [
            {
              seq: 101,
              timestamp: "2026-12-06T09:00:00.123Z",
              level: "debug",
              component: "netprobe",
              message: "Structured probe trace",
              fields: { ruleId: "github-core", latencyMs: 18.5, ip: "140.82.121.4" },
            },
          ];
        case "core_patch_config": {
          const patch = args?.patch as Record<string, unknown> | undefined;
          if (typeof patch?.logLevel === "string") logLevel = patch.logLevel;
          if (typeof patch?.logFileEnabled === "boolean") fileEnabled = patch.logFileEnabled;
          return {};
        }
        case "core_clear_logs":
          return { cleared: true };
        case "desktop_logs":
          return {
            filePath: "C:\\Users\\Test\\AppData\\Local\\NetworkHelper Desktop\\logs\\desktop.log",
            fileSize: 2048,
            ringCount: 1,
            ringCap: 500,
            entries: [
              {
                seq: 7,
                timestamp: "2026-12-06T09:00:01.000Z",
                level: "info",
                component: "core_client",
                message: "Desktop IPC channel active",
                fields: { mode: "ipc" },
              },
            ],
          };
        case "open_logs_folder":
          return "C:\\ProgramData\\NetworkHelper\\core\\logs";
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_logs", { limit: 500 });
    });

    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.click(await screen.findByRole("tab", { name: "Logs" }));

    // Renders structured fields and lastError warning badge
    expect(await screen.findByText("Structured probe trace")).toBeInTheDocument();
    expect(screen.getByTitle("ruleId=github-core")).toBeInTheDocument();
    expect(screen.getByTitle("latencyMs=18.5")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("disk quota warning");

    // 1. Verbosity change -> PATCH /api/v1/config with logLevel
    const verbosityTabs = screen.getByRole("tablist", { name: "Verbosity" });
    await user.click(within(verbosityTabs).getByRole("tab", { name: "Debug" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: { expectedVersion: 12, logLevel: "debug" },
      });
    });

    // 2. Persist to Disk switch -> PATCH /api/v1/config with logFileEnabled
    await user.click(screen.getByRole("switch", { name: "Persist to Disk" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: { expectedVersion: 12, logFileEnabled: false },
      });
    });

    // 3. Open Folder (Core) -> open_logs_folder { scope: "core" }
    await user.click(screen.getByRole("button", { name: "Open Folder" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("open_logs_folder", { scope: "core" });
    });

    // 4. Clear -> confirmation dialog -> core_clear_logs
    await user.click(screen.getByRole("button", { name: "Clear" }));
    const clearDialog = await screen.findByRole("dialog");
    await user.click(within(clearDialog).getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_clear_logs", undefined);
      expect(screen.queryByText("Structured probe trace")).not.toBeInTheDocument();
    });

    // 5. Switch to Desktop logs -> desktop_logs + Open Folder { scope: "desktop" }
    const sourceTabs = screen.getByRole("tablist", { name: "Log Source" });
    await user.click(within(sourceTabs).getByRole("tab", { name: "Desktop" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_logs", undefined);
      expect(screen.getByText("Desktop IPC channel active")).toBeInTheDocument();
    });
    expect(screen.getByTitle("mode=ipc")).toBeInTheDocument();
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Open Folder" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("open_logs_folder", { scope: "desktop" });
    });
  });

  it("handles 0-entry Direct Start toast, single-job lock across Start/Update/SpeedTest, and keeps Update+Stop visible while updating", async () => {
    const user = userEvent.setup();
    let entryCount = 0;

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.hosts.entryCount = entryCount;
          snap.hosts.entries =
            entryCount > 0
              ? [{ domain: "github.com", ip: "140.82.121.4", ruleId: "github-core" }]
              : [];
          return snap;
        }
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start" })).toBeEnabled();
    });

    // 1. Direct Start completing with 0 entries shows preview.noCandidates info toast (not appliedSuccess)
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "apply-empty-1",
          kind: "apply",
          source: "desktop",
          status: "completed",
          seq: 20,
          done: 1,
          total: 1,
          startedAt: "2026-12-06T00:00:00Z",
          updatedAt: "2026-12-06T00:00:01Z",
          report: {
            action: "apply",
            success: true,
            entryCount: 0,
          },
        },
      });
    });
    expect(
      await screen.findByText(/No enabled rules or reachable candidates/i),
    ).toBeInTheDocument();
    expect(screen.queryByText("Changes applied successfully")).not.toBeInTheDocument();

    // 2. While any Core job (e.g. probe) is active, Start AND Settings Speed Test Run Now are disabled
    act(() => {
      emitTauri("core-event", {
        type: "job.started",
        payload: {
          jobId: "probe-lock-1",
          kind: "probe",
          source: "desktop",
          status: "running",
          seq: 21,
          done: 0,
          total: 3,
          startedAt: "2026-12-06T00:00:02Z",
          updatedAt: "2026-12-06T00:00:02Z",
        },
      });
    });
    expect(screen.getByRole("button", { name: "Start" })).toBeDisabled();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    const runNowBtn = (await screen.findAllByRole("button", { name: "Run Now" }))[0];
    expect(runNowBtn).toBeDisabled();

    // Complete probe job and transition to Activated state
    entryCount = 2;
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "probe-lock-1",
          kind: "probe",
          source: "desktop",
          status: "completed",
          seq: 22,
          done: 3,
          total: 3,
          startedAt: "2026-12-06T00:00:02Z",
          updatedAt: "2026-12-06T00:00:03Z",
        },
      });
    });
    await waitFor(() => {
      expect(screen.getAllByRole("button", { name: "Run Now" })[0]).toBeEnabled();
    });

    await user.click(screen.getByRole("button", { name: "Home" }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Update" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Restore mappings" })).toBeEnabled();
    });

    // 3. When Activated and apply job starts, Hero keeps Update (disabled) + Stop (disabled), NOT Start
    act(() => {
      emitTauri("core-event", {
        type: "job.started",
        payload: {
          jobId: "apply-update-1",
          kind: "apply",
          source: "desktop",
          status: "running",
          seq: 23,
          done: 0,
          total: 2,
          startedAt: "2026-12-06T00:00:04Z",
          updatedAt: "2026-12-06T00:00:04Z",
        },
      });
    });
    expect(screen.getByRole("button", { name: "Update" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Restore mappings" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument();
  });

  it("scopes CDN refresh errors per provider, aggregates Refresh All errors, and checks ApplyOutcome on Stop and RestoreBackup", async () => {
    const user = userEvent.setup();
    let refreshMode: "fastly_ok_cf_err" | "fastly_err" | "all_multi_err" = "fastly_ok_cf_err";
    let restoreOutcome: Record<string, unknown> = {
      action: "restore",
      success: false,
      hostsCommitted: false,
      warnings: ["hosts file locked by endpoint policy"],
    };

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.hosts.entryCount = 2;
          snap.hosts.entries = [{ domain: "github.com", ip: "140.82.121.4", ruleId: "github-core" }];
          return snap;
        }
        case "core_hosts_backups":
          return structuredClone(DEMO_BACKUPS);
        case "core_logs":
          return [];
        case "core_cloudflare_refresh": {
          const pool = structuredClone(DEMO_SNAPSHOT.cloudflare);
          if (refreshMode === "fastly_ok_cf_err") {
            pool.lastError = "stale cloudflare timeout";
            const bunny = pool.providers?.find((p) => p.id === "bunny");
            if (bunny) bunny.lastError = "stale bunny 502";
          } else if (refreshMode === "fastly_err") {
            pool.lastError = "";
            const fastly = pool.providers?.find((p) => p.id === "fastly");
            if (fastly) fastly.lastError = "fastly feed 503";
          } else {
            pool.lastError = "";
            const fastly = pool.providers?.find((p) => p.id === "fastly");
            const bunny = pool.providers?.find((p) => p.id === "bunny");
            if (fastly) fastly.lastError = "fastly DNS fail";
            if (bunny) bunny.lastError = "bunny TLS fail";
          }
          return pool;
        }
        case "core_restore_hosts":
        case "core_restore_backup":
          return restoreOutcome;
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Restore mappings" })).toBeInTheDocument();
    });

    // 1. Stop failure in ApplyOutcome surfaces error toast instead of "Mappings restored"
    await user.click(screen.getByRole("button", { name: "Restore mappings" }));
    expect(await screen.findByText(/hosts file locked by endpoint policy/)).toBeInTheDocument();
    expect(screen.queryByText("Mappings restored")).not.toBeInTheDocument();

    // 2. Restore backup partialSuccess surfaces warning toast instead of plain success
    restoreOutcome = {
      action: "restore",
      success: true,
      partialSuccess: true,
      warnings: ["DNS cache flush skipped"],
    };
    await user.click(screen.getByRole("tab", { name: /Backups/i }));
    const restoreBtns = screen.getAllByRole("button", { name: "Restore" });
    await user.click(restoreBtns[restoreBtns.length - 1]);
    const confirmDialog = await screen.findByRole("dialog");
    await user.click(within(confirmDialog).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText(/DNS cache flush skipped/)).toBeInTheDocument();

    // 3. Single-provider Fastly refresh ignores unrelated stale Cloudflare/Bunny errors
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: /CDN Edge IPs/i }));
    const providerTabs = screen.getByRole("tablist", { name: "CDN Edge IPs" });
    await user.click(within(providerTabs).getByRole("tab", { name: /Fastly/i }));
    await user.click(screen.getByRole("button", { name: "Refresh Fastly" }));
    expect(await screen.findByText("Edge IPs updated")).toBeInTheDocument();
    expect(screen.queryByText(/stale cloudflare timeout/)).not.toBeInTheDocument();

    // 4. Single-provider Fastly refresh surfaces Fastly's own lastError
    refreshMode = "fastly_err";
    await user.click(screen.getByRole("button", { name: "Refresh Fastly" }));
    expect(await screen.findByText(/fastly feed 503/)).toBeInTheDocument();

    // 5. Refresh All aggregates all provider lastErrors even when top-level lastError is empty
    refreshMode = "all_multi_err";
    await user.click(screen.getByRole("button", { name: "Refresh Public Lists" }));
    expect(await screen.findByText(/fastly DNS fail.*bunny TLS fail/i)).toBeInTheDocument();
  });

  it("resets and re-hydrates logs on Core instanceId restart and resync_required, forwards server-side filters, and ignores non-desktop preview/health modals", async () => {
    const user = userEvent.setup();
    let coreLogsReply: unknown[] = [
      {
        seq: 1,
        timestamp: "2026-12-06T09:00:00Z",
        level: "info",
        component: "daemon",
        message: "Old instance boot log",
      },
    ];

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return structuredClone(coreLogsReply);
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_logs", { limit: 500 });
    });

    // Non-desktop preview & health completions MUST NOT open modals in Desktop
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "cli-preview-1",
          kind: "preview",
          source: "cli",
          status: "completed",
          seq: 30,
          done: 1,
          total: 1,
          startedAt: "2026-12-06T09:00:00Z",
          updatedAt: "2026-12-06T09:00:01Z",
          report: {
            planId: "cli-plan",
            createdAt: "2026-12-06T09:00:01Z",
            expiresAt: "2026-12-06T09:05:01Z",
            mode: "combined",
            configVersion: 12,
            rulesVersion: 8,
            hostsDigest: "sha256:cli",
            consumed: false,
            entries: [],
            changes: [{ action: "add", domain: "cli.example.com", newIp: "1.1.1.1" }],
            summary: { added: 1, replaced: 0, removed: 0, unchanged: 0 },
          },
        },
      });
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "sched-health-1",
          kind: "health",
          source: "scheduler",
          status: "completed",
          seq: 31,
          done: 1,
          total: 1,
          startedAt: "2026-12-06T09:00:00Z",
          updatedAt: "2026-12-06T09:00:01Z",
          report: { checkedAt: "2026-12-06T09:00:01Z", total: 1, healthy: 1, unhealthy: 0, items: [] },
        },
      });
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.click(await screen.findByRole("tab", { name: "Logs" }));
    expect(await screen.findByText("Old instance boot log")).toBeInTheDocument();

    // Core restart (new instanceId) resets old logs and replaces with fresh logs without seq:1 collision!
    coreLogsReply = [
      {
        seq: 1,
        timestamp: "2026-12-06T09:05:00Z",
        level: "info",
        component: "daemon",
        message: "Fresh restarted instance log",
      },
    ];
    act(() => {
      emitTauri("core-event", {
        instanceId: "nh-restarted-2",
        type: "log.entry",
        payload: {
          seq: 1,
          timestamp: "2026-12-06T09:05:00Z",
          level: "info",
          component: "daemon",
          message: "Fresh restarted instance log",
        },
      });
    });
    expect(await screen.findByText("Fresh restarted instance log")).toBeInTheDocument();
    expect(screen.queryByText("Old instance boot log")).not.toBeInTheDocument();

    // resync_required triggers clean replacement fetch
    coreLogsReply = [
      {
        seq: 50,
        timestamp: "2026-12-06T09:06:00Z",
        level: "warn",
        component: "proxy",
        message: "Post-resync warning entry",
      },
    ];
    act(() => {
      emitTauri("core-event", { instanceId: "nh-restarted-2", type: "resync_required" });
    });
    expect(await screen.findByText("Post-resync warning entry")).toBeInTheDocument();
    expect(screen.queryByText("Fresh restarted instance log")).not.toBeInTheDocument();

    // Filtering by level happens client-side over the fetched window so sibling level pill counts stay live;
    // changing component or search forwards server-side params without `level`.
    coreLogsReply = [
      {
        seq: 50,
        timestamp: "2026-12-06T09:06:00Z",
        level: "warn",
        component: "proxy",
        message: "Post-resync warning entry",
      },
      {
        seq: 51,
        timestamp: "2026-12-06T09:06:01Z",
        level: "info",
        component: "proxy",
        message: "Proxy ready info entry",
      },
    ];
    act(() => {
      emitTauri("core-event", { instanceId: "nh-restarted-2", type: "resync_required" });
    });
    expect(await screen.findByText("Proxy ready info entry")).toBeInTheDocument();

    invokeMock.mockClear();
    await user.click(screen.getByRole("button", { name: /^Warn/ }));
    expect(screen.getByText("Post-resync warning entry")).toBeInTheDocument();
    expect(screen.queryByText("Proxy ready info entry")).not.toBeInTheDocument();
    // Sibling Info and All pill counts must remain live (not drop to 0)!
    expect(screen.getByRole("button", { name: /^Info/ })).toHaveTextContent("1");
    expect(screen.getByRole("button", { name: /^All/ })).toHaveTextContent("2");
    expect(invokeMock).not.toHaveBeenCalledWith("core_logs", expect.anything());

    // Component filter still queries Core server-side (without `level`).
    const compSelect = screen.getByRole("combobox", { name: "Filter by component" });
    await user.selectOptions(compSelect, "proxy");
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_logs", {
        limit: 500,
        component: "proxy",
      });
    });
  });

  it("guards Manual Hosts Editor against initial-load truncation and requires Reload after post-save reload failure", async () => {
    const user = userEvent.setup();
    let resolveSave!: (v: unknown) => void;
    let rawCalls = 0;

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "core_get_hosts_raw":
          rawCalls += 1;
          // 1st call: initial load fails -> editor/Quick-Add/Save must stay disabled!
          if (rawCalls === 1) throw new Error("initial hosts read failed");
          // 2nd call: explicit Reload succeeds with initial digest
          if (rawCalls === 2) return structuredClone(DEMO_HOSTS_RAW);
          // 3rd call: post-save reload fails -> Save must stay disabled until Reload succeeds!
          if (rawCalls === 3) throw new Error("reload read timeout");
          // 4th call: user clicks Reload -> fresh digest returned
          return {
            ...structuredClone(DEMO_HOSTS_RAW),
            digest: "sha256:fresh-post-save",
            content: `${DEMO_HOSTS_RAW.content}\n1.1.1.1 test.local`,
          };
        case "core_save_hosts_raw":
          if (rawCalls === 2) {
            return new Promise((res) => {
              resolveSave = res;
            });
          }
          return { action: "manual", success: true };
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Edit Hosts" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("tab", { name: "Edit Hosts" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/initial hosts read failed/);

    // When initial load fails (hostsDoc === null), textarea, Quick-Add, and Save MUST be disabled
    const editor = screen.getByRole("textbox", { name: "Edit Hosts" });
    expect(editor).toBeDisabled();
    expect(screen.getByLabelText(/IP \(e\.g\./i)).toBeDisabled();
    expect(screen.getByLabelText(/Domain \(e\.g\./i)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Clicking Reload recovers cleanly and populates hosts content
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => {
      expect((editor as HTMLTextAreaElement).value).toContain("127.0.0.1 localhost");
    });
    expect(editor).toBeEnabled();

    await user.type(editor, "\n1.1.1.1 test.local");
    await user.click(screen.getByRole("button", { name: "Save" }));

    // While saving is in flight, textarea and Quick-Add controls are locked
    expect(editor).toBeDisabled();
    expect(screen.getByLabelText(/IP \(e\.g\./i)).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();

    // Finish save -> post-save reload fails -> textarea preserves edits (readOnly), Save stays DISABLED!
    await act(async () => {
      resolveSave({ action: "manual", success: true });
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(/reload read timeout/);
    expect((editor as HTMLTextAreaElement).value).toContain("1.1.1.1 test.local");
    expect(editor).toBeEnabled();
    expect(editor).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Only 1 save call happened (never sends undefined/empty expectedDigest to Core)
    expect(invokeMock.mock.calls.filter(([c]) => c === "core_save_hosts_raw")).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([c]) => c === "core_save_hosts_raw")[0][1]).toEqual(
      expect.objectContaining({ expectedDigest: "sha256:88ad19f2" }),
    );

    // Reload refreshes digest and re-enables editing & saving with the fresh digest
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => {
      expect(editor).not.toHaveAttribute("readonly");
    });
    await user.type(editor, "\n8.8.8.8 dns.local");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      const saveCalls = invokeMock.mock.calls.filter(([c]) => c === "core_save_hosts_raw");
      expect(saveCalls).toHaveLength(2);
      expect(saveCalls[1][1]).toEqual(
        expect.objectContaining({ expectedDigest: "sha256:fresh-post-save" }),
      );
    });
  });

  it("resets stale server-side log filters when LogsTab remounts after Diagnostics", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Activity" })).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.click(await screen.findByRole("tab", { name: "Logs" }));

    // Apply server-side component filter (level filtering is client-side over the fetched window)
    const compSelect = screen.getByRole("combobox", { name: "Filter by component" });
    await user.selectOptions(compSelect, "proxy");
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_logs", {
        limit: 500,
        component: "proxy",
      });
    });

    invokeMock.mockClear();

    // Leave LogsTab for Diagnostics, then return to LogsTab -> must reset server-side filter to All
    await user.click(screen.getByRole("tab", { name: "Diagnostics" }));
    await user.click(screen.getByRole("tab", { name: "Logs" }));

    await waitFor(() => {
      const logCalls = invokeMock.mock.calls.filter(([c]) => c === "core_logs");
      expect(logCalls.length).toBeGreaterThanOrEqual(1);
      expect(logCalls[logCalls.length - 1][1]).toEqual({ limit: 500 });
    });
  });

  it("surfaces localized service_access_denied error immediately without HTTP 401 snapshot loop", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return {
            ready: false,
            mode: "service",
            actionTaken: "service_access_denied",
            serviceReachable: false,
            serviceUpgradeNeeded: false,
            detail: "IPC pipe denied (os error 5)",
          };
        default:
          return {};
      }
    });

    render(<App />);
    expect(
      await screen.findByText(/Access denied to background helper/i),
    ).toBeInTheDocument();
    expect(invokeMock.mock.calls.filter(([c]) => c === "core_snapshot")).toHaveLength(0);
  });

  it("automatically checks for updates on every startup, shows a red bottom-left Download button when available, and installs verified release", async () => {
    const user = userEvent.setup();
    let resolveInstall!: (v: unknown) => void;
    const sha = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";
    // Even if an older preference tried to disable auto-check, startup must still check automatically
    localStorage.setItem("nh.autoCheckUpdates", "false");

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "check_desktop_update":
          return {
            currentVersion: "1.5.7",
            latestVersion: "1.6.0",
            updateAvailable: true,
            releaseName: "NetworkHelper Desktop v1.6.0",
            releaseNotes: "Highlights:\n- Faster startup\n<img src=x onerror=alert(1)>",
            publishedAt: "2026-12-10T10:00:00Z",
            releaseUrl: "https://github.com/Codfish789/NetworkHelper-Desktop/releases/tag/v1.6.0",
            assetName: "NetworkHelper.Desktop_1.6.0_x64-setup.exe",
            assetSize: 18_874_368,
            sha256: sha,
            checksumProvided: true,
            checksumVerified: false,
            signatureVerified: false,
            canDownload: true,
            canAutoInstall: true,
            checkedAt: "2026-12-10T10:05:00Z",
            noReleaseYet: false,
          };
        case "download_and_install_update":
          return new Promise((res) => {
            resolveInstall = res;
          });
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
    });

    // Startup automatically checks for updates and renders the compact Download icon button in the bottom-left sidebar
    const sidebar = screen.getByRole("complementary");
    const downloadBtn = await within(sidebar).findByRole("button", { name: "Download v1.6.0" });
    expect(downloadBtn.className).toContain("bg-[var(--primary)]");
    expect(downloadBtn.className).not.toContain("bg-[var(--danger)]");
    expect(within(sidebar).queryByRole("button", { name: "Check for Updates" })).not.toBeInTheDocument();
    expect(invokeMock.mock.calls.filter(([c]) => c === "check_desktop_update")).toHaveLength(1);

    // Clicking the bottom-left Download button opens UpdateModal directly without redundant re-checking
    await user.click(downloadBtn);

    const dialog = await screen.findByRole("dialog");
    expect(document.activeElement).toBe(dialog);
    // Auto-install preference lives in Settings only, not inside the update modal
    expect(
      within(dialog).queryByRole("switch", { name: "Automatically download & install updates" }),
    ).not.toBeInTheDocument();
    // Only the header X close button exists (no duplicate footer Close button)
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(1);
    expect(invokeMock.mock.calls.filter(([c]) => c === "check_desktop_update")).toHaveLength(1);
    expect(await within(dialog).findByText("v1.6.0 available")).toBeInTheDocument();
    // Signature/SHA hash badges are hidden from the minimal modal UI
    expect(within(dialog).queryByText(/SHA-256 checksum provided/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Signature verified/)).not.toBeInTheDocument();
    // Release notes start collapsed by default and render strictly as escaped plain text when expanded (no <img> element created)
    const notesToggle = within(dialog).getByRole("button", { name: "Release Notes" });
    expect(notesToggle).toHaveAttribute("aria-expanded", "false");
    const notesPanel = document.getElementById(notesToggle.getAttribute("aria-controls")!);
    expect(notesPanel).toHaveAttribute("data-open", "false");
    expect(notesPanel).toHaveAttribute("aria-hidden", "true");
    await user.click(notesToggle);
    expect(notesToggle).toHaveAttribute("aria-expanded", "true");
    expect(notesPanel).toHaveAttribute("data-open", "true");
    expect(notesPanel).toHaveAttribute("aria-hidden", "false");
    expect(within(dialog).getByText(/<img src=x onerror=alert\(1\)>/)).toBeInTheDocument();
    expect(dialog.querySelector("img")).toBeNull();

    // Start Download & Install and emit live update-progress events
    await user.click(within(dialog).getByRole("button", { name: "Download & Install" }));
    expect(invokeMock).toHaveBeenCalledWith("download_and_install_update", {
      expectedVersion: "1.6.0",
      silent: false,
    });

    act(() => {
      emitTauri("update-progress", {
        stage: "downloading",
        downloadedBytes: 9_437_184,
        totalBytes: 18_874_368,
        percent: 50,
      });
    });
    expect(await within(dialog).findByText(/50%/)).toBeInTheDocument();

    act(() => {
      emitTauri("update-progress", {
        stage: "verifying",
        downloadedBytes: 18_874_368,
        totalBytes: 18_874_368,
        percent: 100,
      });
    });
    expect(await within(dialog).findByText("Verifying SHA-256…")).toBeInTheDocument();

    await act(async () => {
      resolveInstall({
        version: "1.6.0",
        assetName: "NetworkHelper.Desktop_1.6.0_x64-setup.exe",
        sha256: sha,
        installerPath: "C:\\Users\\Test\\AppData\\Local\\NetworkHelper Desktop\\updates\\setup.exe",
        launched: true,
        shouldExit: true,
        checksumVerified: true,
        signatureVerified: false,
        reusedCached: false,
      });
    });
    expect(
      await screen.findByText(/Installer launched\. Closing to update/i),
    ).toBeInTheDocument();
    // When shouldExit is true, updateInstalling MUST stay locked during the delayed exit window!
    expect(within(dialog).getByRole("button", { name: "Download & Install" })).toBeDisabled();
    const closeBtns = within(dialog).getAllByRole("button", { name: "Close" });
    expect(closeBtns[closeBtns.length - 1]).toBeDisabled();
  });

  it("auto-refreshes snapshot on VERSION_CONFLICT in runAction and keeps Settings Download Update clickable while installing", async () => {
    const user = userEvent.setup();
    let patchCalls = 0;
    let snapshotCalls = 0;
    let resolveInstall!: (v: unknown) => void;
    const sha = "b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90a1";

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          snapshotCalls += 1;
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.configVersion = snapshotCalls > 1 ? 13 : 12;
          return snap;
        }
        case "core_patch_config":
          patchCalls += 1;
          if (patchCalls === 1) {
            throw new Error("[VERSION_CONFLICT] expected configVersion 12, actual 13");
          }
          return {};
        case "check_desktop_update":
          return {
            currentVersion: "1.5.7",
            latestVersion: "1.6.0",
            updateAvailable: true,
            assetName: "NetworkHelper.Desktop_1.6.0_aarch64.dmg",
            assetSize: 18_000_000,
            sha256: sha,
            checksumProvided: true,
            checksumVerified: false,
            signatureVerified: false,
            canDownload: true,
            canAutoInstall: true,
            checkedAt: "2026-12-10T10:05:00Z",
            noReleaseYet: false,
          };
        case "download_and_install_update":
          return new Promise((res) => {
            resolveInstall = res;
          });
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Hosts Optimize" })).toBeInTheDocument();
    });
    const beforeConflictSnaps = snapshotCalls;

    // 1. Trigger VERSION_CONFLICT -> runAction catch path MUST automatically trigger refreshSnapshot()
    await user.click(screen.getByRole("tab", { name: "Hosts Optimize" }));
    expect(await screen.findByText(/VERSION_CONFLICT/)).toBeInTheDocument();
    await waitFor(() => {
      expect(snapshotCalls).toBeGreaterThan(beforeConflictSnaps);
    });

    // 2. While download_and_install_update is in flight, clicking Settings -> Download Update stays enabled and re-opens UpdateModal
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const settingsDownloadBtn = await screen.findByRole("button", { name: "Download Update" });
    await user.click(settingsDownloadBtn);

    const modal = await screen.findByRole("dialog");
    await user.click(within(modal).getByRole("button", { name: "Download & Install" }));
    // Close shouldn't be clickable while installing, so test SettingsPage button enabled state directly via non-exiting completion
    await act(async () => {
      resolveInstall({
        version: "1.6.0",
        assetName: "NetworkHelper.Desktop_1.6.0_aarch64.dmg",
        sha256: sha,
        installerPath: "/tmp/setup.dmg",
        launched: true,
        shouldExit: false,
        checksumVerified: true,
        signatureVerified: false,
        reusedCached: false,
      });
    });
    // When shouldExit is false (macOS/Linux), updateInstalling unlocks cleanly!
    await waitFor(() => {
      expect(within(modal).getByRole("button", { name: "Download & Install" })).toBeEnabled();
    });
  });

  it("hides bottom-left update controls when up to date and runs manual Check for Updates from Settings", async () => {
    const user = userEvent.setup();
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "check_desktop_update":
          return {
            currentVersion: "1.11.0",
            latestVersion: "1.11.0",
            updateAvailable: false,
            checksumProvided: false,
            checksumVerified: false,
            signatureVerified: false,
            canDownload: false,
            canAutoInstall: false,
            checkedAt: "2026-12-10T10:05:00Z",
            noReleaseYet: false,
          };
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(invokeMock.mock.calls.filter(([c]) => c === "check_desktop_update")).toHaveLength(1);
    });

    // Bottom-left sidebar has no manual Check for Updates button and no Download button when up to date
    const sidebar = screen.getByRole("complementary");
    expect(within(sidebar).getByText("v1.11.0")).toBeInTheDocument();
    expect(within(sidebar).queryByRole("button", { name: /Check for Updates/i })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole("button", { name: /Download/i })).not.toBeInTheDocument();

    // Manual Check for Updates lives in Settings and triggers a fresh check
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByText("Up to date")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Check for Updates" }));

    await waitFor(() => {
      expect(invokeMock.mock.calls.filter(([c]) => c === "check_desktop_update")).toHaveLength(2);
    });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Software Updates")).toBeInTheDocument();
    expect(within(dialog).getByText("Up to date")).toBeInTheDocument();
  });

  it("preserves dirty draft baseVersion across background refreshes, auto-rebases disjoint concurrent edits, and prompts on same-field conflicts across settings groups", async () => {
    const user = userEvent.setup();
    let configVersion = 12;
    const serverConfig = {
      scheduler: { autoStart: false, refreshIntervalSec: 1800, healthCheckSec: 300, refreshOnStartup: true },
      speedTestSchedule: { enabled: true, intervalSec: 3600, applyOnSuccess: false },
      ipAutoUpdate: {
        enabled: true,
        intervalSec: 3600,
        attemptsPerInterval: 3,
        retryBackoffSec: 30,
        refreshCloudflarePool: true,
        probeOnUpdate: true,
        applyOnUpdate: false,
        customFeedUrls: [] as string[],
      },
      logging: { level: "info", fileEnabled: true, maxFileMB: 10, maxBackups: 5 },
    };

    const buildSnap = () => {
      const snap = structuredClone(DEMO_SNAPSHOT);
      snap.configVersion = configVersion;
      snap.config = {
        ...snap.config,
        scheduler: { ...serverConfig.scheduler },
        speedTestSchedule: { ...serverConfig.speedTestSchedule },
        ipAutoUpdate: { ...serverConfig.ipAutoUpdate },
        logging: { ...serverConfig.logging },
      };
      snap.scheduler = {
        ...snap.scheduler,
        running: false,
        refreshIntervalSec: serverConfig.scheduler.refreshIntervalSec,
        healthCheckSec: serverConfig.scheduler.healthCheckSec,
      };
      snap.speedTestSchedule = {
        ...snap.speedTestSchedule!,
        running: serverConfig.speedTestSchedule.enabled,
        enabled: serverConfig.speedTestSchedule.enabled,
        intervalSec: serverConfig.speedTestSchedule.intervalSec,
        applyOnSuccess: serverConfig.speedTestSchedule.applyOnSuccess,
      };
      snap.ipAutoUpdate = {
        ...snap.ipAutoUpdate!,
        running: serverConfig.ipAutoUpdate.enabled,
        enabled: serverConfig.ipAutoUpdate.enabled,
        intervalSec: serverConfig.ipAutoUpdate.intervalSec,
        attemptsPerInterval: serverConfig.ipAutoUpdate.attemptsPerInterval,
        retryBackoffSec: serverConfig.ipAutoUpdate.retryBackoffSec,
        probeOnUpdate: serverConfig.ipAutoUpdate.probeOnUpdate,
        applyOnUpdate: serverConfig.ipAutoUpdate.applyOnUpdate,
      };
      snap.logging = {
        ...snap.logging!,
        level: serverConfig.logging.level,
        fileEnabled: serverConfig.logging.fileEnabled,
      };
      return snap;
    };

    const patchLog: Record<string, unknown>[] = [];
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return buildSnap();
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "core_patch_config": {
          const patch = (args?.patch ?? {}) as Record<string, unknown>;
          patchLog.push(structuredClone(patch));
          if (patch.expectedVersion !== configVersion) {
            throw new Error(
              `[VERSION_CONFLICT] expected configVersion ${String(patch.expectedVersion)}, actual ${configVersion}`,
            );
          }
          if (typeof patch.refreshIntervalSec === "number") {
            serverConfig.scheduler.refreshIntervalSec = patch.refreshIntervalSec;
          }
          if (typeof patch.healthCheckSec === "number") {
            serverConfig.scheduler.healthCheckSec = patch.healthCheckSec;
          }
          if (typeof patch.autoStart === "boolean") {
            serverConfig.scheduler.autoStart = patch.autoStart;
          }
          if (patch.speedTestSchedule && typeof patch.speedTestSchedule === "object") {
            Object.assign(serverConfig.speedTestSchedule, patch.speedTestSchedule);
          }
          if (patch.ipAutoUpdate && typeof patch.ipAutoUpdate === "object") {
            Object.assign(serverConfig.ipAutoUpdate, patch.ipAutoUpdate);
          }
          if (typeof patch.logLevel === "string") {
            serverConfig.logging.level = patch.logLevel;
          }
          if (typeof patch.logFileEnabled === "boolean") {
            serverConfig.logging.fileEnabled = patch.logFileEnabled;
          }
          configVersion += 1;
          return { version: configVersion };
        }
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Settings" }));

    // 1. Disjoint Speed Test edit: Client A edits only intervalSec while Client B enables applyOnSuccess (v12 -> v13)
    const speedIntervalInput = (await screen.findAllByLabelText("Interval (sec)"))[0];
    fireEvent.change(speedIntervalInput, { target: { value: "1800" } });

    // Simulate Client B saving applyOnSuccess=true and triggering background snapshot refresh before Client A saves
    serverConfig.speedTestSchedule.applyOnSuccess = true;
    configVersion = 13;
    act(() => {
      emitTauri("core-event", { type: "config.updated", payload: { version: 13 } });
    });
    await waitFor(() => {
      expect(invokeMock.mock.calls.filter(([c]) => c === "core_snapshot").length).toBeGreaterThanOrEqual(2);
    });

    // Client A clicks Save -> must still submit expectedVersion=12 (never silently bumped to 13!), receive VERSION_CONFLICT,
    // auto-rebase to v13, and retry with ONLY intervalSec=1800 so BOTH edits survive!
    const saveButtons = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveButtons[1]);

    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 12, speedTestSchedule: { intervalSec: 1800 } },
        { expectedVersion: 13, speedTestSchedule: { intervalSec: 1800 } },
      ]);
    });
    expect(serverConfig.speedTestSchedule).toEqual({
      enabled: true,
      intervalSec: 1800,
      applyOnSuccess: true,
    });
    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "Apply fastest automatically" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(saveButtons[1]).toBeDisabled();
    });

    // 2. True same-field conflict on Speed Test intervalSec: Client A edits 1800 -> 2400 while Client B edits 1800 -> 900 and disables applyOnSuccess (v14 -> v15)
    patchLog.length = 0;
    fireEvent.change(speedIntervalInput, { target: { value: "2400" } });

    serverConfig.speedTestSchedule.intervalSec = 900;
    serverConfig.speedTestSchedule.applyOnSuccess = false;
    configVersion = 15;

    await user.click(saveButtons[1]);

    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 14, speedTestSchedule: { intervalSec: 2400 } },
      ]);
    });
    // Client B's value MUST NOT be silently overwritten, Client A's draft 2400 is preserved, non-conflicting applyOnSuccess=false merged, and conflict banner shown!
    expect(serverConfig.speedTestSchedule.intervalSec).toBe(900);
    expect(speedIntervalInput).toHaveValue(2400);
    expect(screen.getByRole("switch", { name: "Apply fastest automatically" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    expect(saveButtons[1]).toBeEnabled();
    expect(await screen.findByText(/Another client updated Interval \(sec\)/i)).toBeInTheDocument();

    // Explicit second Save overrides cleanly against v15 without touching applyOnSuccess
    await user.click(saveButtons[1]);
    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 14, speedTestSchedule: { intervalSec: 2400 } },
        { expectedVersion: 15, speedTestSchedule: { intervalSec: 2400 } },
      ]);
    });
    expect(serverConfig.speedTestSchedule).toEqual({
      enabled: true,
      intervalSec: 2400,
      applyOnSuccess: false,
    });

    // 3. Scheduler disjoint rebase: Client A edits healthCheckSec while Client B edits refreshIntervalSec (v16 -> v17)
    patchLog.length = 0;
    const healthInput = screen.getByLabelText("Health interval (sec)");
    fireEvent.change(healthInput, { target: { value: "600" } });

    serverConfig.scheduler.refreshIntervalSec = 900;
    configVersion = 17;
    await user.click(saveButtons[0]);

    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 16, healthCheckSec: 600 },
        { expectedVersion: 17, healthCheckSec: 600 },
      ]);
    });
    expect(serverConfig.scheduler).toMatchObject({
      autoStart: false,
      refreshIntervalSec: 900,
      healthCheckSec: 600,
    });

    // 4. IP Auto-Update disjoint rebase: Client A edits applyOnUpdate while Client B edits intervalSec (v18 -> v19)
    patchLog.length = 0;
    await user.click(screen.getByRole("switch", { name: "Auto-apply" }));
    serverConfig.ipAutoUpdate.intervalSec = 7200;
    configVersion = 19;
    await user.click(saveButtons[2]);

    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 18, ipAutoUpdate: { applyOnUpdate: true } },
        { expectedVersion: 19, ipAutoUpdate: { applyOnUpdate: true } },
      ]);
    });
    expect(serverConfig.ipAutoUpdate).toMatchObject({
      intervalSec: 7200,
      applyOnUpdate: true,
    });

    // 5. Logging settings disjoint rebase + true same-field conflict in Activity -> Logs
    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.click(await screen.findByRole("tab", { name: "Logs" }));

    // Disjoint: Client B disables file logging (v20 -> v21), Client A switches verbosity to Debug
    patchLog.length = 0;
    serverConfig.logging.fileEnabled = false;
    configVersion = 21;
    const verbosityTabs = screen.getByRole("tablist", { name: "Verbosity" });
    await user.click(within(verbosityTabs).getByRole("tab", { name: "Debug" }));

    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 20, logLevel: "debug" },
        { expectedVersion: 21, logLevel: "debug" },
      ]);
    });
    expect(serverConfig.logging).toMatchObject({ level: "debug", fileEnabled: false });

    // True conflict: Client B changes logLevel to "warn" (v22 -> v23), Client A clicks "Error"
    patchLog.length = 0;
    serverConfig.logging.level = "warn";
    configVersion = 23;
    await user.click(within(verbosityTabs).getByRole("tab", { name: "Error" }));

    await waitFor(() => {
      expect(patchLog).toEqual([{ expectedVersion: 22, logLevel: "error" }]);
    });
    expect(serverConfig.logging.level).toBe("warn");
    expect(await screen.findByText(/Another client updated Verbosity/i)).toBeInTheDocument();
  });

  it("enforces scheduler validation bounds without silent clamping, preserves 0 intervals, and separates autoStart from running state", async () => {
    const user = userEvent.setup();
    let configVersion = 12;
    let schedulerRunning = false;
    let runtimeRefresh = 123;
    let runtimeHealth = 456;
    const cfgSched = {
      autoStart: false,
      refreshIntervalSec: 0,
      healthCheckSec: 300,
      refreshOnStartup: true,
    };

    const patchLog: Record<string, unknown>[] = [];
    const schedActions: unknown[] = [];

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.configVersion = configVersion;
          snap.config = {
            ...snap.config,
            scheduler: { ...cfgSched },
          };
          snap.scheduler = {
            ...snap.scheduler,
            running: schedulerRunning,
            refreshIntervalSec: runtimeRefresh,
            healthCheckSec: runtimeHealth,
          };
          return snap;
        }
        case "core_patch_config": {
          const patch = (args?.patch ?? {}) as Record<string, unknown>;
          patchLog.push(structuredClone(patch));
          if (typeof patch.refreshIntervalSec === "number") cfgSched.refreshIntervalSec = patch.refreshIntervalSec;
          if (typeof patch.healthCheckSec === "number") cfgSched.healthCheckSec = patch.healthCheckSec;
          if (typeof patch.autoStart === "boolean") cfgSched.autoStart = patch.autoStart;
          configVersion += 1;
          return { version: configVersion };
        }
        case "core_scheduler_action": {
          schedActions.push(structuredClone(args));
          if (args?.action === "stop") {
            schedulerRunning = false;
          } else if (args?.action === "start") {
            schedulerRunning = true;
            const payload = args?.payload as Record<string, number> | undefined;
            runtimeRefresh = payload?.refreshIntervalSec ?? cfgSched.refreshIntervalSec;
            runtimeHealth = payload?.healthCheckSec ?? cfgSched.healthCheckSec;
          }
          return {};
        }
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Settings" }));

    // 1. Initial inputs come from snapshot.config.scheduler (0 and 300), NOT stale stopped runtime values (123 and 456)
    const refreshInput = await screen.findByLabelText("Refresh interval (sec)");
    const healthInput = screen.getByLabelText("Health interval (sec)");
    const schedSwitch = screen.getByRole("switch", { name: "Auto-start" });
    expect(refreshInput).toHaveValue(0);
    expect(healthInput).toHaveValue(300);
    expect(schedSwitch).toHaveAttribute("aria-checked", "false");

    // 2. Editing healthCheckSec from 300 -> 600 preserves refreshIntervalSec=0 (never rewritten to 60!) and NEVER starts stopped scheduler
    await user.clear(healthInput);
    await user.type(healthInput, "600");
    const saveButtons = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveButtons[0]);

    await waitFor(() => {
      expect(patchLog).toEqual([{ expectedVersion: 12, healthCheckSec: 600 }]);
    });
    expect(cfgSched).toMatchObject({ autoStart: false, refreshIntervalSec: 0, healthCheckSec: 600 });
    expect(schedActions).toEqual([]);
    expect(refreshInput).toHaveValue(0);

    // 3. Pair 600/0 preserves healthCheckSec=0 and boundary values 10 and 604800 pass untouched without clamping to 86400
    patchLog.length = 0;
    await user.clear(refreshInput);
    await user.type(refreshInput, "600");
    await user.clear(healthInput);
    await user.type(healthInput, "0");
    await user.click(saveButtons[0]);
    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 13, refreshIntervalSec: 600, healthCheckSec: 0 },
      ]);
    });

    patchLog.length = 0;
    await user.clear(refreshInput);
    await user.type(refreshInput, "10");
    await user.clear(healthInput);
    await user.type(healthInput, "604800");
    await user.click(saveButtons[0]);
    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 14, refreshIntervalSec: 10, healthCheckSec: 604800 },
      ]);
    });

    // 4. Invalid scheduler values (5, 700000, and 0/0 with autoStart=true) show inline validation alert and do NOT invoke patch API
    patchLog.length = 0;
    await user.clear(refreshInput);
    await user.type(refreshInput, "5");
    await user.click(saveButtons[0]);
    expect(screen.getByRole("alert")).toHaveTextContent(/0 or 10–604800/i);
    expect(patchLog).toEqual([]);

    await user.clear(refreshInput);
    await user.type(refreshInput, "700000");
    await user.click(saveButtons[0]);
    expect(screen.getByRole("alert")).toHaveTextContent(/0 or 10–604800/i);
    expect(patchLog).toEqual([]);

    await user.clear(refreshInput);
    await user.type(refreshInput, "0");
    await user.clear(healthInput);
    await user.type(healthInput, "0");
    await user.click(schedSwitch); // autoStart = true
    await user.click(saveButtons[0]);
    expect(screen.getByRole("alert")).toHaveTextContent(/interval > 0/i);
    expect(patchLog).toEqual([]);

    // 5. Turning autoStart=false allows 0/0 cleanly without starting scheduler
    await user.click(schedSwitch); // autoStart = false
    await user.click(saveButtons[0]);
    await waitFor(() => {
      expect(patchLog).toEqual([
        { expectedVersion: 15, refreshIntervalSec: 0, healthCheckSec: 0 },
      ]);
    });
    expect(schedActions).toEqual([]);
  }, 10000);

  it("controls scheduler runtime separately from autoStart, shows live override badge, and enforces IP auto-update bounds without clamping", async () => {
    const user = userEvent.setup();
    let configVersion = 12;
    let schedulerRunning = false;
    let runtimeRefresh = 120;
    let runtimeHealth = 45;
    const cfgSched = {
      autoStart: false,
      refreshIntervalSec: 0,
      healthCheckSec: 600,
      refreshOnStartup: true,
    };
    const cfgIp = {
      enabled: true,
      intervalSec: 3600,
      attemptsPerInterval: 3,
      retryBackoffSec: 30,
      refreshCloudflarePool: true,
      probeOnUpdate: true,
      applyOnUpdate: false,
      customFeedUrls: [] as string[],
    };

    const patchLog: Record<string, unknown>[] = [];
    const schedActions: unknown[] = [];

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.configVersion = configVersion;
          snap.config = {
            ...snap.config,
            scheduler: { ...cfgSched },
            ipAutoUpdate: { ...cfgIp },
          };
          snap.scheduler = {
            ...snap.scheduler,
            running: schedulerRunning,
            refreshIntervalSec: runtimeRefresh,
            healthCheckSec: runtimeHealth,
          };
          snap.ipAutoUpdate = {
            ...snap.ipAutoUpdate!,
            running: cfgIp.enabled,
            enabled: cfgIp.enabled,
            intervalSec: cfgIp.intervalSec,
            attemptsPerInterval: cfgIp.attemptsPerInterval,
            retryBackoffSec: cfgIp.retryBackoffSec,
            probeOnUpdate: cfgIp.probeOnUpdate,
            applyOnUpdate: cfgIp.applyOnUpdate,
          };
          return snap;
        }
        case "core_patch_config": {
          const patch = (args?.patch ?? {}) as Record<string, unknown>;
          patchLog.push(structuredClone(patch));
          if (typeof patch.refreshIntervalSec === "number") cfgSched.refreshIntervalSec = patch.refreshIntervalSec;
          if (typeof patch.healthCheckSec === "number") cfgSched.healthCheckSec = patch.healthCheckSec;
          if (typeof patch.autoStart === "boolean") cfgSched.autoStart = patch.autoStart;
          if (patch.ipAutoUpdate && typeof patch.ipAutoUpdate === "object") {
            Object.assign(cfgIp, patch.ipAutoUpdate);
          }
          configVersion += 1;
          return { version: configVersion };
        }
        case "core_scheduler_action": {
          schedActions.push(structuredClone(args));
          if (args?.action === "stop") {
            schedulerRunning = false;
          } else if (args?.action === "start") {
            schedulerRunning = true;
          }
          return {};
        }
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Settings" })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: "Settings" }));

    const saveButtons = (await screen.findAllByRole("button", { name: "Save" }));
    const schedSwitch = screen.getByRole("switch", { name: "Auto-start" });
    const healthInput = screen.getByLabelText("Health interval (sec)");

    // 1. Toggling autoStart alone while stopped preserves unrelated fields and does NOT start the scheduler
    await user.click(schedSwitch); // autoStart = true
    await user.click(saveButtons[0]);
    await waitFor(() => {
      expect(patchLog).toEqual([{ expectedVersion: 12, autoStart: true }]);
    });
    expect(schedActions).toEqual([]);

    // 2. Starting runtime scheduler separately exposes live runtime override badge when runtime differs from config
    await user.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() => {
      expect(schedActions).toEqual([{ action: "start", payload: undefined }]);
    });
    expect(
      await screen.findByText(/Override: refresh 120s, health 45s/i),
    ).toBeInTheDocument();

    // 3. While running, saving 0/0 with autoStart=false calls stop (never start!)
    schedActions.length = 0;
    await user.click(schedSwitch); // autoStart = false
    await user.clear(healthInput);
    await user.type(healthInput, "0");
    await user.click(saveButtons[0]);
    await waitFor(() => {
      expect(schedActions).toEqual([{ action: "stop", payload: undefined }]);
    });

    // 4. IP Auto-Update boundaries (60 and 604800 seconds) pass untouched without clamping; invalid attempts/backoff rejected inline
    patchLog.length = 0;
    const ipIntervalInput = screen.getAllByLabelText("Interval (sec)")[1];
    await user.clear(ipIntervalInput);
    await user.type(ipIntervalInput, "60");
    await user.click(saveButtons[2]);
    await waitFor(() => {
      expect(patchLog).toEqual([{ expectedVersion: 14, ipAutoUpdate: { intervalSec: 60 } }]);
    });

    patchLog.length = 0;
    await user.clear(ipIntervalInput);
    await user.type(ipIntervalInput, "604800");
    await user.click(saveButtons[2]);
    await waitFor(() => {
      expect(patchLog).toEqual([{ expectedVersion: 15, ipAutoUpdate: { intervalSec: 604800 } }]);
    });

    patchLog.length = 0;
    const ipAttemptsInput = screen.getByLabelText("Attempts");
    await user.clear(ipAttemptsInput);
    await user.type(ipAttemptsInput, "121");
    await user.click(saveButtons[2]);
    expect(screen.getByRole("alert")).toHaveTextContent(/1–120/i);
    expect(patchLog).toEqual([]);

    const ipBackoffInput = screen.getByLabelText("Backoff (sec)");
    await user.clear(ipAttemptsInput);
    await user.type(ipAttemptsInput, "5");
    await user.clear(ipBackoffInput);
    await user.type(ipBackoffInput, "3601");
    await user.click(saveButtons[2]);
    expect(screen.getByRole("alert")).toHaveTextContent(/0–3600/i);
    expect(patchLog).toEqual([]);
  }, 10000);

  it("handles hostsCommitted partialSuccess outcomes cleanly across manual save, restore, preview commit, and async apply, and locks Save on post-commit reload failure", async () => {
    const user = userEvent.setup();
    let rawCalls = 0;
    let failReloadAfterPartial = false;
    let hostsDoc = structuredClone(DEMO_HOSTS_RAW);
    let saveOutcome: Record<string, unknown> = {
      action: "manual",
      success: false,
      hostsCommitted: true,
      partialSuccess: true,
      flush: { status: "failed", error: "dns responder unavailable" },
      stateError: "state.json write denied",
      warnings: [
        "DNS cache flush failed: dns responder unavailable",
        "state.json update failed: state.json write denied",
      ],
    };
    let restoreOutcome: Record<string, unknown> = {
      action: "restore",
      success: false,
      hostsCommitted: true,
      partialSuccess: true,
      stateError: "state persistence warning",
      warnings: ["state.json update failed: state persistence warning"],
    };
    let commitOutcome: Record<string, unknown> = {
      action: "apply",
      success: false,
      hostsCommitted: true,
      partialSuccess: true,
      flush: { status: "failed", error: "preview dns flush failed" },
      warnings: ["DNS cache flush failed: preview dns flush failed"],
    };

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot": {
          const snap = structuredClone(DEMO_SNAPSHOT);
          snap.hosts.entryCount = 2;
          snap.hosts.entries = [{ domain: "github.com", ip: "140.82.121.4", ruleId: "github-core" }];
          return snap;
        }
        case "core_hosts_backups":
          return structuredClone(DEMO_BACKUPS);
        case "core_logs":
          return [];
        case "core_get_hosts_raw":
          rawCalls += 1;
          if (failReloadAfterPartial) {
            throw new Error("hosts post-commit read failed");
          }
          return structuredClone(hostsDoc);
        case "core_save_hosts_raw":
          if (saveOutcome.hostsCommitted !== false) {
            hostsDoc = {
              ...hostsDoc,
              content: String(args?.content ?? ""),
              digest: `sha256:committed-${rawCalls + 1}`,
            };
          }
          return structuredClone(saveOutcome);
        case "core_restore_hosts":
        case "core_restore_backup":
          return structuredClone(restoreOutcome);
        case "core_commit_preview":
          return structuredClone(commitOutcome);
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "Edit Hosts" })).toBeInTheDocument();
    });

    // 1. Manual hosts save with hostsCommitted=true, partialSuccess=true, success=false -> warning (NOT Action failed!) AND reloads fresh digest!
    await user.click(screen.getByRole("tab", { name: "Edit Hosts" }));
    const editor = await screen.findByRole("textbox", { name: "Edit Hosts" });
    await waitFor(() => {
      expect((editor as HTMLTextAreaElement).value).toContain("127.0.0.1 localhost");
    });
    await user.type(editor, "\n1.1.1.1 partial.example.com");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(
      await screen.findByText(/Hosts saved with warnings:.*dns responder unavailable/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Action failed:/i)).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/state\.json update failed: state\.json write denied/i);

    // 2. Subsequent save proves updated digest (`sha256:committed-2`) was captured from the post-commit reload;
    //    now simulate post-commit reload failing -> preserves editor text and disables Save until Reload!
    failReloadAfterPartial = true;
    await user.type(editor, "\n8.8.8.8 reload-fail.example.com");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const saveCalls = invokeMock.mock.calls.filter(([c]) => c === "core_save_hosts_raw");
      expect(saveCalls).toHaveLength(2);
      expect(saveCalls[1][1]).toEqual(
        expect.objectContaining({ expectedDigest: "sha256:committed-2" }),
      );
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(/hosts post-commit read failed/i);
    expect((editor as HTMLTextAreaElement).value).toContain("8.8.8.8 reload-fail.example.com");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();

    // Recover via Reload, then verify uncommitted failure (hostsCommitted=false) keeps old digest & does not reload
    failReloadAfterPartial = false;
    await user.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => {
      expect(editor).not.toHaveAttribute("readonly");
    });
    const rawCallsBeforeFail = rawCalls;
    saveOutcome = {
      action: "manual",
      success: false,
      hostsCommitted: false,
      warnings: ["hosts write permission denied"],
    };
    await user.type(editor, "\n9.9.9.9 failed-write.example.com");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Action failed: hosts write permission denied/i)).toBeInTheDocument();
    expect(rawCalls).toBe(rawCallsBeforeFail);
    expect((editor as HTMLTextAreaElement).value).toContain("9.9.9.9 failed-write.example.com");

    // 3. Restore (Stop) with hostsCommitted=true, partialSuccess=true, success=false -> warning toast (not Action failed!)
    await user.click(screen.getByRole("button", { name: "Restore mappings" }));
    expect(await screen.findByText(/Applied with warnings:.*state persistence warning/i)).toBeInTheDocument();

    // 4. Async apply job completing with hostsCommitted=true, partialSuccess=true, success=false -> warning toast!
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "async-partial-1",
          kind: "apply",
          source: "desktop",
          status: "completed",
          seq: 41,
          done: 1,
          total: 1,
          startedAt: "2026-12-12T00:00:02Z",
          updatedAt: "2026-12-12T00:00:03Z",
          report: {
            action: "apply",
            success: false,
            hostsCommitted: true,
            partialSuccess: true,
            stateError: "async state file locked",
            warnings: ["state.json update failed: async state file locked"],
          },
        },
      });
    });
    expect(await screen.findByText(/Applied with warnings:.*async state file locked/i)).toBeInTheDocument();

    // 6. Restore Backup with hostsCommitted=true, partialSuccess=true, success=false -> warning toast & closes confirm dialog!
    restoreOutcome = {
      action: "restore",
      success: false,
      hostsCommitted: true,
      partialSuccess: true,
      flush: { status: "failed", error: "backup flush warning" },
      warnings: ["DNS cache flush failed: backup flush warning"],
    };
    await user.click(screen.getByRole("tab", { name: /Backups/i }));
    const restoreBtns = screen.getAllByRole("button", { name: "Restore" });
    await user.click(restoreBtns[restoreBtns.length - 1]);
    const confirmDialog = await screen.findByRole("dialog");
    await user.click(within(confirmDialog).getByRole("button", { name: "Restore" }));
    expect(await screen.findByText(/Applied with warnings:.*backup flush warning/i)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
  }, 10000);

  it("discards delayed full and incremental log queries after logs.cleared and manual clear while preserving new post-clear live SSE entries", async () => {
    const user = userEvent.setup();
    const pendingLogResolvers: Array<(entries: unknown[]) => void> = [];

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
          return [];
        case "core_clear_logs":
          return { cleared: true };
        case "core_logs":
          return new Promise((resolve) => {
            pendingLogResolvers.push(resolve);
          });
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Activity" })).toBeInTheDocument();
      // Initial boot full log query is in flight
      expect(pendingLogResolvers.length).toBeGreaterThanOrEqual(1);
    });

    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.click(await screen.findByRole("tab", { name: "Logs" }));

    // 1. While full log query is in flight, `logs.cleared` arrives followed by a brand-new post-clear live SSE log entry!
    const delayedFullResolve = pendingLogResolvers[pendingLogResolvers.length - 1];
    act(() => {
      emitTauri("core-event", { type: "logs.cleared", payload: {} });
      emitTauri("core-event", {
        type: "log.entry",
        payload: {
          seq: 1,
          timestamp: "2026-12-12T10:00:01Z",
          level: "info",
          component: "core",
          message: "Live log after SSE clear",
        },
      });
    });
    expect(await screen.findByText("Live log after SSE clear")).toBeInTheDocument();

    // Delayed full query resolves with stale pre-clear entry -> MUST be discarded!
    await act(async () => {
      delayedFullResolve([
        {
          seq: 900,
          timestamp: "2026-12-12T09:59:00Z",
          level: "warn",
          component: "core",
          message: "Stale pre-clear full query entry",
        },
      ]);
    });
    expect(screen.queryByText("Stale pre-clear full query entry")).not.toBeInTheDocument();
    expect(screen.getByText("Live log after SSE clear")).toBeInTheDocument();

    // 2. Hydrate logs cleanly so page navigation triggers an incremental `sinceSeq > 0` query
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => {
      expect(pendingLogResolvers.length).toBeGreaterThanOrEqual(2);
    });
    const hydrateResolve = pendingLogResolvers[pendingLogResolvers.length - 1];
    await act(async () => {
      hydrateResolve([
        {
          seq: 10,
          timestamp: "2026-12-12T10:00:05Z",
          level: "info",
          component: "core",
          message: "Hydrated log seq 10",
        },
      ]);
    });
    expect(await screen.findByText("Hydrated log seq 10")).toBeInTheDocument();

    // Navigate away and back to Activity to trigger an incremental `sinceSeq: 10` query
    const countBeforeInc = pendingLogResolvers.length;
    await user.click(screen.getByRole("button", { name: "Home" }));
    await user.click(screen.getByRole("button", { name: "Activity" }));
    await waitFor(() => {
      expect(pendingLogResolvers.length).toBeGreaterThan(countBeforeInc);
    });
    const lastLogCall = invokeMock.mock.calls.filter(([c]) => c === "core_logs").pop();
    expect(lastLogCall?.[1]).toEqual(expect.objectContaining({ sinceSeq: 10 }));
    const delayedIncrementalResolve = pendingLogResolvers[pendingLogResolvers.length - 1];

    // Switch to Logs tab and click manual Clear while the incremental query is still in flight
    await user.click(screen.getByRole("tab", { name: "Logs" }));
    await user.click(screen.getByRole("button", { name: "Clear" }));
    const confirmDialog = await screen.findByRole("dialog");
    await user.click(within(confirmDialog).getByRole("button", { name: "Clear" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_clear_logs", undefined);
      expect(screen.queryByText("Hydrated log seq 10")).not.toBeInTheDocument();
    });

    // Brand-new live SSE entry arrives after manual clear
    act(() => {
      emitTauri("core-event", {
        type: "log.entry",
        payload: {
          seq: 1,
          timestamp: "2026-12-12T10:01:00Z",
          level: "info",
          component: "core",
          message: "Live log after manual clear",
        },
      });
    });
    expect(await screen.findByText("Live log after manual clear")).toBeInTheDocument();

    // Delayed incremental query resolves with stale pre-clear entry -> MUST be discarded!
    await act(async () => {
      delayedIncrementalResolve([
        {
          seq: 11,
          timestamp: "2026-12-12T10:00:09Z",
          level: "error",
          component: "core",
          message: "Stale pre-clear incremental entry",
        },
      ]);
    });
    expect(screen.queryByText("Stale pre-clear incremental entry")).not.toBeInTheDocument();
    expect(screen.getByText("Live log after manual clear")).toBeInTheDocument();
  });

  it("delays startup update check until ensure_engine_ready settles, honors autoCheckUpdates=false, and shows serviceUpgradeNeeded banner", async () => {
    let resolveReady!: (v: unknown) => void;
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return new Promise((res) => {
            resolveReady = res;
          });
        case "desktop_get_preferences":
          return {
            autostart: false,
            startMinimized: false,
            closeToTray: true,
            autoCheckUpdates: false,
            logLevel: "info",
          };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
        case "core_logs":
          return [];
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("ensure_engine_ready", undefined);
    });
    // Must not check for updates before ensure_engine_ready finishes
    expect(invokeMock).not.toHaveBeenCalledWith("check_desktop_update", undefined);

    await act(async () => {
      resolveReady({
        ready: true,
        mode: "service",
        actionTaken: "connected_service",
        serviceReachable: true,
        serviceUpgradeNeeded: true,
        detail: "ok",
      });
    });

    expect(
      await screen.findByText(/A newer background helper is available/i),
    ).toBeInTheDocument();
    // Must skip silent startup update check because autoCheckUpdates is false
    expect(invokeMock).not.toHaveBeenCalledWith("check_desktop_update", undefined);

    // Hidden tray-error should be suppressed while visible tray-error shows a toast
    act(() => {
      emitTauri("tray-error", { action: "apply", message: "Hidden tray err", hidden: true });
      emitTauri("tray-error", { action: "apply", message: "Visible tray err", hidden: false });
    });
    expect(await screen.findByText(/Visible tray err/)).toBeInTheDocument();
    expect(screen.queryByText(/Hidden tray err/)).not.toBeInTheDocument();
  });

  it("handles UpdateModal signatureVerified, Download & Open Installer, reusedCached, and cancel download", async () => {
    const user = userEvent.setup();
    let rejectInstall!: (e: Error) => void;
    let resolveInstall!: (v: unknown) => void;
    let installAttempt = 0;

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(DEMO_SNAPSHOT);
        case "core_hosts_backups":
        case "core_logs":
          return [];
        case "check_desktop_update":
          return {
            currentVersion: "1.5.7",
            latestVersion: "1.6.1",
            updateAvailable: true,
            assetName: "NetworkHelper-1.6.1.dmg",
            assetSize: 20_000_000,
            sha256: "a".repeat(64),
            checksumProvided: true,
            checksumVerified: true,
            signatureVerified: true,
            canDownload: true,
            canAutoInstall: false,
            checkedAt: "2026-12-10T10:05:00Z",
            noReleaseYet: false,
          };
        case "download_and_install_update":
          installAttempt += 1;
          return new Promise((res, rej) => {
            resolveInstall = res;
            rejectInstall = rej;
          });
        case "updater_cancel_download":
          return true;
        default:
          return {};
      }
    });

    render(<App />);
    const sidebar = screen.getByRole("complementary");
    const dlBtn = await within(sidebar).findByRole("button", { name: "Download v1.6.1" });
    await user.click(dlBtn);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByText(/SHA-256 verified/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/Signature verified/)).not.toBeInTheDocument();

    const openBtn = within(dialog).getByRole("button", { name: "Download & Open Installer" });
    await user.click(openBtn);

    // Cancel during download
    const cancelBtn = await within(dialog).findByRole("button", { name: "Cancel" });
    await user.click(cancelBtn);
    expect(invokeMock).toHaveBeenCalledWith("updater_cancel_download", undefined);

    act(() => {
      emitTauri("update-progress", { stage: "canceled", downloadedBytes: 1000, totalBytes: 20_000_000 });
    });
    expect(await within(dialog).findByText("Canceled")).toBeInTheDocument();

    await act(async () => {
      rejectInstall(new Error("Update download canceled by user"));
    });
    expect(await screen.findByText("Download canceled")).toBeInTheDocument();

    // Retry and receive reusedCached result
    await user.click(within(dialog).getByRole("button", { name: "Download & Open Installer" }));
    expect(installAttempt).toBe(2);
    await act(async () => {
      resolveInstall({
        version: "1.6.1",
        assetName: "NetworkHelper-1.6.1.dmg",
        sha256: "a".repeat(64),
        installerPath: "/tmp/NetworkHelper-1.6.1.dmg",
        launched: true,
        shouldExit: false,
        checksumVerified: true,
        signatureVerified: true,
        reusedCached: true,
      });
    });
    expect(await within(dialog).findByText("Reused verified cached installer.")).toBeInTheDocument();
  });

  it("supports preview plan modal with skipped rules/warnings, rule.probed live updates, and new diagnostics/activity/rules/prefs commands", async () => {
    const user = userEvent.setup();
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.subscriptions = [
      {
        id: "sub-1",
        name: "Community Pack",
        url: "https://example.com/rules.yaml",
        enabled: true,
        updateIntervalSec: 3600,
        autoApply: false,
        ruleCount: 2,
      },
    ];
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "core_snapshot":
          return structuredClone(snap);
        case "core_hosts_backups":
          return structuredClone(DEMO_BACKUPS);
        case "core_logs":
          return [];
        case "core_start_preview":
          return {
            jobId: "prev-1",
            kind: "preview",
            status: "running",
            seq: 1,
            done: 0,
            total: 1,
            startedAt: "2026-12-10T00:00:00Z",
            updatedAt: "2026-12-10T00:00:00Z",
          };
        case "core_preview_subscription":
          return {
            subscriptionId: "sub-1",
            sha256: "deadbeef",
            incomingRules: 3,
            addedIds: ["r-new"],
            updatedIds: ["r-upd"],
            removedIds: ["r-old"],
            signatureValid: false,
            checkedAt: "2026-12-10T00:00:00Z",
          };
        case "core_download_ca_cert":
          return "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n";
        case "core_download_log_file":
          return "2026-12-10 INFO hello\n";
        case "desktop_save_text_file":
          return "C:\\Downloads\\saved.txt";
        case "core_resolve_dns":
          return {
            domain: "example.com",
            ips: ["93.184.216.34"],
            systemFallback: false,
            stats: [],
            durationMs: 12,
          };
        case "core_clear_dns_cache":
          return { cleared: true };
        case "core_proxy_upstreams":
          return { upstreams: { "github.com": ["140.82.121.4"] } };
        case "core_proxy_sni_cache":
          return { entries: [{ host: "github.com", mode: "fragment", expiresAt: "2026-12-10T01:00:00Z" }] };
        case "core_flush_hosts":
          return { status: "ok", attempts: 1, successes: 1 };
        case "core_get_hosts_backup":
          return {
            id: DEMO_BACKUPS[0].id,
            createdAt: DEMO_BACKUPS[0].createdAt,
            sizeBytes: 32,
            content: "140.82.121.4 github.com\n",
          };
        case "core_restore_hosts":
          return { action: "restore", success: true, hostsCommitted: true };
        case "core_reset_state":
          return { reset: true, backupPath: "state.json.bak" };
        case "core_list_audit":
          return [
            {
              timestamp: "2026-12-10T00:00:00Z",
              action: "hosts.apply",
              actor: "desktop",
              outcome: "ok",
              detail: "entries=4",
            },
          ];
        case "core_list_jobs":
          return [
            {
              jobId: "job-hist-1",
              kind: "probe",
              status: "completed",
              seq: 2,
              done: 2,
              total: 2,
              startedAt: "2026-12-10T00:00:00Z",
              updatedAt: "2026-12-10T00:00:01Z",
              completedAt: "2026-12-10T00:00:01Z",
            },
          ];
        case "desktop_set_preferences":
          return {
            autostart: true,
            startMinimized: false,
            closeToTray: true,
            autoCheckUpdates: true,
            logLevel: "info",
          };
        case "desktop_set_log_level":
          return "debug";
        default:
          return {};
      }
    });

    render(<App />);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Preview Changes" })).not.toBeInTheDocument();

    // Direct apply returning a >50% drop-protection warning prompts with a Force Apply confirmation dialog
    act(() => {
      emitTauri("core-event", {
        type: "job.completed",
        payload: {
          jobId: "apply-drop-1",
          kind: "apply",
          source: "desktop",
          status: "completed",
          seq: 2,
          done: 1,
          total: 1,
          startedAt: "2026-12-10T00:00:00Z",
          updatedAt: "2026-12-10T00:00:01Z",
          report: {
            action: "apply",
            success: true,
            hostsCommitted: true,
            partialSuccess: true,
            entryCount: 1,
            skippedNoCandidate: 1,
            skippedRules: ["discord-voice"],
            warnings: ["Candidate count dropped >50%; pass force=true to apply."],
          },
        },
      });
    });

    const forceDialog = await screen.findByRole("dialog");
    expect(within(forceDialog).getByText("Force apply hosts changes?")).toBeInTheDocument();
    expect(within(forceDialog).getByText(/dropped >50%/i)).toBeInTheDocument();
    await user.click(within(forceDialog).getByRole("button", { name: "Force Apply" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_start_apply", {
        fresh: true,
        withSpeed: false,
        ruleIds: undefined,
        force: true,
      });
    });

    // Rules reset & Subscriptions contract
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: /Reset to default GitHub Core/i }));
    expect(invokeMock).toHaveBeenCalledWith("core_reset_rule", { id: "github-core" });
    await user.click(screen.getByRole("button", { name: "Reset Built-ins" }));
    const resetDialog = await screen.findByRole("dialog");
    await user.click(within(resetDialog).getByRole("button", { name: "Reset Built-ins" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_reset_builtin_rules", undefined);
    });

    await user.click(screen.getByRole("tab", { name: "Subscriptions" }));
    // Default sync sends force: false
    await user.click(screen.getByRole("button", { name: "Sync" }));
    expect(invokeMock).toHaveBeenCalledWith("core_sync_subscription", {
      id: "sub-1",
      force: false,
      apply: false,
    });
    // Preview with invalid signature blocks Sync & Apply and displays added/updated/removed IDs
    await user.click(screen.getByRole("button", { name: "Preview" }));
    const subPrevDialog = await screen.findByRole("dialog");
    expect(within(subPrevDialog).getByText("r-new")).toBeInTheDocument();
    expect(within(subPrevDialog).getByText(/Signature check failed/i)).toBeInTheDocument();
    expect(within(subPrevDialog).getByRole("button", { name: "Sync & Apply" })).toBeDisabled();
    await user.keyboard("{Escape}");

    // Edit subscription validates invalid interval (30) and accepts 0 (manual only)
    await user.click(screen.getByRole("button", { name: "Edit Community Pack" }));
    const editDialog = await screen.findByRole("dialog");
    const intervalInput = within(editDialog).getByLabelText("Sync interval (sec)");
    await user.clear(intervalInput);
    await user.type(intervalInput, "30");
    await user.click(within(editDialog).getByRole("button", { name: "Save" }));
    expect(within(editDialog).getByRole("alert")).toHaveTextContent(/60–2592000/);
    await user.clear(intervalInput);
    await user.type(intervalInput, "0");
    await user.click(within(editDialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "core_patch_subscription",
        expect.objectContaining({
          id: "sub-1",
          patch: expect.objectContaining({ updateIntervalSec: 0 }),
        }),
      );
    });

    // Delete with Keep imported rules checked -> removeRules: false
    await user.click(screen.getByRole("button", { name: "Delete Community Pack" }));
    const delDialog = await screen.findByRole("dialog");
    await user.click(within(delDialog).getByRole("checkbox", { name: "Keep imported rules" }));
    await user.click(within(delDialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_delete_subscription", {
        id: "sub-1",
        removeRules: false,
      });
    });

    // Proxy download CA PEM
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: "Download PEM" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_download_ca_cert", undefined);
      expect(invokeMock).toHaveBeenCalledWith(
        "desktop_save_text_file",
        expect.objectContaining({ suggestedName: "networkhelper-root-ca.pem" }),
      );
    });

    // Activity: rule.probed live update, DNS resolve, proxy diagnostics, flush, backup preview, restore initial, reset state, audit, jobs, download log
    await user.click(screen.getByRole("button", { name: "Activity" }));
    act(() => {
      emitTauri("core-event", {
        type: "rule.probed",
        payload: {
          ruleId: "live-rule",
          ruleName: "Live Probed Rule",
          status: "no_candidate",
          reason: "All candidates timed out",
          selections: [],
        },
      });
    });
    expect(await screen.findByText("Live Probed Rule")).toBeInTheDocument();
    expect(screen.getByText("All candidates timed out")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Flush DNS" }));
    expect(invokeMock).toHaveBeenCalledWith("core_flush_hosts", undefined);

    // Secondary diagnostic tools start collapsed by default
    await user.click(screen.getByRole("button", { name: /DNS Lookup/i }));
    await user.click(screen.getByRole("button", { name: "Clear DNS Cache" }));
    expect(invokeMock).toHaveBeenCalledWith("core_clear_dns_cache", undefined);

    await user.type(
      screen.getByPlaceholderText(/Domain to resolve/i),
      "example.com",
    );
    await user.click(screen.getByRole("button", { name: "Resolve" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_resolve_dns", {
        domain: "example.com",
        fresh: true,
      });
      expect(screen.getByText("93.184.216.34")).toBeInTheDocument();
    });

    await user.click(screen.getByRole("button", { name: /Proxy Upstreams & SNI Cache/i }));
    const diagRefreshBtns = screen.getAllByRole("button", { name: "Refresh" });
    await user.click(diagRefreshBtns[diagRefreshBtns.length - 1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_proxy_upstreams", undefined);
      expect(invokeMock).toHaveBeenCalledWith("core_proxy_sni_cache", undefined);
    });

    await user.click(screen.getByRole("button", { name: /Maintenance & Recovery/i }));
    const backupPreviewBtns = screen.getAllByRole("button", { name: /Preview/i });
    await user.click(backupPreviewBtns[0]);
    const bakDialog = await screen.findByRole("dialog");
    expect(within(bakDialog).getByText(/140\.82\.121\.4 github\.com/)).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("core_get_hosts_backup", {
      backupId: DEMO_BACKUPS[0].id,
    });
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: "Restore Initial Hosts" }));
    const initDialog = await screen.findByRole("dialog");
    await user.click(within(initDialog).getByRole("button", { name: "Restore" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_restore_hosts", {
        fromBackup: false,
        restoreInitial: true,
      });
    });

    await user.click(screen.getByRole("button", { name: "Reset State" }));
    const resetStateDialog = await screen.findByRole("dialog");
    await user.click(within(resetStateDialog).getByRole("button", { name: "Reset State" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_reset_state", undefined);
    });

    await user.click(screen.getByRole("tab", { name: "Logs" }));
    await user.click(screen.getByRole("button", { name: "Download Log" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_download_log_file", undefined);
    });

    await user.click(screen.getByRole("tab", { name: "Audit" }));
    expect(await screen.findByText("hosts.apply")).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("core_list_audit", { limit: 200 });

    await user.click(screen.getByRole("tab", { name: "Jobs" }));
    expect(await screen.findByText(/job-hist-1/)).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("core_list_jobs", undefined);

    // Settings: Desktop prefs, no redundant start/stop after saving speed test / IP update, and dirty nav guard
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("switch", { name: "Launch on sign-in" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "desktop_set_preferences",
        expect.objectContaining({
          prefs: expect.objectContaining({ autostart: true }),
        }),
      );
    });
    await user.selectOptions(screen.getByLabelText("Desktop log level"), "debug");
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_set_log_level", { level: "debug" });
    });

    // Toggle enabled on speed test & IP auto-update and save: Core auto-reconfigures, so no redundant start/stop calls
    const speedSwitch = screen.getByRole("switch", { name: "Scheduled Speed Test" });
    await user.click(speedSwitch);
    const saveBtns = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveBtns[1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "core_patch_config",
        expect.objectContaining({
          patch: expect.objectContaining({ speedTestSchedule: { enabled: false } }),
        }),
      );
    });
    expect(invokeMock).not.toHaveBeenCalledWith("core_speed_test_action", { action: "start" });
    expect(invokeMock).not.toHaveBeenCalledWith("core_speed_test_action", { action: "stop" });

    const ipSwitch = screen.getByRole("switch", { name: "Edge IP Auto-Update" });
    await user.click(ipSwitch);
    await user.click(saveBtns[2]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "core_patch_config",
        expect.objectContaining({
          patch: expect.objectContaining({ ipAutoUpdate: { enabled: false } }),
        }),
      );
    });
    expect(invokeMock).not.toHaveBeenCalledWith("core_ip_update_action", { action: "start" });
    expect(invokeMock).not.toHaveBeenCalledWith("core_ip_update_action", { action: "stop" });

    // Dirty navigation guard
    await user.click(screen.getByRole("switch", { name: "Auto-start" }));
    await user.click(screen.getByRole("button", { name: "Home" }));
    const navDialog = await screen.findByRole("dialog");
    expect(within(navDialog).getByText("Discard unsaved changes?")).toBeInTheDocument();
    await user.click(within(navDialog).getByRole("button", { name: "Discard & Leave" }));
    expect(await screen.findByRole("heading", { name: "Home" })).toBeInTheDocument();
  }, 15_000);

  it("toggles Persist NetworkHelper-Core preference via desktop_set_preferences", async () => {
    const user = userEvent.setup();
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.info.mode = "user";
    let savedPrefs = {
      autostart: false,
      startMinimized: false,
      closeToTray: true,
      autoCheckUpdates: true,
      persistCore: false,
      logLevel: "info",
    };
    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "sidecar", actionTaken: "started_user_sidecar", detail: "ok" };
        case "core_snapshot":
          return structuredClone(snap);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "desktop_get_preferences":
          return { ...savedPrefs };
        case "desktop_set_preferences": {
          const incoming = (args?.prefs ?? {}) as Partial<typeof savedPrefs>;
          savedPrefs = { ...savedPrefs, ...incoming };
          return { ...savedPrefs };
        }
        default:
          return {};
      }
    });

    render(<App />);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const persistSwitch = await screen.findByRole("switch", { name: "Persist NetworkHelper-Core" });
    expect(persistSwitch).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Stops on exit")).toBeInTheDocument();

    await user.click(persistSwitch);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "desktop_set_preferences",
        expect.objectContaining({
          prefs: expect.objectContaining({ persistCore: true }),
        }),
      );
    });
    expect(await screen.findByText("Background")).toBeInTheDocument();
  });

  it("forwards Force sync in Sync All, wires Speed Test runtime Start/Stop + telemetry, enforces loopback Advanced settings, and exposes Background Engine Restart Core safely", async () => {
    const user = userEvent.setup();
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.scheduler.lastError = "scheduler probe timeout";
    snap.ipAutoUpdate = {
      ...snap.ipAutoUpdate!,
      lastAttemptAt: "2026-12-10T08:00:00Z",
      nextAttemptAt: "2026-12-10T14:00:00Z",
      lastError: "custom feed 502",
    };
    snap.speedTestSchedule = {
      ...snap.speedTestSchedule!,
      running: true,
    };
    let svcStatus = {
      pid: 4210,
      coreRunning: true,
      corePid: 5396,
      restartCount: 1,
      lastError: "previous crash recovered",
    };

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "connected_service", detail: "ok" };
        case "core_snapshot":
          return structuredClone(snap);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "core_sync_all_subscriptions":
          return [];
        case "core_speed_test_action":
          if (args?.action === "stop" && snap.speedTestSchedule) {
            snap.speedTestSchedule.running = false;
          } else if (args?.action === "start" && snap.speedTestSchedule) {
            snap.speedTestSchedule.running = true;
          }
          return structuredClone(snap.speedTestSchedule);
        case "core_patch_config": {
          const patch = (args?.patch ?? {}) as Record<string, unknown>;
          if (typeof patch.proxyListen === "string") {
            snap.proxy.listen = patch.proxyListen;
            (snap.config.proxy as Record<string, unknown>).listen = patch.proxyListen;
          }
          if (typeof patch.proxyHttpListen === "string") {
            snap.proxy.httpListen = patch.proxyHttpListen;
            (snap.config.proxy as Record<string, unknown>).httpListen = patch.proxyHttpListen;
          }
          if (typeof patch.loopbackIP === "string") {
            snap.hosts.loopbackIP = patch.loopbackIP;
          }
          snap.configVersion += 1;
          return { version: snap.configVersion };
        }
        case "engine_service_status":
          return { ...svcStatus };
        case "engine_restart_core":
          svcStatus = {
            pid: 4210,
            coreRunning: true,
            corePid: 6888,
            restartCount: 2,
            lastError: "",
          };
          return { ...svcStatus };
        default:
          return {};
      }
    });

    render(<App />);
    expect(await screen.findByRole("heading", { name: "Home" })).toBeInTheDocument();

    // 1. Subscriptions Sync All forwards force: false when unchecked and force: true when Force sync is checked
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("tab", { name: "Subscriptions" }));
    await user.click(screen.getByRole("button", { name: "Sync All" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_sync_all_subscriptions", {
        force: false,
        apply: false,
      });
    });

    await user.click(screen.getByRole("checkbox", { name: /Force sync/i }));
    await user.click(screen.getByRole("button", { name: "Sync All" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_sync_all_subscriptions", {
        force: true,
        apply: false,
      });
    });

    // 2. Settings: Scheduler & Edge IP Auto-Update surface lastError, and Scheduled Speed Test runtime Stop/Start works
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByText("scheduler probe timeout")).toBeInTheDocument();
    expect(screen.getByText("custom feed 502")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Scheduled Speed Test Stop" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_speed_test_action", { action: "stop" });
    });
    await user.click(await screen.findByRole("button", { name: "Scheduled Speed Test Start" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_speed_test_action", { action: "start" });
    });

    // 3. Settings Advanced: rejects non-loopback proxyListen and saves valid loopback + "off"
    await user.click(screen.getByRole("button", { name: /Advanced Settings/i }));
    const proxyListenInput = screen.getByLabelText("Proxy HTTPS listen");
    const proxyHttpInput = screen.getByLabelText("Proxy HTTP listen (or off)");
    const loopbackIpInput = screen.getByLabelText("Hosts loopback IP");

    await user.clear(proxyListenInput);
    await user.type(proxyListenInput, "0.0.0.0:443");
    const saveBtns = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveBtns[saveBtns.length - 1]);
    expect(screen.getByText(/must be a valid loopback host:port/i)).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("core_patch_config", expect.anything());

    await user.clear(proxyListenInput);
    await user.type(proxyListenInput, "127.0.0.1:8443");
    await user.clear(proxyHttpInput);
    await user.type(proxyHttpInput, "off");
    await user.clear(loopbackIpInput);
    await user.type(loopbackIpInput, "127.0.0.2");
    await user.click(saveBtns[saveBtns.length - 1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: {
          expectedVersion: 12,
          proxyListen: "127.0.0.1:8443",
          proxyHttpListen: "off",
          loopbackIP: "127.0.0.2",
        },
      });
    });

    // 4. Settings About -> Background Engine collapsible panel shows PID/restarts/lastError and triggers engine_restart_core
    const engineToggle = await screen.findByRole("button", { name: "Background Engine" });
    await user.click(engineToggle);
    expect(screen.getByText("Engine PID: 4210")).toBeInTheDocument();
    expect(screen.getByText("Core PID: 5396")).toBeInTheDocument();
    expect(screen.getByText("Restarts: 1")).toBeInTheDocument();
    expect(screen.getByText("previous crash recovered")).toBeInTheDocument();

    // Verify zero forbidden service/core install copy even with Background Engine expanded
    expect(document.body.textContent).not.toMatch(
      /Install.*Service|Uninstall.*Service|System Service Manager|Bundled Core|Bundled Service|Sidecar/i,
    );

    await user.click(screen.getByRole("button", { name: "Restart Core" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("engine_restart_core", undefined);
      expect(screen.getByText("Core PID: 6888")).toBeInTheDocument();
      expect(screen.getByText("Restarts: 2")).toBeInTheDocument();
    });
  }, 15_000);

  it("integrates Phase-2 IPC contracts: core_diagnose_domain, tray_update_status, tray-check-updates, first-run onboarding, and per-rule overrides", async () => {
    const user = userEvent.setup();
    const freshSnap = structuredClone(DEMO_SNAPSHOT);
    freshSnap.hosts.entryCount = 0;
    freshSnap.hosts.entries = [];
    freshSnap.lastAppliedAt = "0001-01-01T00:00:00Z";
    freshSnap.ca.systemTrusted = false;

    let prefsState = {
      autostart: false,
      startMinimized: false,
      closeToTray: true,
      persistCore: false,
      autoCheckUpdates: false,
      logLevel: "info",
      onboardingCompleted: false,
    };

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "user", actionTaken: "started", detail: "ok" };
        case "desktop_get_preferences":
          return { ...prefsState };
        case "desktop_set_preferences": {
          const next = (args?.prefs ?? {}) as typeof prefsState;
          prefsState = { ...prefsState, ...next };
          return { ...prefsState };
        }
        case "core_snapshot":
          return structuredClone(freshSnap);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "tray_update_status":
          return null;
        case "core_toggle_group":
          return {};
        case "core_patch_config": {
          const p = (args?.patch ?? {}) as Record<string, unknown>;
          if (typeof p.proxySniMode === "string") {
            freshSnap.proxy.sniMode = p.proxySniMode as typeof freshSnap.proxy.sniMode;
            freshSnap.config = {
              ...(freshSnap.config ?? {}),
              proxy: { ...((freshSnap.config?.proxy as object) ?? {}), sniMode: p.proxySniMode },
            };
          }
          return {};
        }
        case "core_start_apply":
          return { jobId: "job-onboard", kind: "apply", status: "running", done: 0, total: 2 };
        case "core_diagnose_domain":
          return {
            domain: String(args?.domain ?? "github.com"),
            matchedRuleId: "github-core",
            matchedRuleName: "GitHub Core & API",
            effectiveMode: "combined",
            effectiveSniMode: "passthrough",
            hostsMappedIp: "127.0.0.1",
            resolvedIps: ["140.82.121.4"],
            selectedIp: "140.82.121.4",
            tcpLatencyMs: 28.4,
            strategies: [
              { strategy: "real", ok: false, errorKind: "sni_reset" },
              { strategy: "random", ok: true, latencyMs: 42 },
              { strategy: "empty", ok: true, latencyMs: 44 },
              { strategy: "fragment", ok: true, latencyMs: 47 },
              { strategy: "passthrough", ok: true, latencyMs: 39 },
            ],
            httpStatus: 200,
            verdict: "sni_blocked",
            recommendedAction: "use_passthrough",
            summary: "Real SNI reset; passthrough succeeded.",
            durationMs: 188,
          };
        case "core_patch_rule":
          return {};
        case "check_desktop_update":
          return {
            currentVersion: "1.11.0",
            latestVersion: "1.11.0",
            updateAvailable: false,
            checksumProvided: false,
            checksumVerified: false,
            signatureVerified: false,
            canDownload: false,
            canAutoInstall: false,
            checkedAt: "2026-12-22T09:00:00Z",
            noReleaseYet: false,
          };
        default:
          return {};
      }
    });

    render(<App />);

    // 1. First-run onboarding wizard auto-opens ONLY when onboardingCompleted === false + empty hosts + no lastAppliedAt
    const wizard = await screen.findByRole("dialog");
    expect(within(wizard).getByText("Welcome to NetworkHelper")).toBeInTheDocument();

    // Live tray status sync fires on snapshot load
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("tray_update_status", {
        active: false,
        entryCount: 0,
        effectiveMode: "combined",
        warning: false,
      });
    });

    // Complete 3-step onboarding with default Zero-MITM passthrough (no CA install needed!)
    await user.click(within(wizard).getByRole("button", { name: "Next" }));
    await user.click(within(wizard).getByRole("button", { name: "Next" }));
    await user.click(within(wizard).getByRole("button", { name: "Start Acceleration" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: expect.objectContaining({
          hostsOptimize: true,
          sniGuard: true,
          proxySniMode: "passthrough",
        }),
      });
      expect(invokeMock).toHaveBeenCalledWith("desktop_set_preferences", {
        prefs: expect.objectContaining({ onboardingCompleted: true }),
      });
      expect(invokeMock).toHaveBeenCalledWith("core_start_apply", expect.anything());
    });
    expect(invokeMock).not.toHaveBeenCalledWith("core_ca_action", expect.anything());

    // 2. Activity -> Test a Domain calls core_diagnose_domain with extracted host & fresh flag
    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.type(await screen.findByLabelText("Test a Domain"), "https://github.com/org/repo");
    await user.click(screen.getByRole("switch", { name: "Fresh" }));
    await user.click(screen.getByRole("button", { name: "Diagnose" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_diagnose_domain", {
        domain: "github.com",
        fresh: true,
      });
    });
    expect(await screen.findByText("Real SNI reset; passthrough succeeded.")).toBeInTheDocument();

    // 3. Rules -> Edit existing rule sends Phase-2 override fields cleanly via core_patch_rule
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Edit GitHub Core & API" }));
    const editDialog = screen.getByRole("dialog");
    await user.click(within(editDialog).getByRole("button", { name: "Advanced options" }));
    await user.selectOptions(
      within(editDialog).getByLabelText("SNI Strategy Override"),
      "passthrough",
    );
    await user.selectOptions(within(editDialog).getByLabelText("Mode Override"), "sni_guard");
    await user.selectOptions(within(editDialog).getByLabelText("CDN Provider"), "fastly");
    await user.selectOptions(within(editDialog).getByLabelText("TLS Verification"), "on");
    await user.click(within(editDialog).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_rule", {
        id: "github-core",
        patch: expect.objectContaining({
          sniMode: "passthrough",
          mode: "sni_guard",
          cdnProvider: "fastly",
          tlsCheck: true,
        }),
      });
    });

    // 4. Tray "Check for Updates" event opens UpdateModal and triggers check_desktop_update
    await act(async () => {
      emitTauri("tray-check-updates", null);
    });
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("check_desktop_update", undefined);
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  }, 15_000);

  it("integrates Phase-3 IPC contracts: proxyStats, diagnosticsHistory, firefoxPolicy, alertsTest, checkCoreUpdate, tray warning, and Phase-3 config patches", async () => {
    const user = userEvent.setup();
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.proxy.lastError = "listener degraded";
    snap.alerts = {
      enabled: true,
      provider: "webhook",
      urlConfigured: true,
      tokenConfigured: true,
      sentCount: 2,
      failedCount: 0,
    };

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "already_connected", detail: "ok" };
        case "desktop_get_preferences":
          return {
            autostart: false,
            startMinimized: false,
            closeToTray: true,
            persistCore: false,
            autoCheckUpdates: false,
            desktopNotifications: true,
            logLevel: "info",
            onboardingCompleted: true,
          };
        case "core_snapshot":
          return structuredClone(snap);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "tray_update_status":
          return null;
        case "core_proxy_stats":
          return {
            items: [
              {
                host: "github.com",
                requests: 12,
                successes: 12,
                errors: 0,
                caTrustErrors: 0,
                bytesIn: 4096,
                bytesOut: 65536,
                avgLatencyMs: 24.5,
                lastLatencyMs: 22.1,
                lastSniMode: "passthrough",
                lastUpstreamIp: "140.82.121.4",
                lastStatus: 200,
              },
            ],
            totalBytesIn: 4096,
            totalBytesOut: 65536,
            sniHits: { passthrough: 12 },
          };
        case "core_reset_proxy_stats":
          return { reset: true };
        case "core_diagnostics_history":
          return {
            points: [
              { timestamp: "2026-12-25T08:00:00Z", avgLatencyMs: 32, avgSpeedKBps: 9000, okRules: 2, totalRules: 2 },
              { timestamp: "2026-12-25T09:00:00Z", avgLatencyMs: 26, avgSpeedKBps: 12000, okRules: 2, totalRules: 2 },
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
        case "check_core_update":
          return {
            currentVersion: "1.9.0",
            latestVersion: "1.9.1",
            updateAvailable: true,
            checkedAt: "2026-12-25T10:00:00Z",
            noReleaseYet: false,
          };
        case "core_patch_config":
          snap.configVersion += 1;
          return { version: snap.configVersion };
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("tray_update_status", {
        active: false,
        entryCount: 0,
        effectiveMode: "combined",
        warning: true,
      });
    });

    // 1. Proxy -> Forward HTTP/SOCKS5 + Extra Ports + QUIC patch & Firefox Enterprise Policy fetch
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: /Dev Tools & Browser CA Trust/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_ca_firefox_policy", undefined);
    });

    await user.click(screen.getByRole("button", { name: /Forward Proxy, Ports & QUIC/i }));
    const forwardInput = screen.getByLabelText("Forward HTTP/SOCKS5 listen (loopback)");
    await user.clear(forwardInput);
    await user.type(forwardInput, "127.0.0.1:7890");
    const extraPortsInput = screen.getByLabelText("Extra loopback ports (comma-separated)");
    await user.clear(extraPortsInput);
    await user.type(extraPortsInput, "8443");
    await user.click(screen.getByRole("switch", { name: "Block Local UDP/443 QUIC" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: expect.objectContaining({
          proxyForwardListen: "127.0.0.1:7890",
          proxyExtraPorts: [8443],
          proxyBlockQuic: true,
        }),
      });
    });

    // 2. Activity -> Diagnostics loads core_proxy_stats & core_diagnostics_history and resets stats
    await user.click(screen.getByRole("button", { name: "Activity" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_proxy_stats", { limit: 100 });
      expect(invokeMock).toHaveBeenCalledWith("core_diagnostics_history", { limit: 100 });
    });
    expect(await screen.findByText("github.com")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_reset_proxy_stats", undefined);
    });

    // 3. Settings -> Probe Tuning dualStackLoopback, Alerts masked token badge + Test Alert + Core update check
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: /Probe & Scoring Tuning/i }));
    await user.click(screen.getByRole("switch", { name: "Dual-stack loopback (127.0.0.1 + ::1)" }));
    const tuningSaves = screen.getAllByRole("button", { name: "Save" });
    await user.click(tuningSaves[tuningSaves.length - 1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: expect.objectContaining({
          hosts: expect.objectContaining({ dualStackLoopback: true }),
        }),
      });
    });

    await user.click(screen.getByRole("button", { name: /Alerts & Notifications/i }));
    expect(screen.getByText("Configured")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Send Test Alert" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_alerts_test", undefined);
    });

    await user.click(screen.getByRole("button", { name: "Check Core" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("check_core_update", undefined);
    });
    expect(await screen.findByText("v1.9.1 available")).toBeInTheDocument();
  }, 15_000);

  it("wires Phase-4 contracts: ECH strategy & use_ech remediation, Firefox Policy & Git CA Trust, Local DNS System Auto-Switch, and Core Engine Hot-Update", async () => {
    const user = userEvent.setup();
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.ca.systemTrusted = true;
    snap.ca.firefoxPolicyInstalled = false;
    snap.ca.bundlePath = "C:\\ProgramData\\NetworkHelper\\core\\ca\\ca-bundle.pem";
    snap.dnsServer = {
      running: true,
      enabled: true,
      listen: "127.0.0.1:53",
      autoConfigureSystemDns: true,
      allowPrivateForward: true,
      privateDomains: ["local", "lan"],
      systemDnsActive: true,
      systemDnsInterfaces: ["Ethernet"],
      queries: 42,
      ruleHits: 12,
      privateForwarded: 5,
    };
    snap.config = {
      ...snap.config,
      dnsServer: {
        enabled: true,
        listen: "127.0.0.1:53",
        autoConfigureSystemDns: true,
        allowPrivateForward: true,
        privateDomains: ["local", "lan"],
      },
    };

    let upgradeCallCount = 0;

    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "connected_service", detail: "ok" };
        case "desktop_get_preferences":
          return {
            autostart: false,
            startMinimized: false,
            closeToTray: true,
            persistCore: false,
            autoCheckUpdates: false,
            desktopNotifications: true,
            logLevel: "info",
            onboardingCompleted: true,
          };
        case "core_snapshot":
          return structuredClone(snap);
        case "core_hosts_backups":
          return [];
        case "core_logs":
          return [];
        case "core_diagnose_domain":
          return {
            domain: "cloudflare.com",
            resolvedIps: ["104.16.132.229"],
            strategies: [
              { strategy: "real", ok: false, errorKind: "sni_reset" },
              { strategy: "ech", ok: true, latencyMs: 21 },
            ],
            verdict: "sni_blocked",
            recommendedAction: "use_ech",
            echSupported: true,
            summary: "ECH succeeded cleanly.",
            durationMs: 90,
          };
        case "core_ca_firefox_policy":
          return {
            policyJson: '{"policies":{"Certificates":{"ImportEnterpriseRoots":true}}}',
            paths: { windows: "C:\\Program Files\\Mozilla Firefox\\distribution\\policies.json" },
            certPath: snap.ca.certPath,
          };
        case "core_apply_firefox_policy":
          snap.ca.firefoxPolicyInstalled = true;
          snap.ca.firefoxPolicyPath =
            "C:\\Program Files\\Mozilla Firefox\\distribution\\policies.json";
          return {
            applied: true,
            removed: false,
            installed: true,
            path: snap.ca.firefoxPolicyPath,
            restartRequired: true,
          };
        case "core_remove_firefox_policy":
          snap.ca.firefoxPolicyInstalled = false;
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
            gitVersion: "git version 2.47.1",
            configured: true,
            mode: "schannel",
            sslBackend: "schannel",
            managedByNetworkHelper: true,
          };
        case "desktop_remove_git_ca_trust":
          return {
            gitAvailable: true,
            gitVersion: "git version 2.47.1",
            configured: false,
            managedByNetworkHelper: false,
          };
        case "core_restore_system_dns":
          if (snap.dnsServer) {
            snap.dnsServer.systemDnsActive = false;
            snap.dnsServer.systemDnsInterfaces = [];
          }
          return {
            applied: false,
            restored: true,
            active: false,
            interfaces: ["Ethernet"],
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
        case "install_core_update":
          upgradeCallCount += 1;
          if (upgradeCallCount === 1) {
            return {
              upgraded: false,
              previousVersion: "1.9.0",
              installedVersion: "1.9.0",
              coreSha256: "b".repeat(64),
              checksumVerified: true,
              signatureVerified: true,
              rolledBack: true,
              message: "Health check failed; rolled back to v1.9.0.",
            };
          }
          if (snap.info) snap.info.version = "1.9.1";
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
        case "core_patch_config":
          snap.configVersion += 1;
          return { version: snap.configVersion };
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Proxy" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: /Preview Changes/i })).not.toBeInTheDocument();

    // 1. Proxy -> ECH strategy + Firefox Policy & Git CA Trust IPC
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("tab", { name: "ECH" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: expect.objectContaining({ proxySniMode: "ech" }),
      });
    });

    await user.click(screen.getByRole("button", { name: /Dev Tools & Browser CA Trust/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_git_ca_status", undefined);
    });
    await user.click(screen.getByRole("button", { name: "Install Firefox Policy" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_apply_firefox_policy", undefined);
    });
    await user.click(await screen.findByRole("button", { name: "Remove Firefox Policy" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_remove_firefox_policy", undefined);
    });

    await user.click(screen.getByRole("button", { name: "Configure Git" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_apply_git_ca_trust", undefined);
    });
    await user.click(await screen.findByRole("button", { name: "Remove Git" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_remove_git_ca_trust", undefined);
    });

    // 2. Activity -> Diagnostics `use_ech` one-click remediation
    await user.click(screen.getByRole("button", { name: "Activity" }));
    const diagInput = await screen.findByLabelText("Test a Domain");
    await user.type(diagInput, "cloudflare.com");
    await user.click(screen.getByRole("button", { name: "Diagnose" }));
    const echFixBtn = await screen.findByRole("button", { name: "Switch to ECH" });
    await user.click(echFixBtn);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: expect.objectContaining({ proxySniMode: "ech" }),
      });
    });

    // 3. Settings -> Local DNS System Active + Restore System DNS + Private Domains save
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: /Advanced Settings/i }));
    expect(screen.getByText("System DNS Active")).toBeInTheDocument();
    expect(screen.getByText(/Interfaces: Ethernet/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore System DNS" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_restore_system_dns", undefined);
    });

    const privInput = screen.getByLabelText(/Private\/LAN domain suffixes/i);
    await user.clear(privInput);
    await user.type(privInput, "local, corp.internal");
    const saveBtns = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveBtns[saveBtns.length - 1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: expect.objectContaining({
          dnsServer: expect.objectContaining({
            privateDomains: ["local", "corp.internal"],
          }),
        }),
      });
    });

    // 4. Settings -> Core Engine hot-update (rollback first, then verified upgrade)
    await user.click(screen.getByRole("button", { name: "Check Core" }));
    const updateCoreBtn = await screen.findByRole("button", { name: "Update Core" });
    await user.click(updateCoreBtn);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("install_core_update", {
        expectedVersion: "1.9.1",
      });
    });
    expect(await screen.findByText("Rolled back")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Update Core" }));
    expect(await screen.findByText("Verified (v1.9.1)")).toBeInTheDocument();

    expect(document.body.textContent).not.toMatch(
      /Install.*Service|Uninstall.*Service|System Service Manager|Bundled Core|Bundled Service|Sidecar/i,
    );
  }, 15_000);

  it("wires Phase-5 contracts: core_network_interfaces + outboundInterface PATCH, desktop_devtools_ca_* IPC, and customPresets persistence", async () => {
    const user = userEvent.setup();
    const snap = structuredClone(DEMO_SNAPSHOT);
    let prefsState: Record<string, unknown> = {
      autostart: false,
      startMinimized: false,
      closeToTray: true,
      persistCore: false,
      autoCheckUpdates: false,
      desktopNotifications: true,
      logLevel: "info",
      onboardingCompleted: true,
      customPresets: [],
    };
    const configuredTools = new Set<string>();

    invokeMock.mockImplementation(async (cmd: string, args?: Record<string, unknown>) => {
      switch (cmd) {
        case "set_ui_locale":
          return "en-US";
        case "ensure_engine_ready":
          return { ready: true, mode: "service", actionTaken: "connected_service", detail: "ok" };
        case "desktop_get_preferences":
          return structuredClone(prefsState);
        case "desktop_set_preferences":
          prefsState = structuredClone((args?.prefs as Record<string, unknown>) ?? prefsState);
          return structuredClone(prefsState);
        case "core_snapshot":
          return structuredClone(snap);
        case "core_hosts_backups":
        case "core_logs":
          return [];
        case "core_network_interfaces":
          return {
            configured: "",
            interfaces: [
              { name: "Ethernet", index: 1, ipv4: ["192.168.1.42"], up: true, virtual: false },
              { name: "Meta", index: 7, ipv4: ["198.18.0.1"], up: true, virtual: true },
            ],
          };
        case "desktop_devtools_ca_status":
        case "desktop_apply_devtool_ca":
        case "desktop_remove_devtool_ca": {
          const tool = typeof args?.tool === "string" ? args.tool : "";
          if (cmd === "desktop_apply_devtool_ca" && tool) configuredTools.add(tool);
          if (cmd === "desktop_remove_devtool_ca" && tool) configuredTools.delete(tool);
          return {
            bundlePath: "C:\\Users\\Test\\ca-bundle.pem",
            tools: [
              {
                tool: "node",
                envVars: ["NODE_EXTRA_CA_CERTS"],
                configured: configuredTools.has("node"),
                managedByNetworkHelper: configuredTools.has("node"),
                customPreserved: false,
              },
              {
                tool: "python",
                envVars: ["REQUESTS_CA_BUNDLE", "SSL_CERT_FILE"],
                configured: configuredTools.has("python"),
                managedByNetworkHelper: configuredTools.has("python"),
                customPreserved: false,
              },
              {
                tool: "cargo",
                envVars: ["CARGO_HTTP_CAINFO"],
                configured: configuredTools.has("cargo"),
                managedByNetworkHelper: configuredTools.has("cargo"),
                customPreserved: false,
              },
            ],
          };
        }
        case "core_patch_config": {
          const patch = (args?.patch ?? {}) as Record<string, unknown>;
          if (typeof patch.outboundInterface === "string") {
            snap.config = { ...snap.config, outboundInterface: patch.outboundInterface };
          }
          snap.configVersion += 1;
          return { version: snap.configVersion };
        }
        default:
          return {};
      }
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Rules" })).toBeInTheDocument();
    });

    // 1. Rules -> Save & delete custom preset persists via desktop_set_preferences
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Save Preset" }));
    const presetDialog = screen.getByRole("dialog");
    await user.type(within(presetDialog).getByLabelText("Preset Name"), "DevOps");
    await user.click(within(presetDialog).getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "desktop_set_preferences",
        expect.objectContaining({
          prefs: expect.objectContaining({
            customPresets: [expect.objectContaining({ name: "DevOps" })],
          }),
        }),
      );
    });
    await user.click(screen.getByRole("button", { name: "Delete preset DevOps" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "desktop_set_preferences",
        expect.objectContaining({
          prefs: expect.objectContaining({ customPresets: [] }),
        }),
      );
    });

    // 2. Proxy -> Dev Tools & Browser CA Trust calls desktop_devtools_ca_status / apply / remove
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: /Dev Tools & Browser CA Trust/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_devtools_ca_status", undefined);
    });
    await user.click(screen.getByRole("button", { name: "Configure Node.js" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_apply_devtool_ca", { tool: "node" });
    });
    await user.click(await screen.findByRole("button", { name: "Remove Node.js" }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("desktop_remove_devtool_ca", { tool: "node" });
    });

    // 3. Settings -> Advanced Settings fetches core_network_interfaces and patches outboundInterface
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: /Advanced Settings/i }));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_network_interfaces", undefined);
    });
    const ifaceSelect = screen.getByLabelText("Outbound Interface");
    await user.selectOptions(ifaceSelect, "Ethernet");
    const saveBtns = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveBtns[saveBtns.length - 1]);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("core_patch_config", {
        patch: { expectedVersion: 12, outboundInterface: "Ethernet" },
      });
    });
  }, 15_000);
});
