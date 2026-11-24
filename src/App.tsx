import React, { useCallback, useEffect, useState } from "react";
import {
  Activity,
  ListChecks,
  CloudDownload,
  Gauge,
  Globe,
  Shield,
  Clock,
  ServerCog,
  Stethoscope,
  Terminal,
  Settings,
  Sun,
  Moon,
  Languages,
} from "lucide-react";
import { desktopApi } from "./lib/bridge";
import { translate, type Locale } from "./i18n";
import type {
  ApplyPlan,
  CoreSnapshot,
  DoctorReport,
  EndpointConfig,
  LogEntry,
  ResolverNodeResult,
  ServiceBridgeStatus,
} from "./types/api";
import { ServicePage } from "./pages/ServicePage";
import { RulesPage } from "./pages/RulesPage";
import { SubscriptionsPage } from "./pages/SubscriptionsPage";
import { ProxyPage } from "./pages/ProxyPage";
import {
  DoctorPage,
  LogsPage,
  OverviewPage,
  ResolversPage,
  ResultsPage,
  SchedulerPage,
  SettingsPage,
} from "./pages/OverviewAndOps";

type NavKey =
  | "overview"
  | "rules"
  | "subscriptions"
  | "results"
  | "resolvers"
  | "proxy"
  | "scheduler"
  | "service"
  | "doctor"
  | "logs"
  | "settings";

const NAV_ITEMS: { key: NavKey; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: "overview", icon: Activity },
  { key: "rules", icon: ListChecks },
  { key: "subscriptions", icon: CloudDownload },
  { key: "results", icon: Gauge },
  { key: "resolvers", icon: Globe },
  { key: "proxy", icon: Shield },
  { key: "scheduler", icon: Clock },
  { key: "service", icon: ServerCog },
  { key: "doctor", icon: Stethoscope },
  { key: "logs", icon: Terminal },
  { key: "settings", icon: Settings },
];

