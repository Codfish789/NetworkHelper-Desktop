import { beforeEach, afterEach, it, expect, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import { DEMO_SNAPSHOT } from "./services/demoData";
import { RuleEditorModal } from "./components/modals/RuleEditorModal";
import { normalizeDesktopPreferences } from "./services/client";
import { isValidRuleDomain, isValidOutboundInterface } from "./utils/validation";
import { planPreset, capturePreset, planRuleEdit } from "./utils/ruleChanges";
import type { CustomScenarioPreset, Rule } from "./types/api";

const listeners = new Map<string, (ev: { payload: unknown }) => void>();
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name, handler) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  }),
}));

const first: Rule = {
  id: "one", name: "First", group: "Development", domains: ["a.audit.test"], enabled: true,
};
const second: Rule = {
  id: "two", name: "Second", group: "Development", domains: ["b.audit.test"], enabled: false,
};

beforeEach(() => {
  listeners.clear();
  invoke.mockReset();
  localStorage.clear();
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
});
afterEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

function setupApp(customPresets: CustomScenarioPreset[] = [], dynamicCount = 0) {
  const snap = structuredClone(DEMO_SNAPSHOT);
  snap.rules = [{ ...first, tlsCheck: false }, { ...second }];
  snap.rulesVersion = 7;
  snap.hosts = { ...snap.hosts, entries: [], entryCount: 0, dynamicEntryCount: dynamicCount };
  snap.groups = [{ name: "Development", total: 2, enabled: 1 }];
  let prefs = normalizeDesktopPreferences({
    autoCheckUpdates: false, onboardingCompleted: true, customPresets,
  });
  invoke.mockImplementation(async (cmd, args) => {
    switch (cmd) {
      case "set_ui_locale": return "en-US";
      case "ensure_engine_ready": return { ready: true, mode: "service", actionTaken: "already_connected" };
      case "desktop_get_preferences": return structuredClone(prefs);
      case "desktop_set_preferences":
        prefs = structuredClone(args.prefs);
        return prefs;
      case "core_snapshot": return structuredClone(snap);
      case "core_hosts_backups":
      case "core_logs": return [];
      case "core_restore_hosts": return { success: true, hostsCommitted: true };
      default: return {};
    }
  });
  render(<App />);
  const user = userEvent.setup();
  const showRules = async () => user.click(await screen.findByRole("button", { name: "Rules" }));
  const remoteEdit = async (changes: Partial<Rule>) => {
    const reads = () => invoke.mock.calls.filter(([k]) => k === "core_snapshot").length;
    const previous = reads();
    Object.assign(snap.rules[0], changes);
    snap.rulesVersion++;
    snap.groups[0].enabled = snap.rules.filter((rule) => rule.enabled).length;
    const event = listeners.get("core-event");
    if (!event) throw Error("Core event listener missing");
    await act(async () => {
      event({ payload: {
        type: "rules.updated",
        payload: { rules: snap.rules, groups: snap.groups, version: snap.rulesVersion },
      } });
    });
    await waitFor(() => expect(reads()).toBeGreaterThan(previous), { timeout: 3000 });
  };
  const remoteConfig = async (changes: Record<string, unknown>) => {
    const reads = () => invoke.mock.calls.filter(([k]) => k === "core_snapshot").length;
    const previous = reads();
    Object.assign(snap.config, changes);
    snap.configVersion++;
    const event = listeners.get("core-event");
    if (!event) throw Error("Core event listener missing");
    await act(async () => {
      event({ payload: { type: "config.updated", payload: { version: snap.configVersion } } });
    });
    await waitFor(() => expect(reads()).toBeGreaterThan(previous), { timeout: 3000 });
  };
  return { user, snap, showRules, remoteEdit, remoteConfig };
}

it("keeps commas, inline flags and RE2 escape case in both editor domain lists", async () => {
  const user = userEvent.setup();
  const save = vi.fn(async () => {});
  const rule = {
    ...first,
    domains: ["re:^cdn-[0-9]{1,3}\\.audit\\.test$", "*.img-*.audit.test"],
    excludeDomains: ["re:(?i)^abc\\.audit\\.test$", "re:^cdn-\\D{2,5}\\.audit\\.test$"],
  };
  render(<RuleEditorModal open initialRule={rule} onSave={save} onClose={() => {}} />);
  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save" }));
  expect(save).toHaveBeenCalledWith(expect.objectContaining(rule), true);
});

