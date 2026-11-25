import React, { useCallback, useEffect, useRef, useState } from "react";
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
import { SUPPORTED_LOCALES, useI18n, type Locale, type MessageKey } from "./i18n";
import type {
  ApplyPlan,
  AuditEntry,
  CoreSnapshot,
  DoctorReport,
  EndpointConfig,
  HealthReport,
  HostsBackupInfo,
  JobSnapshot,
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

const NAV_ITEMS: { key: NavKey; labelKey: MessageKey; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: "overview", labelKey: "nav.overview", icon: Activity },
  { key: "rules", labelKey: "nav.rules", icon: ListChecks },
  { key: "subscriptions", labelKey: "nav.subscriptions", icon: CloudDownload },
  { key: "results", labelKey: "nav.results", icon: Gauge },
  { key: "resolvers", labelKey: "nav.resolvers", icon: Globe },
  { key: "proxy", labelKey: "nav.proxy", icon: Shield },
  { key: "scheduler", labelKey: "nav.scheduler", icon: Clock },
  { key: "service", labelKey: "nav.service", icon: ServerCog },
  { key: "doctor", labelKey: "nav.doctor", icon: Stethoscope },
  { key: "logs", labelKey: "nav.logs", icon: Terminal },
  { key: "settings", labelKey: "nav.settings", icon: Settings },
];

