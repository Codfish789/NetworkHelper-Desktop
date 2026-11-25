import React, { useEffect, useState } from "react";
import type { AuditEntry, CoreSnapshot, DoctorReport, HostsBackupInfo, LogEntry, ResolverNodeResult } from "../types/api";
import { desktopApi } from "../lib/bridge";
import { SUPPORTED_LOCALES, useI18n, type LanguagePreference, type MessageKey } from "../i18n";

export const OverviewPage: React.FC<{
  snapshot: CoreSnapshot;
  backups?: HostsBackupInfo[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}> = ({ snapshot, backups = [], onRefresh, onNotify }) => {
  const { t } = useI18n();
  const enabledRules = (snapshot.rules ?? []).filter((r) => r.enabled).length;
  const modes = snapshot.modes ?? { hostsOptimize: true, sniGuard: false, effectiveMode: "hosts_optimize" };

  async function updateModes(hostsOptimize: boolean, sniGuard: boolean) {
    try {
      await desktopApi.patchConfig({
        expectedVersion: snapshot.configVersion,
        hostsOptimize,
        sniGuard,
      });
      await onRefresh();
      onNotify(t("toast.modesUpdated"));
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  const modeLabelKey = (
    modes.effectiveMode === "hosts_optimize" ||
    modes.effectiveMode === "sni_guard" ||
    modes.effectiveMode === "combined" ||
    modes.effectiveMode === "disabled"
      ? `modes.label.${modes.effectiveMode}`
      : "modes.label.hosts_optimize"
  ) as MessageKey;

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h3 className="text-sm font-semibold">{t("modes.title")}</h3>
            <p className="text-xs text-[var(--muted)]">{t("modes.subtitle")}</p>
          </div>
          <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300 uppercase">
            {t(modeLabelKey)}
          </span>
        </div>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          <label className={`flex items-start gap-3 rounded-lg border p-3.5 cursor-pointer transition ${modes.hostsOptimize ? "border-emerald-500/50 bg-emerald-500/10" : "border-[var(--border)] bg-[var(--surface-alt)]"}`}>
            <input
              type="checkbox"
              checked={modes.hostsOptimize}
              onChange={(e) => updateModes(e.target.checked, modes.sniGuard)}
              className="mt-0.5 h-4 w-4 accent-emerald-500"
            />
            <div>
              <div className="text-xs font-semibold">{t("modes.hostsOptimize")}</div>
              <div className="text-[11px] text-[var(--muted)] mt-0.5">
                {modes.sniGuard ? t("modes.hostsOptimizeCombined") : t("modes.hostsOptimizeOnly")}
              </div>
            </div>
          </label>
          <label className={`flex items-start gap-3 rounded-lg border p-3.5 cursor-pointer transition ${modes.sniGuard ? "border-emerald-500/50 bg-emerald-500/10" : "border-[var(--border)] bg-[var(--surface-alt)]"}`}>
            <input
              type="checkbox"
              checked={modes.sniGuard}
              onChange={(e) => updateModes(modes.hostsOptimize, e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-emerald-500"
            />
            <div>
              <div className="text-xs font-semibold">{t("modes.sniGuard")}</div>
              <div className="text-[11px] text-[var(--muted)] mt-0.5">
                {modes.hostsOptimize ? t("modes.sniGuardCombined") : t("modes.sniGuardOnly")}
              </div>
            </div>
          </label>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard label={t("overview.kpiHosts")} value={String(snapshot.hosts.entryCount)} sub={snapshot.hosts.path} />
        <KpiCard label={t("overview.kpiRules")} value={`${enabledRules} / ${(snapshot.rules ?? []).length}`} sub={t("overview.groupsCount", { count: (snapshot.groups ?? []).length })} />
        <KpiCard label={t("overview.kpiProxy")} value={snapshot.proxy.running ? t("common.running") : t("common.stopped")} sub={`${snapshot.proxy.listen} (${snapshot.proxy.sniMode})`} />
        <KpiCard label={t("overview.kpiScheduler")} value={snapshot.scheduler.running ? t("common.running") : t("common.stopped")} sub={t("overview.schedSub", { runs: snapshot.scheduler.runCount, health: snapshot.scheduler.healthCount })} />
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <h3 className="text-sm font-semibold mb-3">{t("overview.activeHostsTitle")}</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                <th className="py-2">{t("common.domain")}</th>
                <th className="py-2">{t("common.ipAddress")}</th>
                <th className="py-2">{t("common.ruleId")}</th>
              </tr>
            </thead>
            <tbody>
              {(snapshot.hosts.entries ?? []).length === 0 ? (
                <tr><td colSpan={3} className="py-4 text-[var(--muted)]">{t("overview.emptyHosts")}</td></tr>
              ) : (
                snapshot.hosts.entries.map((e) => (
                  <tr key={`${e.domain}-${e.ip}`} className="border-b border-[var(--border)]/60">
                    <td className="py-2 font-medium">{e.domain}</td>
                    <td className="py-2 font-mono">{e.ip}</td>
                    <td className="py-2 text-[var(--muted)]">{e.ruleId || "-"}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <h3 className="text-sm font-semibold mb-3">{t("overview.backupsTitle")}</h3>
        {backups.length === 0 ? (
          <div className="text-xs text-[var(--muted)]">{t("overview.noBackups")}</div>
        ) : (
          <div className="space-y-1.5 text-xs">
            {backups.slice(0, 6).map((b) => (
              <div key={b.id} className="flex items-center justify-between rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2">
                <div className="font-mono">{b.id} <span className="text-[var(--muted)]">({b.sizeBytes} B · {b.createdAt.slice(0, 19).replace("T", " ")})</span></div>
                <button
                  onClick={async () => {
                    try {
                      await desktopApi.restoreBackup(b.id);
                      await onRefresh();
                      onNotify(t("toast.backupRestored", { id: b.id }));
                    } catch (e) {
                      onNotify(String(e), true);
                    }
                  }}
                  className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-300 hover:bg-emerald-500/25"
                >
                  {t("overview.restoreBackupBtn")}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

const KpiCard: React.FC<{ label: string; value: string; sub: string }> = ({ label, value, sub }) => (
  <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-4">
    <div className="text-[11px] uppercase tracking-wider text-[var(--muted)]">{label}</div>
    <div className="mt-1.5 text-2xl font-bold">{value}</div>
    <div className="mt-1 truncate text-xs text-[var(--muted)]">{sub}</div>
  </div>
);

export const ResultsPage: React.FC<{ snapshot: CoreSnapshot }> = ({ snapshot }) => {
  const { t } = useI18n();
  const results = snapshot.lastResults ?? [];
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
      <h3 className="text-sm font-semibold mb-3">{t("results.title", { count: results.length })}</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-[var(--border)] text-[var(--muted)]">
              <th className="py-2">{t("common.rule")}</th>
              <th className="py-2">{t("common.status")}</th>
              <th className="py-2">{t("results.selectedIp")}</th>
              <th className="py-2">{t("common.latency")}</th>
              <th className="py-2">{t("common.jitter")}</th>
              <th className="py-2">{t("common.diagnostics")}</th>
            </tr>
          </thead>
          <tbody>
            {results.length === 0 ? (
              <tr><td colSpan={6} className="py-4 text-[var(--muted)]">{t("results.empty")}</td></tr>
            ) : (
              results.map((r) => (
                <tr key={r.ruleId} className="border-b border-[var(--border)]/60">
                  <td className="py-2 font-semibold">{r.ruleName}</td>
                  <td className="py-2">
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${r.sniBlocked ? "bg-red-500/20 text-red-300" : r.status === "ok" || r.status === "reused" ? "bg-emerald-500/20 text-emerald-300" : "bg-amber-500/20 text-amber-300"}`}>
                      {r.status}
                    </span>
                  </td>
                  <td className="py-2 font-mono">{r.selectedIp || "-"}</td>
                  <td className="py-2">{r.bestLatencyMs != null ? `${r.bestLatencyMs.toFixed(1)} ms` : "-"}</td>
                  <td className="py-2">{r.jitterMs != null ? `${r.jitterMs.toFixed(1)} ms` : "-"}</td>
                  <td className="py-2 text-[var(--muted)]">{r.reason || (r.cloudflareActive ? "Cloudflare Edge Pool" : "")}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export const ResolversPage: React.FC<{
  benchResults: ResolverNodeResult[];
  onNotify: (msg: string, isErr?: boolean) => void;
}> = ({ benchResults, onNotify }) => {
  const { t } = useI18n();
  const [domain, setDomain] = useState("store.steampowered.com");
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
      <div className="flex gap-2">
        <input value={domain} onChange={(e) => setDomain(e.target.value)} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs w-64" />
        <button
          onClick={async () => {
            try {
              await desktopApi.startResolvers(domain);
              onNotify(t("toast.benchStarted"));
            } catch (e) {
              onNotify(String(e), true);
            }
          }}
          className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white"
        >
          {t("resolvers.benchBtn")}
        </button>
      </div>
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-[var(--border)] text-[var(--muted)]">
            <th className="py-2">{t("common.name")}</th>
            <th className="py-2">{t("common.type")}</th>
            <th className="py-2">{t("common.address")}</th>
            <th className="py-2">{t("common.status")}</th>
            <th className="py-2">{t("common.latency")}</th>
            <th className="py-2">{t("common.output")}</th>
          </tr>
        </thead>
        <tbody>
          {benchResults.length === 0 ? (
            <tr><td colSpan={6} className="py-4 text-[var(--muted)]">{t("resolvers.empty")}</td></tr>
          ) : (
            benchResults.map((n, i) => (
              <tr key={i} className="border-b border-[var(--border)]/60">
                <td className="py-2 font-medium">{n.name}</td>
                <td className="py-2 uppercase">{n.type}</td>
                <td className="py-2 font-mono text-[11px]">{n.address}</td>
                <td className="py-2">{n.success ? <span className="text-emerald-400">OK</span> : <span className="text-red-400">FAIL</span>}</td>
                <td className="py-2">{n.latencyMs != null ? `${n.latencyMs.toFixed(1)} ms` : "-"}</td>
                <td className="py-2 text-[var(--muted)]">{n.ips?.join(", ") || n.error}</td>
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
};

export const SchedulerPage: React.FC<{
  snapshot: CoreSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}> = ({ snapshot, onRefresh, onNotify }) => {
  const { t } = useI18n();
  const [refreshSec, setRefreshSec] = useState(snapshot.scheduler.refreshIntervalSec);
  const [healthSec, setHealthSec] = useState(snapshot.scheduler.healthCheckSec);

  const ipu = snapshot.ipAutoUpdate ?? {
    running: false,
    enabled: true,
    intervalSec: 3600,
    attemptsPerInterval: 3,
    attemptSpacingSec: 1200,
    retryBackoffSec: 30,
    refreshCloudflarePool: true,
    probeOnUpdate: true,
    applyOnUpdate: false,
    customFeedUrls: [],
    attemptsInWindow: 0,
    totalAttempts: 0,
    recentEvents: [],
  };

  const [ipEnabled, setIpEnabled] = useState(ipu.enabled);
  const [ipInterval, setIpInterval] = useState(ipu.intervalSec);
  const [ipAttempts, setIpAttempts] = useState(ipu.attemptsPerInterval);
  const [ipBackoff, setIpBackoff] = useState(ipu.retryBackoffSec);
  const [ipRefreshCF, setIpRefreshCF] = useState(ipu.refreshCloudflarePool);
  const [ipProbe, setIpProbe] = useState(ipu.probeOnUpdate);
  const [ipApply, setIpApply] = useState(ipu.applyOnUpdate);
  const [ipFeeds, setIpFeeds] = useState((ipu.customFeedUrls ?? []).join("\n"));
  const [schedDirty, setSchedDirty] = useState(false);

  // Keep local form controls synchronized when config changes externally (without clobbering active user edits).
  useEffect(() => {
    if (schedDirty) return;
    setRefreshSec(snapshot.scheduler.refreshIntervalSec);
    setHealthSec(snapshot.scheduler.healthCheckSec);
    setIpEnabled(ipu.enabled);
    setIpInterval(ipu.intervalSec);
    setIpAttempts(ipu.attemptsPerInterval);
    setIpBackoff(ipu.retryBackoffSec);
    setIpRefreshCF(ipu.refreshCloudflarePool);
    setIpProbe(ipu.probeOnUpdate);
    setIpApply(ipu.applyOnUpdate);
    setIpFeeds((ipu.customFeedUrls ?? []).join("\n"));
  }, [snapshot.configVersion, schedDirty]);

  const computedSpacing = Math.max(1, Math.floor(Math.max(1, ipInterval) / Math.max(1, ipAttempts)));

  async function saveIPSchedule() {
    try {
      const customFeedUrls = ipFeeds
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      await desktopApi.patchConfig({
        expectedVersion: snapshot.configVersion,
        ipAutoUpdate: {
          enabled: ipEnabled,
          intervalSec: Math.max(1, Number(ipInterval) || 3600),
          attemptsPerInterval: Math.min(120, Math.max(1, Number(ipAttempts) || 3)),
          retryBackoffSec: Math.max(1, Number(ipBackoff) || 30),
          refreshCloudflarePool: ipRefreshCF,
          probeOnUpdate: ipProbe,
          applyOnUpdate: ipApply,
          customFeedUrls,
        },
      });
      await onRefresh();
      setSchedDirty(false);
      onNotify(t("toast.ipupSaved"));
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">{t("ipup.title")}</h3>
            <p className="text-xs text-[var(--muted)]">{t("ipup.desc", { sec: computedSpacing })}</p>
          </div>
          <span className={`rounded-full border px-3 py-1 text-xs font-semibold ${ipu.running ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300" : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--muted)]"}`}>
            {ipu.running
              ? t("ipup.runningBadge", { cur: ipu.attemptsInWindow, max: ipu.attemptsPerInterval })
              : t("ipup.stoppedBadge")}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
          <label className="space-y-1">
            <span className="text-[var(--muted)]">{t("ipup.intervalLabel")}</span>
            <input type="number" min={1} value={ipInterval} onChange={(e) => { setSchedDirty(true); setIpInterval(Number(e.target.value)); }} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5" />
          </label>
          <label className="space-y-1">
            <span className="text-[var(--muted)]">{t("ipup.attemptsLabel")}</span>
            <input type="number" min={1} max={120} value={ipAttempts} onChange={(e) => { setSchedDirty(true); setIpAttempts(Number(e.target.value)); }} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5" />
          </label>
          <label className="space-y-1">
            <span className="text-[var(--muted)]">{t("ipup.backoffLabel")}</span>
            <input type="number" min={1} value={ipBackoff} onChange={(e) => { setSchedDirty(true); setIpBackoff(Number(e.target.value)); }} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5" />
          </label>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 flex flex-col justify-center">
            <div className="text-[11px] text-[var(--muted)]">{t("ipup.telemetryLabel")}</div>
            <div className="font-semibold">
              {t("ipup.telemetryVal", { attempts: ipu.totalAttempts, pool: ipu.lastPoolSize ?? snapshot.cloudflare.poolSize })}
            </div>
          </div>
        </div>

        <div className="flex flex-wrap gap-4 text-xs">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipEnabled} onChange={(e) => { setSchedDirty(true); setIpEnabled(e.target.checked); }} className="h-4 w-4 accent-emerald-500" />
            <span>{t("common.enabled")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipRefreshCF} onChange={(e) => { setSchedDirty(true); setIpRefreshCF(e.target.checked); }} className="h-4 w-4 accent-emerald-500" />
            <span>{t("ipup.refreshCf")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipProbe} onChange={(e) => { setSchedDirty(true); setIpProbe(e.target.checked); }} className="h-4 w-4 accent-emerald-500" />
            <span>{t("ipup.probeOnUpdate")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipApply} onChange={(e) => { setSchedDirty(true); setIpApply(e.target.checked); }} className="h-4 w-4 accent-emerald-500" />
            <span>{t("ipup.applyOnUpdate")}</span>
          </label>
        </div>

        <div className="space-y-1.5 text-xs">
          <label className="block text-[var(--muted)]">{t("ipup.feedsLabel")}</label>
          <textarea
            rows={2}
            value={ipFeeds}
            onChange={(e) => { setSchedDirty(true); setIpFeeds(e.target.value); }}
            placeholder="https://example.com/edge-ips.txt"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-2.5 font-mono text-[11px]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button onClick={saveIPSchedule} className="rounded-lg bg-emerald-600 px-3.5 py-1.5 font-semibold text-white hover:bg-emerald-500">
            {t("ipup.saveBtn")}
          </button>
          <button
            onClick={async () => {
              try {
                await desktopApi.ipUpdateAction("run");
                await onRefresh();
                onNotify(t("toast.ipupDone"));
              } catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 font-semibold"
          >
            {t("ipup.runNowBtn")}
          </button>
          <button
            onClick={async () => {
              try { await desktopApi.ipUpdateAction("start"); await onRefresh(); onNotify(t("toast.ipupStarted")); }
              catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 font-semibold text-emerald-300"
          >
            {t("common.start")}
          </button>
          <button
            onClick={async () => {
              try { await desktopApi.ipUpdateAction("stop"); await onRefresh(); onNotify(t("toast.ipupStopped")); }
              catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 font-semibold text-red-300"
          >
            {t("common.stop")}
          </button>
        </div>

        <div className="space-y-1.5 text-xs">
          {(ipu.recentEvents ?? []).slice().reverse().slice(0, 10).map((ev, idx) => (
            <div key={idx} className="rounded border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 flex justify-between gap-2">
              <span>
                <strong className={`uppercase mr-2 ${ev.kind === "error" ? "text-red-400" : "text-emerald-400"}`}>{ev.kind}</strong>
                {ev.message}
              </span>
              <span className="text-[var(--muted)] font-mono shrink-0">{ev.timestamp}</span>
            </div>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
        <h3 className="text-sm font-semibold">{t("sched.title")}</h3>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label>{t("sched.refreshLabel")} <input type="number" value={refreshSec} onChange={(e) => { setSchedDirty(true); setRefreshSec(Number(e.target.value)); }} className="ml-1 w-24 rounded border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1" /></label>
          <label>{t("sched.healthLabel")} <input type="number" value={healthSec} onChange={(e) => { setSchedDirty(true); setHealthSec(Number(e.target.value)); }} className="ml-1 w-24 rounded border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1" /></label>
          <button
            onClick={async () => {
              try {
                await desktopApi.schedulerAction("start", { refreshIntervalSec: refreshSec, healthCheckSec: healthSec });
                setSchedDirty(false);
                await onRefresh();
                onNotify(t("toast.schedStarted"));
              } catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white"
          >
            {t("common.start")}
          </button>
          <button
            onClick={async () => {
              try {
                await desktopApi.schedulerAction("stop");
                await onRefresh();
                onNotify(t("toast.schedStopped"));
              } catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300"
          >
            {t("common.stop")}
          </button>
        </div>
        <div className="space-y-1.5 text-xs">
          {(snapshot.scheduler.recentEvents ?? []).slice().reverse().map((ev, idx) => (
            <div key={idx} className="rounded border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 flex justify-between">
              <span><strong className="uppercase text-emerald-400 mr-2">{ev.kind}</strong>{ev.message}</span>
              <span className="text-[var(--muted)] font-mono">{ev.timestamp}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};

export const DoctorPage: React.FC<{
  report: DoctorReport | null;
  onRun: () => Promise<void>;
  onNotify?: (msg: string, isErr?: boolean) => void;
}> = ({ report, onRun, onNotify }) => {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">{t("doctor.title")}</h3>
        <div className="flex gap-2">
          <button
            onClick={async () => {
              try {
                const bundle = await desktopApi.supportBundle();
                const text = JSON.stringify(bundle, null, 2);
                if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
                  await navigator.clipboard.writeText(text);
                  onNotify?.(t("toast.bundleCopied"));
                } else {
                  const blob = new Blob([text], { type: "application/json" });
                  const url = URL.createObjectURL(blob);
                  const a = document.createElement("a");
                  a.href = url;
                  a.download = "networkhelper-support-bundle.json";
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(url), 1000);
                  onNotify?.(t("toast.bundleCopied"));
                }
              } catch (e) {
                onNotify?.(String(e), true);
              }
            }}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold"
          >
            {t("doctor.exportBundleBtn")}
          </button>
          <button onClick={onRun} className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white">{t("doctor.runBtn")}</button>
        </div>
      </div>
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-[var(--border)] text-[var(--muted)]">
            <th className="py-2">{t("common.status")}</th>
            <th className="py-2">{t("common.check")}</th>
            <th className="py-2">{t("common.detailsGuidance")}</th>
          </tr>
        </thead>
        <tbody>
          {(report?.items ?? []).map((it) => (
            <tr key={it.id} className="border-b border-[var(--border)]/60">
              <td className="py-2 font-semibold uppercase">{it.status}</td>
              <td className="py-2 font-medium">{it.name}</td>
              <td className="py-2">
                <div>{it.detail}</div>
                {it.hint && <div className="text-[var(--muted)] mt-0.5">&rarr; {it.hint}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

export const LogsPage: React.FC<{ logs: LogEntry[]; auditLogs?: AuditEntry[] }> = ({ logs, auditLogs = [] }) => {
  const { t } = useI18n();
  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <h3 className="text-sm font-semibold mb-3">{t("logs.title", { count: logs.length })}</h3>
        <pre className="rounded-lg bg-[#070c0b] p-4 font-mono text-[11px] text-emerald-100/90 max-h-[380px] overflow-auto whitespace-pre-wrap">
          {logs.length === 0
            ? t("logs.waiting")
            : logs.map((l) => `${l.timestamp} [${l.level.toUpperCase()}] ${l.component}: ${l.message}`).join("\n")}
        </pre>
      </div>
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <h3 className="text-sm font-semibold mb-3">{t("logs.auditTitle", { count: auditLogs.length })}</h3>
        <pre className="rounded-lg bg-[#070c0b] p-4 font-mono text-[11px] text-amber-100/90 max-h-[260px] overflow-auto whitespace-pre-wrap">
          {auditLogs.length === 0
            ? "--"
            : auditLogs.map((a) => `${a.timestamp} [${a.outcome.toUpperCase()}] ${a.action} (${a.actor}) ${a.detail || ""}`).join("\n")}
        </pre>
      </div>
    </div>
  );
};

export const SettingsPage: React.FC<{
  snapshot: CoreSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}> = ({ snapshot, onRefresh, onNotify }) => {
  const { preference, setPreference, t } = useI18n();
  const [cfCustom, setCfCustom] = useState((snapshot.cloudflare.customIps ?? []).join("\n"));
  const [hostsOptimize, setHostsOptimize] = useState(snapshot.modes?.hostsOptimize ?? true);
  const [sniGuard, setSniGuard] = useState(snapshot.modes?.sniGuard ?? false);
  const [langPref, setLangPref] = useState<LanguagePreference>(preference);
  const [settingsDirty, setSettingsDirty] = useState(false);

  useEffect(() => {
    if (settingsDirty) return;
    setCfCustom((snapshot.cloudflare.customIps ?? []).join("\n"));
    setHostsOptimize(snapshot.modes?.hostsOptimize ?? true);
    setSniGuard(snapshot.modes?.sniGuard ?? false);
  }, [snapshot.configVersion, settingsDirty]);

  useEffect(() => {
    setLangPref(preference);
  }, [preference]);

  async function save() {
    try {
      const ips = cfCustom.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
      setPreference(langPref);
      await desktopApi.patchConfig({
        expectedVersion: snapshot.configVersion,
        language: langPref,
        hostsOptimize,
        sniGuard,
        cloudflareCustomIPs: ips,
      });
      await onRefresh();
      setSettingsDirty(false);
      onNotify(t("toast.settingsSaved"));
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4 max-w-2xl">
      <h3 className="text-sm font-semibold">{t("settings.title")}</h3>
      <div className="space-y-1.5 text-xs">
        <label className="block text-[var(--muted)]">{t("settings.languageLabel")}</label>
        <select
          value={langPref}
          onChange={(e) => {
            const next = e.target.value as LanguagePreference;
            setLangPref(next);
            setPreference(next);
          }}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-xs"
        >
          <option value="auto">{t("settings.languageAuto")}</option>
          {SUPPORTED_LOCALES.map((opt) => (
            <option key={opt.code} value={opt.code}>
              {opt.nativeName} ({opt.code})
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-2 text-xs">
        <label className="block text-[var(--muted)]">{t("settings.modesLabel")}</label>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={hostsOptimize} onChange={(e) => { setSettingsDirty(true); setHostsOptimize(e.target.checked); }} className="h-4 w-4 accent-emerald-500" />
            <span>{t("settings.hoLabel")}</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={sniGuard} onChange={(e) => { setSettingsDirty(true); setSniGuard(e.target.checked); }} className="h-4 w-4 accent-emerald-500" />
            <span>{t("settings.sgLabel")}</span>
          </label>
        </div>
      </div>
      <div className="space-y-2 text-xs">
        <label className="block text-[var(--muted)]">{t("settings.cfCustomLabel")}</label>
        <textarea rows={4} value={cfCustom} onChange={(e) => { setSettingsDirty(true); setCfCustom(e.target.value); }} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-2.5 font-mono" />
      </div>
      <div className="flex gap-2">
        <button onClick={save} className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white">{t("settings.saveBtn")}</button>
        <button
          onClick={async () => {
            try { await desktopApi.cloudflareRefresh(); await onRefresh(); onNotify(t("toast.cfRefreshed")); } catch (e) { onNotify(String(e), true); }
          }}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2 text-xs font-semibold"
        >
          {t("settings.refreshCfBtn", { count: snapshot.cloudflare.poolSize })}
        </button>
      </div>
    </div>
  );
};
