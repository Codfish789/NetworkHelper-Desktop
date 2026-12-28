import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../App";
import { normalizeDesktopPreferences } from "../services/client";
import { applyDemoProviderIps, applyDemoProviderSource } from "../services/demoClient";
import { DEMO_SNAPSHOT } from "../services/demoData";
import { configuredProviderIps, configuredProviderSources } from "../utils/proxyConfig";

const listeners = new Map<string, (ev: { payload: unknown }) => void>();
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name, handler) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  }),
}));

beforeEach(() => {
  listeners.clear();
  invoke.mockReset();
  localStorage.clear();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

const forward = () => screen.getByLabelText(/Forward HTTP\/SOCKS5 listen/i);
const extra = () => screen.getByLabelText(/Extra loopback ports/i);
const feed = () => screen.getByLabelText(/Custom feed URL/i);
const ip = () => screen.getByLabelText("Cloudflare Edge IP");
const change = (el: HTMLElement, value: string) => fireEvent.change(el, { target: { value } });
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const patches = () => invoke.mock.calls.filter(([k]) => k === "core_patch_config").map(([, args]) => args.patch);

async function setup() {
  const user = userEvent.setup();
  const snap = structuredClone(DEMO_SNAPSHOT);
  const patch = vi.fn(async () => ({}));
  invoke.mockImplementation(async (cmd) => {
    switch (cmd) {
      case "set_ui_locale": return "en-US";
      case "ensure_engine_ready": return { ready: true, mode: "service", actionTaken: "already_connected" };
      case "desktop_get_preferences": return normalizeDesktopPreferences({
        autoCheckUpdates: false, onboardingCompleted: true,
      });
      case "core_snapshot": return structuredClone(snap);
      case "core_patch_config": return patch();
      case "core_hosts_backups":
      case "core_logs": return [];
      default: return {};
    }
  });
  render(<App />);
  await user.click(await screen.findByRole("button", { name: "Proxy" }));
  await screen.findByRole("button", { name: /Forward Proxy, Ports & QUIC/i });
  const reads = () => invoke.mock.calls.filter(([k]) => k === "core_snapshot").length;
  const refresh = async (increment = true) => {
    const previous = reads();
    if (increment) snap.configVersion++;
    const event = listeners.get("core-event");
    if (!event) throw Error("Core event listener missing");
    await act(async () => event({ payload: { type: "config.updated", payload: { version: snap.configVersion } } }));
    await waitFor(() => expect(reads()).toBeGreaterThan(previous), { timeout: 3000 });
  };
  const openForward = () => user.click(button(/Forward Proxy, Ports & QUIC/i));
  const openCdn = () => user.click(button(/CDN Edge IPs/i));
  return { user, snap, patch, refresh, openForward, openCdn };
}

it("submits only the edited forward field and validates it against current remote ports", async () => {
  const { user, snap, refresh, openForward } = await setup();
  await openForward();
  change(forward(), "127.0.0.1:7890");
  Object.assign(snap.config.proxy as object, { extraPorts: [7890], blockQuic: true });
  await refresh();
  expect(extra()).toHaveValue("7890");
  expect(screen.getByRole("switch", { name: /QUIC/ })).toHaveAttribute("aria-checked", "true");
  await user.click(button("Save"));
  expect(screen.getByRole("alert")).toHaveTextContent(/cannot collide/i);
  expect(patches()).toEqual([]);
  snap.config.dnsServer = { listen: "127.0.0.1:53" };
  snap.config.control = { listen: "127.0.0.1:8081" };
  await refresh();
  for (const address of ["127.0.0.1:53", "127.0.0.1:8081"]) {
    change(forward(), address);
    await user.click(button("Save"));
    expect(screen.getByRole("alert")).toHaveTextContent(/collides with another proxy listener/i);
    expect(patches()).toEqual([]);
  }
  change(forward(), "127.0.0.1:7891");
  await user.click(button("Save"));
  expect(patches()).toEqual([{ expectedVersion: 14, proxyForwardListen: "127.0.0.1:7891" }]);
});

it("retains conflicting and failed forward drafts, then reloads configured defaults over stale listeners", async () => {
  const { user, snap, refresh, patch, openForward } = await setup();
  await openForward();
  change(extra(), "8181");
  patch.mockRejectedValueOnce(new Error("VERSION_CONFLICT"));
  await user.click(button("Save"));
  expect(extra()).toHaveValue("8181");
  Object.assign(snap.config.proxy as object, { extraPorts: [8282] });
  await refresh();
  await user.click(button("Save"));
  expect(await screen.findByText(/Another client changed Extra loopback ports/)).toBeVisible();
  expect(extra()).toHaveValue("8181");
  expect(patches()).toHaveLength(1);
  await user.click(button("Discard"));
  expect(extra()).toHaveValue("8282");
  snap.proxy.extraPorts = [8282];
  snap.proxy.forwardListen = "127.0.0.1:8080";
  snap.proxy.blockQuic = true;
  snap.config.proxy = { listen: snap.proxy.listen };
  await refresh();
  expect(extra()).toHaveValue("");
  expect(forward()).toHaveValue("");
  expect(screen.getByRole("switch", { name: /QUIC/ })).toHaveAttribute("aria-checked", "false");
});

it("keeps drafts through tab switches, collapses and navigation, and blocks a same-version instance change", async () => {
  const { user, snap, refresh, openForward, openCdn } = await setup();
  await openForward();
  change(forward(), "127.0.0.1:7890");
  await openCdn();
  change(ip(), "1.1.1.1");
  change(feed(), "https://local.example/list");
  const provider = screen.getByRole("tab", { name: /Cloudflare/ });
  fireEvent.keyDown(provider, { key: "ArrowRight" });
  expect(feed()).toHaveValue("");
  await user.click(provider);
  await openCdn();
  await openCdn();
  await user.click(button("Home"));
  expect(await screen.findByText("Discard unsaved changes?")).toBeVisible();
  await user.click(button("Cancel"));
  snap.info.instanceId = "other-core";
  await refresh(false);
  await user.click(button("Save"));
  expect(screen.getAllByText(/The connected Core changed/)).toHaveLength(2);
  expect(button("Add IP")).toBeDisabled();
  expect(button("Save URL")).toBeDisabled();
  expect(ip()).toHaveValue("1.1.1.1");
  expect(feed()).toHaveValue("https://local.example/list");
  expect(forward()).toHaveValue("127.0.0.1:7890");
  expect(patches()).toEqual([]);
});

it("preserves other providers, ignores stale runtime custom IPs and sends exact deletion maps", async () => {
  const { user, snap, refresh, openCdn } = await setup();
  snap.config.probe = { cdnSources: { cloudflare: "https://old.example/list" } };
  await refresh();
  await openCdn();
  expect(screen.queryByRole("button", { name: "Delete 104.16.132.229" })).toBeNull();
  change(ip(), "1.1.1.1");
  change(feed(), "");
  snap.config.probe = {
    cdnCustomIPs: { fastly: ["151.101.1.77"] },
    cdnSources: { cloudflare: "https://old.example/list", fastly: "https://remote.example/list" },
  };
  await refresh();
  await user.click(button("Add IP"));
  await user.click(button("Save URL"));
  expect(patches()).toEqual([
    {
      expectedVersion: 14, cloudflareCustomIPs: ["1.1.1.1"],
      cdnCustomIPs: { cloudflare: ["1.1.1.1"], fastly: ["151.101.1.77"] },
    },
    { expectedVersion: 14, cdnSources: { fastly: "https://remote.example/list" } },
  ]);
});

it("blocks same-provider IP and URL conflicts, preserving both inputs until explicitly discarded", async () => {
  const { user, snap, refresh, openCdn } = await setup();
  await openCdn();
  change(ip(), "1.1.1.1");
  change(feed(), "https://local.example/list");
  snap.config.probe = {
    cdnCustomIPs: { cloudflare: ["8.8.8.8"] },
    cdnSources: { cloudflare: "https://remote.example/list" },
  };
  await refresh();
  expect(button("Add IP")).toBeDisabled();
  expect(button("Save URL")).toBeDisabled();
  expect(screen.getAllByText(/Another client changed/)).toHaveLength(2);
  fireEvent.keyDown(ip(), { key: "Enter" });
  expect(ip()).toHaveValue("1.1.1.1");
  expect(feed()).toHaveValue("https://local.example/list");
  expect(patches()).toEqual([]);
  await user.click(button("Discard"));
  expect(ip()).toHaveValue("");
  expect(feed()).toHaveValue("https://remote.example/list");
});

it("rejects duplicate providers and stages empty custom providers until their first IP is saved", async () => {
  const { user, openCdn } = await setup();
  await openCdn();
  await user.click(button("Add Custom Provider"));
  const id = screen.getByLabelText(/Provider ID/);
  const add = screen.getAllByRole("button", { name: "Add Custom Provider" })[1];
  change(id, "CLOUDFLARE");
  await user.click(add);
  expect(screen.getByRole("alert")).toHaveTextContent(/already exists/);
  change(id, "my-edge");
  await user.click(add);
  expect(screen.getByText(/Save an IP or feed URL/)).toBeVisible();
  expect(patches()).toEqual([]);
  change(screen.getByLabelText("my-edge Edge IP"), "8.8.8.0/24");
  await user.click(button("Add IP"));
  expect(patches()).toEqual([{
    expectedVersion: 12,
    cdnCustomIPs: { cloudflare: ["104.16.132.229", "172.64.155.209"], "my-edge": ["8.8.8.0/24"] },
  }]);
});

it("keeps Demo and legacy Core IP snapshots aligned, including empty-map deletion", () => {
  const legacy = { ...DEMO_SNAPSHOT, config: {} };
  expect(configuredProviderIps(legacy).cloudflare).toEqual(DEMO_SNAPSHOT.cloudflare.customIps);
  const withoutIps = applyDemoProviderIps(DEMO_SNAPSHOT, "cloudflare", []);
  expect(configuredProviderIps(withoutIps)).toEqual({});
  expect(withoutIps.config.probe).toMatchObject({ cdnCustomIPs: {}, cloudflareCustomIPs: [] });
  const withSource = applyDemoProviderSource(withoutIps, "fastly", "https://example.test/feed");
  expect(configuredProviderSources(withSource).fastly).toBe("https://example.test/feed");
  expect(configuredProviderSources(applyDemoProviderSource(withSource, "fastly", ""))).toEqual({});
});
