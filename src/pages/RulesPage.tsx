import React, { useMemo, useState } from "react";
import { Plus, Trash2, Download, Upload, Search } from "lucide-react";
import type { Rule, RuleGroup } from "../types/api";
import { desktopApi } from "../lib/bridge";

interface Props {
  rules: Rule[];
  groups: RuleGroup[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const RulesPage: React.FC<Props> = ({ rules, groups, onRefresh, onNotify }) => {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "enabled" | "disabled">("all");
  const [adding, setAdding] = useState(false);
  const [importing, setImporting] = useState(false);
  const [newRule, setNewRule] = useState({ id: "", name: "", group: "Custom", domains: "", staticIPs: "" });
  const [packText, setPackText] = useState("");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return rules.filter((r) => {
      if (filter === "enabled" && !r.enabled) return false;
      if (filter === "disabled" && r.enabled) return false;
      if (!q) return true;
      return (
        r.id.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.group.toLowerCase().includes(q) ||
        r.domains.some((d) => d.toLowerCase().includes(q))
      );
    });
  }, [rules, query, filter]);

  async function toggleRule(r: Rule) {
    try {
      await desktopApi.patchRule(r.id, { enabled: !r.enabled });
      await onRefresh();
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  async function toggleGroup(group: string, enabled: boolean) {
    try {
      await desktopApi.toggleGroup(group, enabled);
      await onRefresh();
      onNotify(`Group '${group}' ${enabled ? "enabled" : "disabled"}`);
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  async function submitNewRule(e: React.FormEvent) {
    e.preventDefault();
    const domains = newRule.domains.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    const staticIPs = newRule.staticIPs.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    try {
      await desktopApi.upsertRule({
        id: newRule.id.trim(),
        name: newRule.name.trim() || newRule.id.trim(),
        group: newRule.group.trim() || "Custom",
        enabled: true,
        domains,
        staticIPs,
      });
      setAdding(false);
      setNewRule({ id: "", name: "", group: "Custom", domains: "", staticIPs: "" });
      await onRefresh();
      onNotify("Custom rule saved");
    } catch (err) {
      onNotify(String(err), true);
    }
  }

  async function handleImport() {
    try {
      const trimmed = packText.trim();
      if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
        await desktopApi.importRules(undefined, trimmed);
      } else {
        await desktopApi.importRules(trimmed, undefined);
      }
      setImporting(false);
      setPackText("");
      await onRefresh();
      onNotify("Rule pack imported");
    } catch (err) {
      onNotify(String(err), true);
    }
  }

  async function handleExport() {
    try {
      const yaml = await desktopApi.exportRules();
      const blob = new Blob([yaml], { type: "application/yaml" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "networkhelper-rules.yaml";
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      onNotify(String(err), true);
    }
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div className="flex items-center gap-2">
            <div className="relative">
              <Search className="h-3.5 w-3.5 absolute left-2.5 top-2.5 text-[var(--muted)]" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search rules or domains..."
                className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] pl-8 pr-3 py-1.5 text-xs w-60"
              />
            </div>
            {(["all", "enabled", "disabled"] as const).map((f) => (
              <button
                key={f}
                onClick={() => setFilter(f)}
                className={`rounded-lg px-2.5 py-1.5 text-xs font-medium border ${
                  filter === f
                    ? "border-emerald-500 bg-emerald-500/20 text-emerald-300"
                    : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--muted)]"
                }`}
              >
                {f.toUpperCase()}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <button
              onClick={() => setAdding((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white"
            >
              <Plus className="h-3.5 w-3.5" /> Add Rule
            </button>
            <button
              onClick={() => setImporting((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold"
            >
              <Upload className="h-3.5 w-3.5" /> Import Pack
            </button>
            <button
              onClick={handleExport}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold"
            >
              <Download className="h-3.5 w-3.5" /> Export YAML
            </button>
          </div>
        </div>

        {adding && (
          <form onSubmit={submitNewRule} className="mb-4 grid grid-cols-1 gap-2 rounded-lg border border-emerald-500/30 bg-[var(--surface-alt)] p-3 md:grid-cols-5">
            <input required placeholder="id (kebab-case)" value={newRule.id} onChange={(e) => setNewRule({ ...newRule, id: e.target.value })} className="rounded border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs" />
            <input placeholder="Display Name" value={newRule.name} onChange={(e) => setNewRule({ ...newRule, name: e.target.value })} className="rounded border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs" />
            <input placeholder="Group" value={newRule.group} onChange={(e) => setNewRule({ ...newRule, group: e.target.value })} className="rounded border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs" />
            <input required placeholder="domains (a.com, b.com)" value={newRule.domains} onChange={(e) => setNewRule({ ...newRule, domains: e.target.value })} className="rounded border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5 text-xs" />
            <button type="submit" className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">Save Rule</button>
          </form>
        )}

        {importing && (
          <div className="mb-4 space-y-2 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <textarea
              rows={4}
              value={packText}
              onChange={(e) => setPackText(e.target.value)}
              placeholder="Paste YAML/JSON rule pack content or an https:// pack URL..."
              className="w-full rounded border border-[var(--border)] bg-[var(--surface)] p-2 text-xs font-mono"
            />
            <button onClick={handleImport} className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">Import Now</button>
          </div>
        )}

        <div className="flex flex-wrap gap-2 mb-4">
          {groups.map((g) => (
            <div key={g.name} className="flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-2.5 py-1 text-xs">
              <span className="font-medium">{g.name}</span>
              <span className="text-[var(--muted)]">({g.enabled}/{g.total})</span>
              <button onClick={() => toggleGroup(g.name, true)} className="text-emerald-400 hover:underline ml-1">On</button>
              <button onClick={() => toggleGroup(g.name, false)} className="text-amber-400 hover:underline">Off</button>
            </div>
          ))}
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                <th className="py-2 pr-3">Enabled</th>
                <th className="py-2 pr-3">Rule</th>
                <th className="py-2 pr-3">Group</th>
                <th className="py-2 pr-3">Domains</th>
                <th className="py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => (
                <tr key={r.id} className="border-b border-[var(--border)]/60">
                  <td className="py-2 pr-3">
                    <input type="checkbox" checked={r.enabled} onChange={() => toggleRule(r)} className="accent-emerald-500 h-4 w-4" />
                  </td>
                  <td className="py-2 pr-3">
                    <div className="font-semibold">{r.name}</div>
                    <div className="text-[11px] text-[var(--muted)] font-mono">{r.id}</div>
                  </td>
                  <td className="py-2 pr-3">{r.group}</td>
                  <td className="py-2 pr-3 font-mono text-[11px]">
                    {r.domains.slice(0, 3).join(", ")}
                    {r.domains.length > 3 && ` +${r.domains.length - 3}`}
                  </td>
                  <td className="py-2 text-right">
                    <button
                      onClick={async () => {
                        try {
                          await desktopApi.deleteRule(r.id);
                          await onRefresh();
                          onNotify(`Deleted rule ${r.id}`);
                        } catch (e) {
                          onNotify(String(e), true);
                        }
                      }}
                      className="text-red-400 hover:text-red-300 p-1"
                      title="Delete rule"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