export default function App() {
  const [nav, setNav] = useState<NavKey>("overview");
  const [locale, setLocale] = useState<Locale>(() =>
    navigator.language.startsWith("zh") ? "zh" : "en"
  );
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  const [connected, setConnected] = useState(false);
  const [snapshot, setSnapshot] = useState<CoreSnapshot | null>(null);
  const [serviceStatus, setServiceStatus] = useState<ServiceBridgeStatus | null>(null);
  const [endpoint, setEndpoint] = useState<EndpointConfig | null>(null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [resolvers, setResolvers] = useState<ResolverNodeResult[]>([]);
  const [previewPlan, setPreviewPlan] = useState<ApplyPlan | null>(null);
  const [toasts, setToasts] = useState<{ id: number; msg: string; err?: boolean }[]>([]);

  const notify = useCallback((msg: string, err = false) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t.slice(-4), { id, msg, err }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4000);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const [ep, svc] = await Promise.all([
        desktopApi.getCoreEndpoint(),
        desktopApi.serviceStatus(),
      ]);
      setEndpoint(ep);
      setServiceStatus(svc);
    } catch {
      // Browser-only dev mode fallback
    }
    try {
      const snap = await desktopApi.snapshot();
      setSnapshot(snap);
      setConnected(true);
    } catch {
      setConnected(false);
    }
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  useEffect(() => {
    refreshAll();
    let unlistenEv = () => {};
    let unlistenConn = () => {};
    desktopApi.onCoreEvent((ev) => {
      const type = String(ev.type ?? "");
      const payload = ev.payload as Record<string, unknown> | undefined;
      if (type === "job.completed" && payload?.kind === "preview" && payload?.report) {
        setPreviewPlan(payload.report as ApplyPlan);
      }
      if (type === "job.completed" && payload?.kind === "resolvers" && Array.isArray(payload?.report)) {
        setResolvers(payload.report as ResolverNodeResult[]);
      }
      if (type === "log.entry" && payload) {
        setLogs((prev) => [...prev.slice(-400), payload as unknown as LogEntry]);
        return;
      }
      refreshAll();
    }).then((fn) => { unlistenEv = fn; });
    desktopApi.onCoreConnection((c) => setConnected(c)).then((fn) => { unlistenConn = fn; });
    return () => {
      unlistenEv();
      unlistenConn();
    };
  }, [refreshAll]);

  const t = (k: string) => translate(locale, k);
  const activeJob = snapshot?.activeJob;

  return (
    <div className="flex h-screen overflow-hidden bg-[var(--bg)] text-[var(--text)]">
      {/* Sidebar */}
      <aside className="flex w-60 flex-col border-r border-[#1a3832] bg-[var(--sidebar)] p-4 text-emerald-50">
        <div className="flex items-center gap-3 px-2 pb-5">
          <div className="grid h-9 w-9 place-items-center rounded-lg bg-gradient-to-br from-emerald-500 to-emerald-700 font-extrabold text-white">
            NH
          </div>
          <div className="min-w-0">
            <div className="text-sm font-bold leading-tight">NetworkHelper</div>
            <div className="truncate text-[11px] text-emerald-300/75">
              {connected && snapshot ? `Core v${snapshot.info.version}` : t("disconnected")}
            </div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto">
          {NAV_ITEMS.map(({ key, icon: Icon }) => (
            <button
              key={key}
              onClick={async () => {
                setNav(key);
                if (key === "doctor") {
                  try { setDoctor(await desktopApi.doctor()); } catch {}
                }
                if (key === "logs") {
                  try { setLogs(await desktopApi.logs()); } catch {}
                }
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium transition ${
                nav === key
                  ? "bg-emerald-500/20 text-emerald-300 font-semibold"
                  : "text-emerald-100/75 hover:bg-white/5 hover:text-white"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{t(key)}</span>
            </button>
          ))}
        </nav>

        <div className="mt-4 space-y-2 border-t border-[#1a3832] pt-3">
          <div className="rounded-full bg-white/5 px-2.5 py-1 text-center text-[11px] text-emerald-200/80">
            {serviceStatus?.serviceModeActive
              ? t("serviceModeActive")
              : serviceStatus?.sidecarRunning
              ? t("sidecarModeActive")
              : connected
              ? "External Core"
              : t("disconnected")}
          </div>
          <div className="flex gap-1.5">
            <button
              onClick={() => setLocale((l) => (l === "en" ? "zh" : "en"))}
              className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-white/15 py-1.5 text-[11px] hover:bg-white/10"
            >
              <Languages className="h-3.5 w-3.5" /> {locale === "en" ? "中文" : "EN"}
            </button>
            <button
              onClick={() => setTheme((th) => (th === "dark" ? "light" : "dark"))}
              className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-white/15 py-1.5 text-[11px] hover:bg-white/10"
            >
              {theme === "dark" ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            </button>
          </div>
        </div>
      </aside>

      {/* Main workspace */}
      <div className="flex flex-1 flex-col min-w-0 overflow-hidden">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] bg-[var(--surface)] px-6 py-3.5">
          <div className="flex items-center gap-2 text-xs">
            <span className="rounded-full border border-emerald-500/35 bg-[var(--surface-alt)] px-3 py-1 font-semibold text-emerald-300">
              MODE: {snapshot?.modes?.effectiveMode ? snapshot.modes.effectiveMode.replace("_", " ").toUpperCase() : "--"}
            </span>
            <span className={`rounded-full border px-3 py-1 font-semibold ${snapshot?.hosts.writable ? "border-emerald-500/40 text-emerald-400" : "border-amber-500/40 text-amber-300"}`}>
              HOSTS: {snapshot ? `${snapshot.hosts.entryCount} (${snapshot.hosts.writable ? "WRITABLE" : "READ-ONLY"})` : "--"}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => desktopApi.startHealth().then(() => notify("Health check started")).catch((e) => notify(String(e), true))}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold hover:opacity-90"
            >
              {t("healthCheck")}
            </button>
            <button
              onClick={() => desktopApi.startProbe(false, false).then(() => notify("Probe started")).catch((e) => notify(String(e), true))}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold hover:opacity-90"
            >
              {t("probeOnly")}
            </button>
            <button
              onClick={() => desktopApi.startPreview(false, false).then(() => notify("Generating hosts diff preview...")).catch((e) => notify(String(e), true))}
              className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              {t("previewApply")}
            </button>
            <button
              onClick={() => desktopApi.restoreHosts(false).then(() => { refreshAll(); notify("Hosts restored"); }).catch((e) => notify(String(e), true))}
              className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-500/25"
            >
              {t("restoreHosts")}
            </button>
          </div>
        </header>

        {activeJob && (activeJob.status === "running" || activeJob.status === "canceling") && (
          <div className="flex items-center gap-4 border-b border-emerald-500/30 bg-emerald-500/10 px-6 py-2.5 text-xs">
            <div className="min-w-48">
              <strong className="uppercase">{activeJob.kind}</strong> · {activeJob.message || activeJob.phase}
            </div>
            <div className="h-2 flex-1 overflow-hidden rounded-full bg-[var(--surface-alt)]">
              <div
                className="h-full bg-emerald-500 transition-all"
                style={{ width: `${activeJob.total > 0 ? Math.max(8, Math.round((activeJob.done / activeJob.total) * 100)) : 35}%` }}
              />
            </div>
            <button
              onClick={() => desktopApi.cancelJob(activeJob.jobId).catch((e) => notify(String(e), true))}
              className="rounded-lg border border-red-500/40 bg-red-500/15 px-2.5 py-1 text-xs font-semibold text-red-300"
            >
              {t("cancel")}
            </button>
          </div>
        )}

        <main className="flex-1 overflow-y-auto p-6">
          {nav === "service" ? (
            <ServicePage serviceStatus={serviceStatus} endpoint={endpoint} onRefresh={refreshAll} onNotify={notify} />
          ) : !snapshot ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center space-y-3">
              <h2 className="text-base font-semibold">NetworkHelper-Core is not connected</h2>
              <p className="text-xs text-[var(--muted)]">
                Open the <strong>System Service</strong> tab to install &amp; start privileged Service Mode (recommended) or launch User Sidecar Mode.
              </p>
              <button onClick={() => setNav("service")} className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white">
                Open System Service Manager
              </button>
            </div>
          ) : nav === "overview" ? (
            <OverviewPage snapshot={snapshot} onRefresh={refreshAll} onNotify={notify} />
          ) : nav === "rules" ? (
            <RulesPage rules={snapshot.rules} groups={snapshot.groups} onRefresh={refreshAll} onNotify={notify} />
          ) : nav === "subscriptions" ? (
            <SubscriptionsPage subscriptions={snapshot.subscriptions ?? []} onRefresh={refreshAll} onNotify={notify} />
          ) : nav === "results" ? (
            <ResultsPage snapshot={snapshot} />
          ) : nav === "resolvers" ? (
            <ResolversPage benchResults={resolvers} onNotify={notify} />
          ) : nav === "proxy" ? (
            <ProxyPage snapshot={snapshot} onRefresh={refreshAll} onNotify={notify} />
          ) : nav === "scheduler" ? (
            <SchedulerPage snapshot={snapshot} onRefresh={refreshAll} onNotify={notify} />
          ) : nav === "doctor" ? (
            <DoctorPage report={doctor} onRun={async () => setDoctor(await desktopApi.doctor())} />
          ) : nav === "logs" ? (
            <LogsPage logs={logs} />
          ) : (
            <SettingsPage snapshot={snapshot} onRefresh={refreshAll} onNotify={notify} />
          )}
        </main>
      </div>

      {/* Preview-then-Commit Diff Modal */}
      {previewPlan && (
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-6">
          <div className="flex max-h-[82vh] w-full max-w-3xl flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
              <h3 className="text-sm font-semibold">Confirm Hosts Optimization Plan ({previewPlan.planId})</h3>
              <button onClick={() => setPreviewPlan(null)} className="text-lg text-[var(--muted)] hover:text-white">&times;</button>
            </div>
            <div className="overflow-y-auto p-5 text-xs space-y-3">
              <div className="text-[var(--muted)]">
                Added: <strong className="text-emerald-400">{previewPlan.summary.added}</strong> ·
                Replaced: <strong className="text-amber-300">{previewPlan.summary.replaced}</strong> ·
                Removed: <strong className="text-red-400">{previewPlan.summary.removed}</strong> ·
                Unchanged: <strong>{previewPlan.summary.unchanged}</strong>
              </div>
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                    <th className="py-1.5">Action</th><th className="py-1.5">Domain</th><th className="py-1.5">Current IP</th><th className="py-1.5">Planned IP</th>
                  </tr>
                </thead>
                <tbody>
                  {previewPlan.changes.map((c, idx) => (
                    <tr key={idx} className="border-b border-[var(--border)]/50">
                      <td className="py-1.5 uppercase font-semibold">{c.action}</td>
                      <td className="py-1.5">{c.domain}</td>
                      <td className="py-1.5 font-mono text-[var(--muted)]">{c.oldIp || "-"}</td>
                      <td className="py-1.5 font-mono text-emerald-300">{c.newIp || "-"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex justify-end gap-2 border-t border-[var(--border)] px-5 py-3">
              <button onClick={() => setPreviewPlan(null)} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-1.5 text-xs font-semibold">Cancel</button>
              <button
                onClick={async () => {
                  try {
                    await desktopApi.commitPreview(previewPlan.planId);
                    setPreviewPlan(null);
                    await refreshAll();
                    notify("Hosts optimization committed cleanly!");
                  } catch (e) {
                    notify(String(e), true);
                  }
                }}
                className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                Commit Changes to Hosts
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast notifications */}
      <div className="fixed bottom-4 right-4 z-50 space-y-2">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            className={`rounded-lg border px-4 py-2.5 text-xs shadow-xl bg-[var(--surface)] ${
              toast.err ? "border-red-500/60 text-red-200" : "border-emerald-500/60 text-emerald-100"
            }`}
          >
            {toast.msg}
          </div>
        ))}
      </div>
    </div>
  );
}