export default function App() {
  const { locale, setPreference, t } = useI18n();
  const [nav, setNav] = useState<NavKey>("overview");
  const [theme, setTheme] = useState<"dark" | "light">(() => {
    try {
      const saved = localStorage.getItem("nh.desktop.theme");
      return saved === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  });
  const [connected, setConnected] = useState(false);
  const [snapshot, setSnapshot] = useState<CoreSnapshot | null>(null);
  const [serviceStatus, setServiceStatus] = useState<ServiceBridgeStatus | null>(null);
  const [endpoint, setEndpoint] = useState<EndpointConfig | null>(null);
  const [doctor, setDoctor] = useState<DoctorReport | null>(null);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditEntry[]>([]);
  const [backups, setBackups] = useState<HostsBackupInfo[]>([]);
  const [resolvers, setResolvers] = useState<ResolverNodeResult[]>([]);
  const [previewPlan, setPreviewPlan] = useState<ApplyPlan | null>(null);
  const [healthReport, setHealthReport] = useState<HealthReport | null>(null);
  const [toasts, setToasts] = useState<{ id: number; msg: string; err?: boolean }[]>([]);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshSeqRef = useRef(0);

  const notify = useCallback((msg: string, err = false) => {
    const id = Date.now() + Math.random();
    setToasts((prev) => [...prev.slice(-4), { id, msg, err }]);
    setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 4000);
  }, []);

  const refreshAll = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const [ep, svc] = await Promise.all([
        desktopApi.getCoreEndpoint(),
        desktopApi.serviceStatus(),
      ]);
      if (seq !== refreshSeqRef.current) return;
      setEndpoint(ep);
      setServiceStatus(svc);
    } catch {
      // Browser-only dev mode fallback
    }
    try {
      const [snap, bks] = await Promise.all([
        desktopApi.snapshot(),
        desktopApi.hostsBackups().catch(() => [] as HostsBackupInfo[]),
      ]);
      if (seq !== refreshSeqRef.current) return;
      setSnapshot(snap);
      setBackups(bks);
      setConnected(true);
    } catch {
      if (seq !== refreshSeqRef.current) return;
      setConnected(false);
    }
  }, []);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      refreshAll();
    }, 250);
  }, [refreshAll]);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("nh.desktop.theme", theme);
    } catch {}
  }, [theme]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setPreviewPlan(null);
        setHealthReport(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Synchronize active UI locale with Rust shell (Accept-Language + native System Tray)
  useEffect(() => {
    desktopApi.setUiLocale(locale).catch(() => {});
  }, [locale]);

  useEffect(() => {
    refreshAll();
    let cancelled = false;
    let unlistenEv = () => {};
    let unlistenConn = () => {};
    desktopApi.onCoreEvent((ev) => {
      const type = String(ev.type ?? "");
      const payload = ev.payload as Record<string, unknown> | undefined;
      if (type === "job.completed" && payload?.kind === "preview" && payload?.report) {
        setPreviewPlan(payload.report as ApplyPlan);
      }
      if (type === "job.completed" && payload?.kind === "health" && payload?.source === "desktop" && payload?.report) {
        setHealthReport(payload.report as HealthReport);
      }
      if (type === "job.completed" && payload?.kind === "resolvers" && Array.isArray(payload?.report)) {
        setResolvers(payload.report as ResolverNodeResult[]);
      }
      if (type === "job.failed" && payload) {
        const errObj = payload.error as { message?: string } | undefined;
        const msg = errObj?.message || String(payload.message ?? "Job failed");
        notify(msg, true);
      }
      if (type === "log.entry" && payload) {
        setLogs((prev) => [...prev.slice(-400), payload as unknown as LogEntry]);
        return;
      }
      // Patch activeJob progress inline without hammering snapshot HTTP endpoints.
      if (type === "job.progress" && payload) {
        setSnapshot((prev) => (prev ? { ...prev, activeJob: payload as unknown as JobSnapshot } : prev));
        return;
      }
      scheduleRefresh();
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlistenEv = fn;
      }
    });
    desktopApi.onCoreConnection((c) => {
      setConnected(c);
      if (c) {
        refreshAll();
      }
    }).then((fn) => {
      if (cancelled) {
        fn();
      } else {
        unlistenConn = fn;
      }
    });
    return () => {
      cancelled = true;
      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      unlistenEv();
      unlistenConn();
    };
  }, [notify, refreshAll, scheduleRefresh]);

  const handleLocaleSwitch = async (nextLocale: Locale) => {
    setPreference(nextLocale);
    try {
      await desktopApi.setUiLocale(nextLocale);
    } catch {}
    if (snapshot) {
      try {
        await desktopApi.patchConfig({ expectedVersion: snapshot.configVersion, language: nextLocale });
      } catch {}
    }
    if (nav === "doctor") {
      try {
        setDoctor(await desktopApi.doctor());
      } catch {}
    }
    const meta = SUPPORTED_LOCALES.find((l) => l.code === nextLocale);
    notify(t("toast.langUpdated", { name: meta?.nativeName ?? nextLocale }));
  };

  const activeJob = snapshot?.activeJob;
  const effectiveMode = snapshot?.modes?.effectiveMode;
  const modeLabelKey = (
    effectiveMode === "hosts_optimize" ||
    effectiveMode === "sni_guard" ||
    effectiveMode === "combined" ||
    effectiveMode === "disabled"
      ? `modes.label.${effectiveMode}`
      : null
  ) as MessageKey | null;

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
              {connected && snapshot ? `Core v${snapshot.info.version}` : t("chrome.disconnected")}
            </div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 overflow-y-auto">
          {NAV_ITEMS.map(({ key, labelKey, icon: Icon }) => (
            <button
              key={key}
              aria-current={nav === key ? "page" : undefined}
              onClick={async () => {
                setNav(key);
                if (key === "doctor") {
                  try { setDoctor(await desktopApi.doctor()); } catch {}
                }
                if (key === "logs") {
                  try {
                    const [ls, au] = await Promise.all([desktopApi.logs(), desktopApi.auditLogs()]);
                    setLogs(ls);
                    setAuditLogs(au);
                  } catch {}
                }
              }}
              className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-xs font-medium transition ${
                nav === key
                  ? "bg-emerald-500/20 text-emerald-300 font-semibold"
                  : "text-emerald-100/75 hover:bg-white/5 hover:text-white"
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span>{t(labelKey)}</span>
            </button>
          ))}
        </nav>

        <div className="mt-4 space-y-2 border-t border-[#1a3832] pt-3">
          <div className="rounded-full bg-white/5 px-2.5 py-1 text-center text-[11px] text-emerald-200/80">
            {serviceStatus?.serviceModeActive
              ? t("chrome.serviceModeActive")
              : serviceStatus?.sidecarRunning
              ? t("chrome.sidecarModeActive")
              : connected
              ? t("chrome.externalCore")
              : t("chrome.disconnected")}
          </div>
          <div className="flex gap-1.5">
            <div className="relative flex flex-1 items-center rounded-lg border border-white/15 bg-white/5 px-1.5">
              <Languages className="h-3.5 w-3.5 shrink-0 text-emerald-200/80" />
              <select
                aria-label="Language"
                value={locale}
                onChange={(e) => handleLocaleSwitch(e.target.value as Locale)}
                className="w-full bg-transparent py-1.5 pl-1 text-[11px] text-emerald-50 focus:outline-none cursor-pointer"
              >
                {SUPPORTED_LOCALES.map((opt) => (
                  <option key={opt.code} value={opt.code} className="bg-[#0e1f1c] text-emerald-50">
                    {opt.nativeName}
                  </option>
                ))}
              </select>
            </div>
            <button
              onClick={() => setTheme((th) => (th === "dark" ? "light" : "dark"))}
              className="flex items-center justify-center rounded-lg border border-white/15 px-2.5 py-1.5 text-[11px] hover:bg-white/10"
              aria-label="Toggle theme"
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
              {t("chrome.modePrefix")}: {modeLabelKey ? t(modeLabelKey) : "--"}
            </span>
            <span className={`rounded-full border px-3 py-1 font-semibold ${snapshot?.hosts.writable ? "border-emerald-500/40 text-emerald-400" : "border-amber-500/40 text-amber-300"}`}>
              {t("chrome.hostsPrefix")}: {snapshot ? `${snapshot.hosts.entryCount} (${snapshot.hosts.writable ? t("chrome.writable") : t("chrome.readonly")})` : "--"}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => desktopApi.startHealth().then(() => notify(t("toast.healthStarted"))).catch((e) => notify(String(e), true))}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold hover:opacity-90"
            >
              {t("chrome.healthCheck")}
            </button>
            <button
              onClick={() => desktopApi.startProbe(false, false).then(() => notify(t("toast.probeStarted"))).catch((e) => notify(String(e), true))}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold hover:opacity-90"
            >
              {t("chrome.probeOnly")}
            </button>
            <button
              onClick={() => desktopApi.startPreview(false, false).then(() => notify(t("toast.previewStarted"))).catch((e) => notify(String(e), true))}
              className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              {t("chrome.previewApply")}
            </button>
            <button
              onClick={() => {
                if (!window.confirm(t("chrome.confirmRestore"))) return;
                desktopApi.restoreHosts(false).then(() => { refreshAll(); notify(t("toast.hostsRestored")); }).catch((e) => notify(String(e), true));
              }}
              className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300 hover:bg-red-500/25"
            >
              {t("chrome.restoreHosts")}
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
              {t("chrome.cancel")}
            </button>
          </div>
        )}

        <main className="flex-1 overflow-y-auto p-6">
          {nav === "service" ? (
            <ServicePage serviceStatus={serviceStatus} endpoint={endpoint} onRefresh={refreshAll} onNotify={notify} />
          ) : !snapshot ? (
            <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-8 text-center space-y-3">
              <h2 className="text-base font-semibold">{t("chrome.notConnectedTitle")}</h2>
              <p className="text-xs text-[var(--muted)]">{t("chrome.notConnectedDesc")}</p>
              <button onClick={() => setNav("service")} className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white">
                {t("chrome.openServiceMgr")}
              </button>
            </div>
          ) : nav === "overview" ? (
            <OverviewPage snapshot={snapshot} backups={backups} onRefresh={refreshAll} onNotify={notify} />
          ) : nav === "rules" ? (
            <RulesPage rules={snapshot.rules ?? []} groups={snapshot.groups ?? []} onRefresh={refreshAll} onNotify={notify} />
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
            <DoctorPage
              report={doctor}
              onRun={async () => {
                try {
                  setDoctor(await desktopApi.doctor());
                } catch (e) {
                  notify(String(e), true);
                }
              }}
              onNotify={notify}
            />
          ) : nav === "logs" ? (
            <LogsPage logs={logs} auditLogs={auditLogs} />
          ) : (
            <SettingsPage snapshot={snapshot} onRefresh={refreshAll} onNotify={notify} />
          )}
        </main>
      </div>

      {/* Preview-then-Commit Diff Modal */}
      {previewPlan && (
        <div role="dialog" aria-modal="true" aria-labelledby="preview-modal-title" className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-6">
          <div className="flex max-h-[82vh] w-full max-w-3xl flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
              <h3 id="preview-modal-title" className="text-sm font-semibold">{t("preview.title", { id: previewPlan.planId })}</h3>
              <button onClick={() => setPreviewPlan(null)} aria-label={t("common.close")} className="text-lg text-[var(--muted)] hover:text-white">&times;</button>
            </div>
            <div className="overflow-y-auto p-5 text-xs space-y-3">
              <div className="text-[var(--muted)]">
                {t("preview.summary", {
                  added: previewPlan.summary?.added ?? 0,
                  replaced: previewPlan.summary?.replaced ?? 0,
                  removed: previewPlan.summary?.removed ?? 0,
                  unchanged: previewPlan.summary?.unchanged ?? 0,
                })}
              </div>
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                    <th className="py-1.5">{t("common.action")}</th>
                    <th className="py-1.5">{t("common.domain")}</th>
                    <th className="py-1.5">{t("common.currentIp")}</th>
                    <th className="py-1.5">{t("common.plannedIp")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(previewPlan.changes ?? []).map((c, idx) => (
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
              <button onClick={() => setPreviewPlan(null)} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-1.5 text-xs font-semibold">
                {t("common.cancel")}
              </button>
              <button
                onClick={async () => {
                  try {
                    await desktopApi.commitPreview(previewPlan.planId);
                    setPreviewPlan(null);
                    await refreshAll();
                    notify(t("toast.hostsCommitted"));
                  } catch (e) {
                    notify(String(e), true);
                  }
                }}
                className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500"
              >
                {t("preview.commitBtn")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Health Check Report Modal */}
      {healthReport && (
        <div role="dialog" aria-modal="true" aria-labelledby="health-modal-title" className="fixed inset-0 z-50 grid place-items-center bg-black/70 p-6">
          <div className="flex max-h-[82vh] w-full max-w-3xl flex-col rounded-xl border border-[var(--border)] bg-[var(--surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border)] px-5 py-3.5">
              <h3 id="health-modal-title" className="text-sm font-semibold">
                {t("health.modalTitle")} ({healthReport.healthy}/{healthReport.total})
              </h3>
              <button onClick={() => setHealthReport(null)} aria-label={t("common.close")} className="text-lg text-[var(--muted)] hover:text-white">&times;</button>
            </div>
            <div className="overflow-y-auto p-5 text-xs">
              <table className="w-full text-left">
                <thead>
                  <tr className="border-b border-[var(--border)] text-[var(--muted)]">
                    <th className="py-1.5">{t("common.domain")}</th>
                    <th className="py-1.5">{t("common.ipAddress")}</th>
                    <th className="py-1.5">{t("common.status")}</th>
                    <th className="py-1.5">{t("common.latency")}</th>
                    <th className="py-1.5">{t("common.diagnostics")}</th>
                  </tr>
                </thead>
                <tbody>
                  {(healthReport.items ?? []).map((it, idx) => (
                    <tr key={idx} className="border-b border-[var(--border)]/50">
                      <td className="py-1.5 font-medium">{it.domain}</td>
                      <td className="py-1.5 font-mono">{it.ip}:{it.port}</td>
                      <td className="py-1.5 font-semibold">
                        <span className={it.healthy ? "text-emerald-400" : "text-red-400"}>
                          {it.healthy ? "OK" : "UNHEALTHY"}
                        </span>
                      </td>
                      <td className="py-1.5">{it.latencyMs != null ? `${it.latencyMs.toFixed(1)} ms` : "-"}</td>
                      <td className="py-1.5 text-[var(--muted)]">{it.error || (it.loopbackOnly ? "loopback" : "TLS OK")}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="flex justify-end border-t border-[var(--border)] px-5 py-3">
              <button onClick={() => setHealthReport(null)} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-1.5 text-xs font-semibold">
                {t("common.close")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Toast notifications */}
      <div role="status" aria-live="polite" className="fixed bottom-4 right-4 z-50 space-y-2">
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
