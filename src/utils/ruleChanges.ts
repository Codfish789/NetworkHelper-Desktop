import type { Rule, RulePatch, RuleSelectionRequest } from "../types/api";

function editable(rule: Rule) {
  return {
    name: rule.name,
    group: rule.group || "Custom",
    domains: rule.domains,
    resolveDomains: rule.resolveDomains ?? [],
    staticIPs: rule.staticIPs ?? [],
    forceCloudflare: Boolean(rule.forceCloudflare),
    probeUrl: rule.probeUrl ?? "",
    note: rule.note ?? "",
    port: rule.port ?? 0,
    sniMode: rule.sniMode ?? "",
    mode: rule.mode ?? "",
    preferFamily: rule.preferFamily ?? "",
    cdnProvider: rule.cdnProvider ?? "",
    customSni: rule.customSni ?? "",
    excludeDomains: rule.excludeDomains ?? [],
    tlsCheck: rule.tlsCheck,
  };
}

// Compare only fields owned by the editor. In particular the enable switch
// may have changed on a different client while the dialog was open.
export function planRuleEdit(original: Rule, draft: Rule, current: Rule | undefined) {
  const patch: RulePatch = {};
  const conflicts: string[] = [];
  if (!current || original.id !== current.id || original.id !== draft.id ||
      !!original.builtin !== !!current.builtin || original.subscriptionId !== current.subscriptionId) {
    return { patch, conflicts: ["id"] };
  }
  const before = editable(original);
  const after = editable(draft);
  const remote = editable(current);
  for (const key of Object.keys(before) as (keyof typeof before)[]) {
    const base = JSON.stringify(before[key]);
    const next = JSON.stringify(after[key]);
    const live = JSON.stringify(remote[key]);
    if (base === next || live === next) continue;
    if (base !== live) {
      conflicts.push(key);
    } else if (key === "tlsCheck" && after[key] == null) {
      patch.clearTlsCheck = true;
    } else {
      Object.assign(patch, { [key]: after[key] });
    }
  }
  return { patch, conflicts };
}

export function capturePreset(rules: readonly Rule[]) {
  const full = new Set<string>();
  const partial = new Set<string>();
  for (const rule of rules) {
    (rule.enabled ? full : partial).add(rule.group || "Custom");
  }
  for (const name of partial) full.delete(name);
  const ruleIds = rules
    .filter((r) => r.enabled && !full.has(r.group || "Custom"))
    .map((r) => r.id);
  return { groups: [...full], ruleIds };
}

export function planPreset(
  rules: readonly Rule[],
  expectedVersion: number,
  groups: ReadonlySet<string>,
  ids: readonly string[] = [],
  all = false,
) {
  const missingGroups = new Set(groups);
  const missingIds = new Set(ids);
  const selected = new Set(ids);
  const enabledRuleIds: string[] = [];
  let enable = 0;
  let disable = 0;
  for (const rule of rules) {
    const group = rule.group || "Custom";
    missingGroups.delete(group);
    missingIds.delete(rule.id);
    const want = all || groups.has(group) || selected.has(rule.id);
    if (want) enabledRuleIds.push(rule.id);
    if (want && !rule.enabled) enable++;
    if (!want && rule.enabled) disable++;
  }
  return {
    selection: { expectedVersion, enabledRuleIds } satisfies RuleSelectionRequest,
    enable,
    disable,
    missing: all ? 0 : missingGroups.size + missingIds.size,
  };
}
