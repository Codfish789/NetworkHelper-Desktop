import React, { useState } from "react";
import type { Subscription } from "../types/api";
import { desktopApi } from "../lib/bridge";

export const SubscriptionsPage: React.FC<{
  subscriptions: Subscription[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}> = ({ subscriptions, onRefresh, onNotify }) => {
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [intervalSec, setIntervalSec] = useState(3600);
  const [groupPrefix, setGroupPrefix] = useState("");
  const [autoApply, setAutoApply] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function saveSubscription(e: React.FormEvent) {
    e.preventDefault();
    if (!id.trim() || !url.trim()) {
      onNotify("Subscription ID and HTTP(S) URL are required", true);
      return;
    }
    try {
      await desktopApi.upsertSubscription({
        id: id.trim(),
        name: name.trim() || id.trim(),
        url: url.trim(),
        enabled: true,
        updateIntervalSec: Math.max(0, Number(intervalSec) || 0),
        autoApply,
        groupPrefix: groupPrefix.trim(),
      });
      setId("");
      setName("");
      setUrl("");
      setGroupPrefix("");
      await onRefresh();
      onNotify("Cloud subscription saved");
    } catch (err) {
      onNotify(String(err), true);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Add Cloud Subscription Source</h3>
            <p className="text-xs text-[var(--muted)]">
              Periodically pull remote YAML/JSON acceleration rule packs over HTTP(S) with ETag/SHA-256 deduplication and automatic local apply.
            </p>
          </div>
          <button
            onClick={async () => {
              setBusyId("__all__");
              try {
                const res = await desktopApi.syncAllSubscriptions(false, false);
                await onRefresh();
                onNotify(`Synced ${res.length} enabled subscription(s)`);
              } catch (err) {
                onNotify(String(err), true);
              } finally {
                setBusyId(null);
              }
            }}
            disabled={busyId !== null}
            className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            Sync All Enabled
          </button>
        </div>

        <form onSubmit={saveSubscription} className="grid grid-cols-1 gap-3 md:grid-cols-6 text-xs">
          <input
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder="Subscription ID (e.g. cloud-edge)"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 md:col-span-1"
          />
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Display Name"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 md:col-span-1"
          />
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/networkhelper-pack.yaml"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 md:col-span-2"
          />
          <input
            type="number"
            min={0}
            value={intervalSec}
            onChange={(e) => setIntervalSec(Number(e.target.value))}
            placeholder="Interval (sec, 0=manual)"
            title="Update interval in seconds (0 = manual only)"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 md:col-span-1"
          />
          <input
            value={groupPrefix}
            onChange={(e) => setGroupPrefix(e.target.value)}
            placeholder="Group Prefix (optional)"
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 md:col-span-1"
          />
          <div className="flex flex-wrap items-center justify-between gap-3 md:col-span-6">
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={autoApply}
                onChange={(e) => setAutoApply(e.target.checked)}
                className="h-4 w-4 accent-emerald-500"
              />
              <span>Automatically apply pulled cloud configuration locally (honoring active Hosts Optimize / SNI Guard modes)</span>
            </label>
            <button
              type="submit"
              className="rounded-lg bg-emerald-600 px-4 py-1.5 font-semibold text-white hover:bg-emerald-500"
            >
              Save Subscription
            </button>
          </div>
        </form>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <h3 className="text-sm font-semibold mb-3">Configured Subscriptions ({subscriptions.length})</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                <th className="py-2">On</th>
                <th className="py-2">Subscription</th>
                <th className="py-2">Cloud URL</th>
                <th className="py-2">Policy</th>
                <th className="py-2">Rules</th>
                <th className="py-2">Last Sync</th>
                <th className="py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {subscriptions.length === 0 ? (
                <tr>
                  <td colSpan={7} className="py-6 text-center text-[var(--muted)]">
                    No cloud subscriptions configured yet. Add an HTTP(S) subscription URL above to pull cloud rules automatically.
                  </td>
                </tr>
              ) : (
                subscriptions.map((sub) => (
                  <tr key={sub.id} className="border-b border-[var(--border)]/60">
                    <td className="py-2.5">
                      <input
                        type="checkbox"
                        checked={sub.enabled}
                        onChange={async (e) => {
                          try {
                            await desktopApi.patchSubscription(sub.id, { enabled: e.target.checked });
                            await onRefresh();
                          } catch (err) {
                            onNotify(String(err), true);
                          }
                        }}
                        className="h-4 w-4 accent-emerald-500"
                      />
                    </td>
                    <td className="py-2.5">
                      <div className="font-semibold">{sub.name || sub.id}</div>
                      <div className="text-[11px] text-[var(--muted)]">
                        {sub.id}
                        {sub.groupPrefix ? ` · prefix: ${sub.groupPrefix}` : ""}
                      </div>
                    </td>
                    <td className="py-2.5 font-mono text-[11px] max-w-xs truncate" title={sub.url}>
                      {sub.url}
                    </td>
                    <td className="py-2.5">
                      <div>{sub.updateIntervalSec > 0 ? `Every ${sub.updateIntervalSec}s` : "Manual"}</div>
                      <div className="text-[11px] text-[var(--muted)]">{sub.autoApply ? "Auto-Apply" : "Pull Only"}</div>
                    </td>
                    <td className="py-2.5 font-semibold">{sub.ruleCount ?? 0}</td>
                    <td className="py-2.5">
                      {sub.lastError ? (
                        <span className="rounded-full bg-red-500/20 px-2 py-0.5 text-[11px] text-red-300" title={sub.lastError}>
                          Error: {sub.lastError.slice(0, 36)}
                        </span>
                      ) : sub.lastSuccessAt ? (
                        <span className="rounded-full bg-emerald-500/20 px-2 py-0.5 text-[11px] text-emerald-300">
                          {sub.lastSuccessAt.slice(0, 19).replace("T", " ")}
                        </span>
                      ) : (
                        <span className="text-[var(--muted)]">Never synced</span>
                      )}
                    </td>
                    <td className="py-2.5 text-right space-x-1.5 whitespace-nowrap">
                      <button
                        disabled={busyId !== null}
                        onClick={async () => {
                          setBusyId(sub.id);
                          try {
                            const res = await desktopApi.syncSubscription(sub.id, true, false);
                            await onRefresh();
                            onNotify(`Synced ${res.subscriptionId}: ${res.ruleCount} rules (applied=${res.applied})`);
                          } catch (err) {
                            onNotify(String(err), true);
                          } finally {
                            setBusyId(null);
                          }
                        }}
                        className="rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                      >
                        Sync Now
                      </button>
                      <button
                        disabled={busyId !== null}
                        onClick={async () => {
                          try {
                            await desktopApi.deleteSubscription(sub.id, true);
                            await onRefresh();
                            onNotify(`Deleted subscription ${sub.id}`);
                          } catch (err) {
                            onNotify(String(err), true);
                          }
                        }}
                        className="rounded-lg border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-[11px] font-semibold text-red-300 hover:bg-red-500/25 disabled:opacity-50"
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
