import React, { useState } from "react";
import type { CoreSnapshot, DoctorReport, LogEntry, ResolverNodeResult } from "../types/api";
import { desktopApi } from "../lib/bridge";

export const OverviewPage: React.FC<{
  snapshot: CoreSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}> = ({ snapshot, onRefresh, onNotify }) => {
  const enabledRules = snapshot.rules.filter((r) => r.enabled).length;
  const modes = snapshot.modes ?? { hostsOptimize: true, sniGuard: false, effectiveMode: "hosts_optimize" };

  async function updateModes(hostsOptimize: boolean, sniGuard: boolean) {
    try {
      await desktopApi.patchConfig({
        expectedVersion: snapshot.configVersion,
        hostsOptimize,
        sniGuard,
      });
      await onRefresh();
      onNotify(`Modes updated (${hostsOptimize && sniGuard ? "Hosts Optimize + SNI Guard" : hostsOptimize ? "Hosts Optimize" : sniGuard ? "SNI Guard" : "Disabled"})`);
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
          <div>
            <h3 className="text-sm font-semibold">Operating Modes</h3>
            <p className="text-xs text-[var(--muted)]">
              Enable Hosts Optimize for fastest-IP acceleration, SNI Guard for anti-SNI blocking, or both together.
            </p>
          </div>
          <span className="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300 uppercase">
            {modes.effectiveMode.replace("_", " ")}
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
              <div className="text-xs font-semibold">Hosts Optimize</div>
              <div className="text-[11px] text-[var(--muted)] mt-0.5">
                {modes.sniGuard
                  ? "Probes & ranks fastest upstream edge IPs for the local SNI Guard proxy."
                  : "Modifies hosts file directly to point domains to the fastest verified IP."}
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
              <div className="text-xs font-semibold">SNI Guard</div>
              <div className="text-[11px] text-[var(--muted)] mt-0.5">
                {modes.hostsOptimize
                  ? "Applies anti-SNI blocking via local loopback TLS proxy on top of optimized IPs."
                  : "Performs anti-SNI blocking only (no latency probing or IP acceleration)."}
              </div>
            </div>
          </label>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <KpiCard label="Managed Hosts Entries" value={String(snapshot.hosts.entryCount)} sub={snapshot.hosts.path} />
        <KpiCard label="Enabled Rules" value={`${enabledRules} / ${snapshot.rules.length}`} sub={`${snapshot.groups.length} groups`} />
        <KpiCard label="Local MITM Proxy" value={snapshot.proxy.running ? "Running" : "Stopped"} sub={`${snapshot.proxy.listen} (${snapshot.proxy.sniMode})`} />
        <KpiCard label="Dual-Cycle Scheduler" value={snapshot.scheduler.running ? "Running" : "Stopped"} sub={`Runs: ${snapshot.scheduler.runCount} · Health: ${snapshot.scheduler.healthCount}`} />
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <h3 className="text-sm font-semibold mb-3">Active Managed Hosts Mappings</h3>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                <th className="py-2">Domain</th>
                <th className="py-2">IP Address</th>
                <th className="py-2">Rule ID</th>
              </tr>
            </thead>
            <tbody>
              {(snapshot.hosts.entries ?? []).length === 0 ? (
                <tr><td colSpan={3} className="py-4 text-[var(--muted)]">No managed entries active yet. Use Preview &amp; Apply in the top bar.</td></tr>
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
  const results = snapshot.lastResults ?? [];
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
      <h3 className="text-sm font-semibold mb-3">Probe Results &amp; SNI Diagnostics ({results.length})</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b border-[var(--border)] text-[var(--muted)]">
              <th className="py-2">Rule</th>
              <th className="py-2">Status</th>
              <th className="py-2">Selected IP</th>
              <th className="py-2">Latency</th>
              <th className="py-2">Jitter</th>
              <th className="py-2">Diagnostics</th>
            </tr>
          </thead>
          <tbody>
            {results.length === 0 ? (
              <tr><td colSpan={6} className="py-4 text-[var(--muted)]">Run Probe Only or Preview &amp; Apply to gather telemetry.</td></tr>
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
                  <td className="py-2">{r.bestLatencyMs ? `${r.bestLatencyMs.toFixed(1)} ms` : "-"}</td>
                  <td className="py-2">{r.jitterMs ? `${r.jitterMs.toFixed(1)} ms` : "-"}</td>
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
  const [domain, setDomain] = useState("store.steampowered.com");
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
      <div className="flex gap-2">
        <input value={domain} onChange={(e) => setDomain(e.target.value)} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs w-64" />
        <button
          onClick={async () => {
            try {
              await desktopApi.startResolvers(domain);
              onNotify("DNS resolver benchmark started");
            } catch (e) {
              onNotify(String(e), true);
            }
          }}
          className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white"
        >
          Benchmark All Resolvers
        </button>
      </div>
      <table className="w-full text-left text-xs">
        <thead>
          <tr className="border-b border-[var(--border)] text-[var(--muted)]">
            <th className="py-2">Name</th><th className="py-2">Type</th><th className="py-2">Address</th><th className="py-2">Status</th><th className="py-2">Latency</th><th className="py-2">Output</th>
          </tr>
        </thead>
        <tbody>
          {benchResults.length === 0 ? (
            <tr><td colSpan={6} className="py-4 text-[var(--muted)]">Click Benchmark All Resolvers to measure DoH / DoT / UDP / System latency.</td></tr>
          ) : (
            benchResults.map((n, i) => (
              <tr key={i} className="border-b border-[var(--border)]/60">
                <td className="py-2 font-medium">{n.name}</td>
                <td className="py-2 uppercase">{n.type}</td>
                <td className="py-2 font-mono text-[11px]">{n.address}</td>
                <td className="py-2">{n.success ? <span className="text-emerald-400">OK</span> : <span className="text-red-400">FAIL</span>}</td>
                <td className="py-2">{n.latencyMs.toFixed(1)} ms</td>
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
      onNotify("Scheduled IP-list auto-update settings saved");
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold">Scheduled IP-List Auto-Update &amp; Probe Attempts</h3>
            <p className="text-xs text-[var(--muted)]">
              Distribute scheduled IP-list refresh and probe attempts across a configurable time window (current cadence: 1 attempt every {computedSpacing}s).
            </p>
          </div>
          <span className={`rounded-full border px-3 py-1 text-xs font-semibold ${ipu.running ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300" : "border-[var(--border)] bg-[var(--surface-alt)] text-[var(--muted)]"}`}>
            {ipu.running ? `RUNNING · ${ipu.attemptsInWindow}/${ipu.attemptsPerInterval} IN WINDOW` : "STOPPED"}
          </span>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4 text-xs">
          <label className="space-y-1">
            <span className="text-[var(--muted)]">Interval Window (sec)</span>
            <input type="number" min={1} value={ipInterval} onChange={(e) => setIpInterval(Number(e.target.value))} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5" />
          </label>
          <label className="space-y-1">
            <span className="text-[var(--muted)]">Attempts per Interval (1..120)</span>
            <input type="number" min={1} max={120} value={ipAttempts} onChange={(e) => setIpAttempts(Number(e.target.value))} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5" />
          </label>
          <label className="space-y-1">
            <span className="text-[var(--muted)]">Retry Backoff (sec)</span>
            <input type="number" min={1} value={ipBackoff} onChange={(e) => setIpBackoff(Number(e.target.value))} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5" />
          </label>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 flex flex-col justify-center">
            <div className="text-[11px] text-[var(--muted)]">Total Attempts / Pool Size</div>
            <div className="font-semibold">{ipu.totalAttempts} attempts · {ipu.lastPoolSize ?? snapshot.cloudflare.poolSize} IPs</div>
          </div>
        </div>

        <div className="flex flex-wrap gap-4 text-xs">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipEnabled} onChange={(e) => setIpEnabled(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            <span>Enabled</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipRefreshCF} onChange={(e) => setIpRefreshCF(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            <span>Refresh Cloudflare Pool</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipProbe} onChange={(e) => setIpProbe(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            <span>Probe Enabled Rules on Attempt</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={ipApply} onChange={(e) => setIpApply(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            <span>Auto-Apply Optimal IPs</span>
          </label>
        </div>

        <div className="space-y-1.5 text-xs">
          <label className="block text-[var(--muted)]">Custom IP / CIDR Feed URLs (optional, one per line or comma-separated)</label>
          <textarea
            rows={2}
            value={ipFeeds}
            onChange={(e) => setIpFeeds(e.target.value)}
            placeholder="https://example.com/edge-ips.txt"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-2.5 font-mono text-[11px]"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <button onClick={saveIPSchedule} className="rounded-lg bg-emerald-600 px-3.5 py-1.5 font-semibold text-white hover:bg-emerald-500">
            Save IP Schedule
          </button>
          <button
            onClick={async () => {
              try {
                await desktopApi.ipUpdateAction("run");
                await onRefresh();
                onNotify("IP-list update attempt completed");
              } catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 font-semibold"
          >
            Run Attempt Now
          </button>
          <button
            onClick={async () => {
              try { await desktopApi.ipUpdateAction("start"); await onRefresh(); onNotify("IP auto-update started"); }
              catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 font-semibold text-emerald-300"
          >
            Start
          </button>
          <button
            onClick={async () => {
              try { await desktopApi.ipUpdateAction("stop"); await onRefresh(); onNotify("IP auto-update stopped"); }
              catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 font-semibold text-red-300"
          >
            Stop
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
        <h3 className="text-sm font-semibold">Dual-Cycle Refresh &amp; Health-Check Scheduler</h3>
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label>Refresh (sec): <input type="number" value={refreshSec} onChange={(e) => setRefreshSec(Number(e.target.value))} className="ml-1 w-24 rounded border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1" /></label>
          <label>Health Check (sec): <input type="number" value={healthSec} onChange={(e) => setHealthSec(Number(e.target.value))} className="ml-1 w-24 rounded border border-[var(--border)] bg-[var(--surface-alt)] px-2 py-1" /></label>
          <button
            onClick={async () => {
              try {
                await desktopApi.schedulerAction("start", { refreshIntervalSec: refreshSec, healthCheckSec: healthSec });
                await onRefresh();
                onNotify("Scheduler started");
              } catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white"
          >
            Start
          </button>
          <button
            onClick={async () => {
              try {
                await desktopApi.schedulerAction("stop");
                await onRefresh();
                onNotify("Scheduler stopped");
              } catch (e) { onNotify(String(e), true); }
            }}
            className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300"
          >
            Stop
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
}> = ({ report, onRun }) => (
  <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4">
    <div className="flex items-center justify-between">
      <h3 className="text-sm font-semibold">Read-Only System Diagnostics (Doctor)</h3>
      <button onClick={onRun} className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white">Run Diagnostics</button>
    </div>
    <table className="w-full text-left text-xs">
      <thead>
        <tr className="border-b border-[var(--border)] text-[var(--muted)]">
          <th className="py-2">Status</th><th className="py-2">Check</th><th className="py-2">Details &amp; Guidance</th>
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

export const LogsPage: React.FC<{ logs: LogEntry[] }> = ({ logs }) => (
  <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
    <h3 className="text-sm font-semibold mb-3">Real-Time Core Logs ({logs.length})</h3>
    <pre className="rounded-lg bg-[#070c0b] p-4 font-mono text-[11px] text-emerald-100/90 max-h-[540px] overflow-auto whitespace-pre-wrap">
      {logs.length === 0
        ? "Waiting for Core logs..."
        : logs.map((l) => `${l.timestamp} [${l.level.toUpperCase()}] ${l.component}: ${l.message}`).join("\n")}
    </pre>
  </div>
);

export const SettingsPage: React.FC<{
  snapshot: CoreSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isErr?: boolean) => void;
}> = ({ snapshot, onRefresh, onNotify }) => {
  const [cfCustom, setCfCustom] = useState((snapshot.cloudflare.customIps ?? []).join("\n"));
  const [hostsOptimize, setHostsOptimize] = useState(snapshot.modes?.hostsOptimize ?? true);
  const [sniGuard, setSniGuard] = useState(snapshot.modes?.sniGuard ?? false);

  async function save() {
    try {
      const ips = cfCustom.split(/[\r\n,]+/).map((s) => s.trim()).filter(Boolean);
      await desktopApi.patchConfig({
        expectedVersion: snapshot.configVersion,
        hostsOptimize,
        sniGuard,
        cloudflareCustomIPs: ips,
      });
      await onRefresh();
      onNotify("Settings saved transactionally");
    } catch (e) {
      onNotify(String(e), true);
    }
  }

  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-4 max-w-2xl">
      <h3 className="text-sm font-semibold">Core Operational Settings</h3>
      <div className="space-y-2 text-xs">
        <label className="block text-[var(--muted)]">Operating Modes</label>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={hostsOptimize} onChange={(e) => setHostsOptimize(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            <span>Hosts Optimize (fastest IP acceleration)</span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={sniGuard} onChange={(e) => setSniGuard(e.target.checked)} className="h-4 w-4 accent-emerald-500" />
            <span>SNI Guard (anti-SNI blocking via local TLS proxy)</span>
          </label>
        </div>
      </div>
      <div className="space-y-2 text-xs">
        <label className="block text-[var(--muted)]">Custom Cloudflare Anycast IPs (highest priority, IPv4 / IPv6)</label>
        <textarea rows={4} value={cfCustom} onChange={(e) => setCfCustom(e.target.value)} className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-2.5 font-mono" />
      </div>
      <div className="flex gap-2">
        <button onClick={save} className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white">Save Configuration</button>
        <button
          onClick={async () => {
            try { await desktopApi.cloudflareRefresh(); await onRefresh(); onNotify("Cloudflare pool refreshed"); } catch (e) { onNotify(String(e), true); }
          }}
          className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-4 py-2 text-xs font-semibold"
        >
          Refresh Cloudflare Edge Pool ({snapshot.cloudflare.poolSize} IPs)
        </button>
      </div>
    </div>
  );
};