it("uses UTF-8 byte limits and never evaluates a JavaScript-only lookaround as RE2", () => {
  expect(isValidOutboundInterface("网".repeat(21))).toBe(true);
  expect(isValidOutboundInterface("网".repeat(22))).toBe(false);
  expect(isValidRuleDomain("re:" + "网".repeat(43))).toBe(false);
  expect(isValidRuleDomain("re:^(?=foo)foo\\.audit\\.test$")).toBe(false);
  expect(isValidRuleDomain("re:(abc)\\1")).toBe(false);
  expect(isValidRuleDomain("re:(?i)^abc\\.audit\\.test$")).toBe(true);
  expect(isValidRuleDomain("*.img-*.audit.test")).toBe(true);
  expect(isValidRuleDomain("re:^cdn-[[:alpha:](]+\\.audit\\.test$")).toBe(true);
});

it("merges a rename with a concurrent disable using the new Core version", async () => {
  const { user, showRules, remoteEdit } = setupApp();
  await showRules();
  await user.click(await screen.findByRole("button", { name: "Edit First" }));
  const dlg = within(screen.getByRole("dialog"));
  await user.type(dlg.getByDisplayValue("First"), " renamed");
  await remoteEdit({ enabled: false });
  await user.click(dlg.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("core_patch_rule", {
    id: "one", patch: { name: "First renamed", expectedVersion: 8 },
  }));
});

it("keeps the draft and rejects concurrent changes to the same field", async () => {
  const { user, showRules, remoteEdit } = setupApp();
  await showRules();
  await user.click(await screen.findByRole("button", { name: "Edit First" }));
  const dlg = within(screen.getByRole("dialog"));
  await user.type(dlg.getByDisplayValue("First"), " local");
  await remoteEdit({ name: "Different" });
  await user.click(dlg.getByRole("button", { name: "Save" }));
  expect(await dlg.findByText(/Another client changed name/)).toBeInTheDocument();
  expect(dlg.getByDisplayValue("First local")).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("core_patch_rule", expect.anything());
  expect(planRuleEdit(first, first, undefined).conflicts).toContain("id");
});

it("sends an explicit TLS override clear with optimistic concurrency", async () => {
  const { user, showRules } = setupApp();
  await showRules();
  await user.click(await screen.findByRole("button", { name: "Edit First" }));
  const dlg = within(screen.getByRole("dialog"));
  await user.selectOptions(dlg.getByLabelText("TLS Verification"), "inherit");
  await user.click(dlg.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("core_patch_rule", {
    id: "one", patch: { clearTlsCheck: true, expectedVersion: 7 },
  }));
});

it("distinguishes case-sensitive full groups from partial selections", () => {
  const rules = [first, second, { ...first, id: "three", group: "development" }];
  const preset = capturePreset(rules);
  expect(preset).toEqual({ groups: ["development"], ruleIds: ["one"] });
  const current = planPreset(rules, 7, new Set(preset.groups), preset.ruleIds);
  expect(current.selection.enabledRuleIds).toEqual(["one", "three"]);
  expect([current.enable, current.disable, current.missing]).toEqual([0, 0, 0]);
});

it("preserves a partial group across save and replay without enabling new rules", async () => {
  const { user, showRules } = setupApp();
  await showRules();
  await user.click(await screen.findByRole("button", { name: "Save Preset" }));
  const dlg = within(screen.getByRole("dialog"));
  await user.type(dlg.getByLabelText("Preset Name"), "OnlyOne");
  await user.click(dlg.getByRole("button", { name: "Save" }));
  await user.click(await screen.findByRole("button", { name: /Presets?: OnlyOne/i }));
  expect(invoke).toHaveBeenCalledWith("desktop_set_preferences", {
    prefs: expect.objectContaining({
      customPresets: [expect.objectContaining({ groups: [], ruleIds: ["one"] })],
    }),
  });
  expect(invoke).not.toHaveBeenCalledWith("core_toggle_group", expect.anything());
  expect(invoke).not.toHaveBeenCalledWith("core_apply_rule_selection", expect.anything());
});

it("blocks zero matches and confirms partial matches before one atomic request", async () => {
  const { user, showRules } = setupApp([
    { id: "old", name: "Old", groups: ["Removed"] },
    { id: "mix", name: "Mixed", groups: ["Removed"], ruleIds: ["two"] },
  ]);
  await showRules();
  await user.click(await screen.findByRole("button", { name: "Presets: Old" }));
  expect(await screen.findByText(/No rules match this preset/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Presets: Mixed" }));
  const dlg = within(screen.getByRole("dialog"));
  expect(dlg.getByText(/Enable 1 and disable 1 rules/)).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("core_apply_rule_selection", expect.anything());
  await user.click(dlg.getByRole("button", { name: "Apply preset" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("core_apply_rule_selection", {
    selection: { enabledRuleIds: ["two"], expectedVersion: 7 },
  }));
  expect(invoke).not.toHaveBeenCalledWith("core_toggle_group", expect.anything());
});

it("treats dynamic DNS mappings as active even when hosts has no static entries", async () => {
  const { user } = setupApp([], 3);
  expect((await screen.findAllByText(/3 dynamic mappings/)).length).toBeGreaterThan(0);
  await user.click(screen.getByRole("button", { name: "Restore mappings" }));
  expect(invoke.mock.calls.some(([cmd]) => cmd === "core_restore_hosts")).toBe(true);
});

it("refuses to save an editor opened on a different Core, even with the same rule ID", async () => {
  const { user, snap, showRules, remoteEdit } = setupApp();
  await showRules();
  await user.click(await screen.findByRole("button", { name: "Edit First" }));
  const dlg = within(screen.getByRole("dialog"));
  await user.type(dlg.getByDisplayValue("First"), " local");
  snap.info.instanceId = "other-core";
  await remoteEdit({ enabled: false });
  await user.click(dlg.getByRole("button", { name: "Save" }));
  expect(await dlg.findByText(/connected Core changed/)).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("core_patch_rule", expect.anything());
});

it("merges an upstream fallback switch without writing the other client's resolver list", async () => {
  const { user, snap, remoteConfig } = setupApp();
  snap.config.resolvers = [{ type: "doh", address: "https://dns.quad9.net/dns-query", enabled: true }];
  snap.config.fallbackToSystem = true;
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: /Upstream DNS Resolvers/i }));
  await user.click(screen.getByRole("switch", { name: "Fallback to system DNS" }));
  await remoteConfig({ resolvers: [{ type: "udp", address: "9.9.9.9:53", enabled: true }] });
  const buttons = screen.getAllByRole("button", { name: "Save" });
  await user.click(buttons[buttons.length - 1]);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("core_patch_config", {
    patch: { expectedVersion: snap.configVersion, fallbackToSystem: false },
  }));
});

it("does not overwrite a concurrent probe tuning edit", async () => {
  const { user, snap, remoteConfig } = setupApp();
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: /Probe & Scoring Tuning/i }));
  const timeout = screen.getByLabelText("Timeout (ms)");
  await user.clear(timeout);
  await user.type(timeout, "2500");
  await remoteConfig({ probe: { ...(snap.config.probe as object), timeoutMs: 3000 } });
  const buttons = screen.getAllByRole("button", { name: "Save" });
  await user.click(buttons[buttons.length - 1]);
  expect(await screen.findByText(/Another client changed timeoutMs/)).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalledWith("core_patch_config", expect.anything());
  expect((timeout as HTMLInputElement).value).toBe("2500");
});

const restoreBatch = Array.from({ length: 48 }, (_, i) => ({
  ...first, id: "restored-" + i, domains: ["edge-" + i + ".audit.test"],
  tlsCheck: false,
}));
const restoreBundle = {
  formatVersion: 1,
  source: "webui",
  customRules: restoreBatch,
  subscriptions: [{
    id: "example", name: "Feed", url: "https://example.org/rules", enabled: true,
    updateIntervalSec: 0, autoApply: false,
  }],
  customPresets: [{ id: "partial", name: "Selected", ruleIds: [restoreBatch[0].id] }],
};

async function previewRestore() {
  const app = setupApp();
  await app.user.click(await screen.findByRole("button", { name: "Settings" }));
  const input = await screen.findByLabelText("Import Backup");
  const file = new File(["{}"], "test.json", { type: "application/json" });
  Object.defineProperty(file, "text", { value: async () => JSON.stringify(restoreBundle) });
  fireEvent.change(input, { target: { files: [file] } });
  const dialog = await screen.findByRole("dialog");
  return { ...app, confirm: () => app.user.click(within(dialog).getByRole("button", { name: "Import Backup" })) };
}

it("restores a WebUI batch in one versioned call, followed by subscriptions and presets", async () => {
  const { confirm } = await previewRestore();
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd, args) =>
    cmd === "core_restore_rules" ? { imported: restoreBatch.length, total: 50, version: 8 } : fallback(cmd, args));
  await confirm();
  expect(await screen.findByText(/Restored \(48 rules, 1 subscriptions\)/)).toBeInTheDocument();
  expect(invoke.mock.calls.filter(([name]) => name === "core_restore_rules")).toEqual([
    ["core_restore_rules", { restore: { expectedVersion: 7, rules: restoreBatch } }],
  ]);
  expect(invoke.mock.calls.some(([name]) => name === "core_upsert_rule")).toBe(false);
  expect(invoke).toHaveBeenCalledWith("core_upsert_subscription", { subscription: restoreBundle.subscriptions[0] });
  expect(invoke).toHaveBeenCalledWith("desktop_set_preferences", {
    prefs: expect.objectContaining({ customPresets: [{ ...restoreBundle.customPresets[0], groups: [] }] }),
  });
});

it("stops after an incomplete rule restore and shows the reported count", async () => {
  const { confirm } = await previewRestore();
  const fallback = invoke.getMockImplementation()!;
  invoke.mockImplementation(async (cmd, args) =>
    cmd === "core_restore_rules" ? { imported: 3 } : fallback(cmd, args));
  await confirm();
  expect(await screen.findByText(/Restore stopped after 0 settings, 3 rules and 0 subscriptions/)).toBeInTheDocument();
  expect(invoke.mock.calls.some(([name]) => ["core_upsert_subscription", "desktop_set_preferences"].includes(name))).toBe(false);
});

it("will not restore a preview after a concurrent catalogue edit", async () => {
  const { remoteEdit, confirm } = await previewRestore();
  await remoteEdit({ enabled: false });
  await confirm();
  expect(await screen.findByText(/select the backup again/i)).toBeInTheDocument();
  expect(invoke.mock.calls.some(([name]) => name === "core_restore_rules")).toBe(false);
});

it("checks the backup file size before reading it and surfaces read errors", async () => {
  const { user } = setupApp();
  await user.click(await screen.findByRole("button", { name: "Settings" }));
  const input = await screen.findByLabelText("Import Backup");
  const text = vi.fn().mockRejectedValue(new Error("cannot read file"));
  fireEvent.change(input, { target: { files: [{ size: 5 * 1024 * 1024 + 1, text }] } });
  expect(await screen.findByText(/up to 5 MiB/)).toBeInTheDocument();
  expect(text).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { files: [{ size: 2, text }] } });
  expect(await screen.findByText(/backup file could not be read/i)).toBeInTheDocument();
  expect(text).toHaveBeenCalledOnce();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("refreshes the Core identity before a delayed restore retry and stops on replacement", async () => {
  const { confirm, snap } = await previewRestore();
  const fallback = invoke.getMockImplementation()!;
  let rejected = false;
  invoke.mockImplementation(async (cmd, args) => {
    if (cmd === "core_restore_rules") {
      rejected = true;
      throw new Error("Core HTTP 429 [RATE_LIMITED] retryable=true retryAfterSec=1");
    }
    if (rejected && cmd === "core_snapshot") {
      return { ...snap, info: { ...snap.info, instanceId: "other-instance" } };
    }
    return fallback(cmd, args);
  });
  await confirm();
  expect(await screen.findByText(/Restore stopped.*select the backup again/i, {}, { timeout: 3000 })).toBeInTheDocument();
  expect(invoke.mock.calls.filter(([cmd]) => cmd === "core_restore_rules")).toHaveLength(1);
  expect(invoke.mock.calls.some(([cmd]) => cmd === "core_upsert_subscription")).toBe(false);
});
