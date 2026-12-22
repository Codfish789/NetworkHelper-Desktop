import { useState, type ClipboardEvent } from "react";
import {
  Activity,
  CheckCircle2,
  Eraser,
  Eye,
  Globe,
  HeartPulse,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  Stethoscope,
  Trash2,
  Wrench,
  XCircle,
} from "lucide-react";
import type {
  CoreSnapshot,
  DNSResolveResponse,
  DoctorReport,
  DomainDiagnoseReport,
  HealthReport,
  HostsBackupInfo,
  ProxySNICacheEntry,
  ResolverNodeResult,
} from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, Card, ConfirmDialog, EmptyState, Switch } from "../../components/ui";
import {
  extractHostname,
  formatShortTime,
  formatThroughput,
  isValidExactRuleDomain,
} from "../../utils/validation";
import { useBusySet } from "../../state/useBusySet";

export type DoctorRemediationAction =
  | "ca_install"
  | "proxy_start"
  | "redirect_install"
  | "disable_http_80";

interface DiagnosticsTabProps {
  snapshot: CoreSnapshot;
  backups?: HostsBackupInfo[];
  doctor: DoctorReport | null;
  health: HealthReport | null;
  resolvers: ResolverNodeResult[];
  jobRunning: boolean;
  onRunProbe: (fresh: boolean, withSpeed: boolean, force?: boolean) => Promise<void>;
  onRunHealth: () => Promise<void>;
  onRunCheckup: () => Promise<void>;
  onTestDns: (domain?: string) => Promise<void>;
  onDiagnoseDomain?: (domain: string, fresh: boolean) => Promise<DomainDiagnoseReport | undefined>;
  onRemediateDiagnose?: (action: string, report: DomainDiagnoseReport) => Promise<void>;
  onDoctorRemediate?: (action: DoctorRemediationAction) => Promise<void>;
  onResolveDns?: (domain: string, fresh: boolean) => Promise<DNSResolveResponse | undefined>;
  onClearDnsCache?: () => Promise<void>;
  onFetchProxyDiagnostics?: () => Promise<
    { upstreams: Record<string, string[]>; sniCache: ProxySNICacheEntry[] } | undefined
  >;
  onFlushHosts?: () => Promise<void>;
  onPreviewBackup?: (backupId: string) => Promise<void>;
  onRestoreInitialHosts?: () => Promise<void>;
  onResetState?: () => Promise<void>;
}

export function DiagnosticsTab({
  snapshot,
  backups = [],
  doctor,
  health,
  resolvers,
  jobRunning,
  onRunProbe,
  onRunHealth,
  onRunCheckup,
  onTestDns,
  onDiagnoseDomain,
  onRemediateDiagnose,
  onDoctorRemediate,
  onResolveDns,
  onClearDnsCache,
  onFetchProxyDiagnostics,
  onFlushHosts,
  onPreviewBackup,
  onRestoreInitialHosts,
  onResetState,
}: DiagnosticsTabProps) {
  const { t, locale } = useI18n();
  const { isBusy, runBusy: run } = useBusySet();

  const [freshProbe, setFreshProbe] = useState(false);
  const [speedTest, setSpeedTest] = useState(false);
  const [diagnoseInput, setDiagnoseInput] = useState("");
  const [diagnoseFresh, setDiagnoseFresh] = useState(false);
  const [diagnoseError, setDiagnoseError] = useState("");
  const [diagnoseReport, setDiagnoseReport] = useState<DomainDiagnoseReport | null>(null);
  const [dnsDomain, setDnsDomain] = useState("");
  const [resolveDomain, setResolveDomain] = useState("");
  const [resolveFresh, setResolveFresh] = useState(true);
  const [resolveResult, setResolveResult] = useState<DNSResolveResponse | null>(null);
  const [proxyDiag, setProxyDiag] = useState<{
    upstreams: Record<string, string[]>;
    sniCache: ProxySNICacheEntry[];
  } | null>(null);
  const [confirmRestoreInitial, setConfirmRestoreInitial] = useState(false);
  const [confirmResetState, setConfirmResetState] = useState(false);

  const formatStatus = (status: string): string => {
    switch (status.toLowerCase()) {
      case "ok":
        return t("activity.statusOk");
      case "warn":
      case "warning":
        return t("activity.statusWarn");
      case "fail":
      case "failed":
      case "error":
        return t("activity.statusFail");
      case "skip":
      case "skipped":
        return t("activity.statusSkip");
      case "no_candidate":
        return t("activity.statusNoCandidate");
      case "sni_blocked":
        return t("activity.statusSniBlocked");
      case "reused":
        return t("activity.statusReused");
      default:
        return status;
    }
  };

  const statusTone = (status: string, sniRescued?: boolean) => {
    const s = status.toLowerCase();
    if (s === "ok" || s === "reused") return "success";
    if (sniRescued) return "primary";
    if (s === "failed" || s === "fail" || s === "error") return "danger";
    return "warn";
  };

  const verdictBadge = (verdict: string): { tone: "success" | "warn" | "danger" | "neutral"; label: string } => {
    switch (verdict.toLowerCase()) {
      case "healthy":
        return { tone: "success", label: t("activity.diagnoseVerdictHealthy") };
      case "sni_blocked":
        return { tone: "warn", label: t("activity.diagnoseVerdictSniBlocked") };
      case "dns_failed":
        return { tone: "danger", label: t("activity.diagnoseVerdictDnsFailed") };
      case "tcp_unreachable":
        return { tone: "danger", label: t("activity.diagnoseVerdictTcpUnreachable") };
      case "http_error":
        return { tone: "warn", label: t("activity.diagnoseVerdictHttpError") };
      case "no_candidate":
        return { tone: "warn", label: t("activity.diagnoseVerdictNoCandidate") };
      default:
        return { tone: "neutral", label: verdict };
    }
  };

  const formatStrategyLabel = (strategy: string): string => {
    switch (strategy.toLowerCase()) {
      case "real":
        return t("proxy.strategyReal");
      case "random":
        return t("proxy.strategyRandom");
      case "empty":
        return t("proxy.strategyEmpty");
      case "fragment":
        return t("proxy.strategyFragment");
      case "passthrough":
        return t("proxy.strategyPassthrough");
      default:
        return strategy;
    }
  };

  const remediationLabel = (action?: string): string | null => {
    switch (action) {
      case "enable_sni_guard":
        return t("activity.remediateEnableSniGuard");
      case "use_passthrough":
        return t("activity.remediateUsePassthrough");
      case "use_fragment":
        return t("activity.remediateUseFragment");
      case "refresh_cdn_pool":
        return t("activity.remediateRefreshCdn");
      default:
        return null;
    }
  };

  const getDoctorFix = (
    item: DoctorReport["items"][number],
  ): { action: DoctorRemediationAction; label: string } | null => {
    if (item.status !== "warn" && item.status !== "fail") return null;
    if (item.id === "ca-trust") {
      return { action: "ca_install", label: t("activity.doctorFixCaTrust") };
    }
    if (item.id === "proxy-state" && !snapshot.proxy.running) {
      return { action: "proxy_start", label: t("activity.doctorFixStartProxy") };
    }
    if (item.id === "redirect") {
      return { action: "redirect_install", label: t("activity.doctorFixInstallRedirect") };
    }
    if (item.id === "proxy-http-port" || item.id === "http-port") {
      return { action: "disable_http_80", label: t("activity.doctorFixDisableHttp80") };
    }
    return null;
  };

  const handleDiagnosePaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData?.getData("text") ?? "";
    if (!pasted || (!pasted.includes("://") && !pasted.includes("/"))) return;
    const host = extractHostname(pasted);
    if (!host || host === pasted.trim()) return;
    e.preventDefault();
    setDiagnoseInput(host);
    if (diagnoseError) setDiagnoseError("");
  };

  const handleRunDiagnose = async () => {
    if (!onDiagnoseDomain) return;
    const host = extractHostname(diagnoseInput);
    if (!host || !isValidExactRuleDomain(host)) {
      setDiagnoseError(t("activity.diagnoseInvalidDomain"));
      return;
    }
    setDiagnoseInput(host);
    setDiagnoseError("");
    await run("diagnose", async () => {
      const report = await onDiagnoseDomain(host, diagnoseFresh);
      if (report) setDiagnoseReport(report);
    });
  };

  const results = snapshot.lastResults ?? [];
  const healthItems = health?.items ?? [];
  const upstreamEntries = proxyDiag ? Object.entries(proxyDiag.upstreams) : [];
  const sniEntries = proxyDiag?.sniCache ?? [];

  return (
    <div className="space-y-4">
      {/* Action Bar */}
      <Card className="p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            icon={<Play className="w-3.5 h-3.5" />}
            disabled={jobRunning}
            loading={isBusy("probe")}
            onClick={() => void run("probe", () => onRunProbe(freshProbe, speedTest))}
          >
            {t("common.probe")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<HeartPulse className="w-3.5 h-3.5" />}
            disabled={jobRunning}
            loading={isBusy("health")}
            onClick={() => void run("health", onRunHealth)}
          >
            {t("activity.healthCheck")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<Stethoscope className="w-3.5 h-3.5" />}
            loading={isBusy("doctor")}
            onClick={() => void run("doctor", onRunCheckup)}
          >
            {t("activity.runCheckup")}
          </Button>
          {onFlushHosts && (
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              loading={isBusy("flush")}
              onClick={() => void run("flush", onFlushHosts)}
            >
              {t("activity.flushDns")}
            </Button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-4 text-[12px] text-[var(--text-secondary)]">
          <div className="flex items-center gap-2">
            <span>{t("activity.freshProbe")}</span>
            <Switch
              checked={freshProbe}
              onChange={setFreshProbe}
              label={t("activity.freshProbe")}
            />
          </div>
          <div className="flex items-center gap-2">
            <span>{t("activity.speedTest")}</span>
            <Switch
              checked={speedTest}
              onChange={setSpeedTest}
              label={t("activity.speedTest")}
            />
          </div>
        </div>
      </Card>

      {/* Interactive Test a Domain Card */}
      {onDiagnoseDomain && (
        <Card className="p-4 space-y-3">
          <div>
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              {t("activity.diagnoseTitle")}
            </h2>
            <p className="text-[12px] text-[var(--text-secondary)] mt-0.5">
              {t("activity.diagnoseDesc")}
            </p>
          </div>

          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label={t("activity.diagnoseTitle")}
                aria-invalid={Boolean(diagnoseError)}
                value={diagnoseInput}
                onChange={(e) => {
                  setDiagnoseInput(e.target.value);
                  if (diagnoseError) setDiagnoseError("");
                }}
                onPaste={handleDiagnosePaste}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && diagnoseInput.trim()) {
                    void handleRunDiagnose();
                  }
                }}
                placeholder={t("activity.diagnosePlaceholder")}
                className="flex-1 min-w-[220px] px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
              />
              <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                <span>{t("activity.diagnoseFresh")}</span>
                <Switch
                  checked={diagnoseFresh}
                  onChange={setDiagnoseFresh}
                  label={t("activity.diagnoseFresh")}
                />
              </div>
              <Button
                variant="primary"
                size="sm"
                icon={<Search className="w-3.5 h-3.5" />}
                disabled={!diagnoseInput.trim()}
                loading={isBusy("diagnose")}
                onClick={() => void handleRunDiagnose()}
              >
                {t("activity.diagnoseBtn")}
              </Button>
            </div>
            {diagnoseError && (
              <p role="alert" className="text-[12px] text-[var(--danger)]">
                {diagnoseError}
              </p>
            )}
          </div>

          {diagnoseReport && (() => {
            const vb = verdictBadge(diagnoseReport.verdict);
            const fixLabel = remediationLabel(diagnoseReport.recommendedAction);
            return (
              <div className="p-3.5 rounded-xl bg-[var(--surface-subtle)] border border-[var(--divider)] space-y-3 text-[12px] select-text">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span className="font-mono text-[13px] font-semibold text-[var(--text)]">
                      {diagnoseReport.domain}
                    </span>
                    <Badge tone={vb.tone} dot>
                      {vb.label}
                    </Badge>
                    <Badge tone="neutral" className="tabular-nums">
                      {diagnoseReport.durationMs} ms
                    </Badge>
                  </div>
                  {fixLabel && diagnoseReport.recommendedAction && onRemediateDiagnose && (
                    <Button
                      variant="primary"
                      size="sm"
                      icon={<Wrench className="w-3.5 h-3.5" />}
                      loading={isBusy("diagnose-fix")}
                      onClick={() =>
                        void run("diagnose-fix", () =>
                          onRemediateDiagnose(
                            diagnoseReport.recommendedAction!,
                            diagnoseReport,
                          ),
                        )
                      }
                    >
                      {fixLabel}
                    </Button>
                  )}
                </div>

                {diagnoseReport.summary && (
                  <p className="text-[12px] text-[var(--text-secondary)] leading-snug break-words">
                    {diagnoseReport.summary}
                  </p>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-[11.5px]">
                  <div className="px-2.5 py-2 rounded-lg bg-[var(--bg)] border border-[var(--divider)]">
                    <div className="text-[10.5px] text-[var(--muted)]">
                      {t("activity.diagnoseMatchedRule")}
                    </div>
                    <div className="font-medium text-[var(--text)] truncate mt-0.5">
                      {diagnoseReport.matchedRuleName ||
                        diagnoseReport.matchedRuleId ||
                        t("activity.diagnoseNoRule")}
                    </div>
                  </div>
                  <div className="px-2.5 py-2 rounded-lg bg-[var(--bg)] border border-[var(--divider)]">
                    <div className="text-[10.5px] text-[var(--muted)]">
                      {t("activity.diagnoseMode")}
                    </div>
                    <div className="font-mono text-[var(--text)] truncate mt-0.5">
                      {diagnoseReport.effectiveMode || "—"} ·{" "}
                      {diagnoseReport.effectiveSniMode || "—"}
                    </div>
                  </div>
                  <div className="px-2.5 py-2 rounded-lg bg-[var(--bg)] border border-[var(--divider)]">
                    <div className="text-[10.5px] text-[var(--muted)]">
                      {t("activity.diagnoseHostsIp")}
                    </div>
                    <div className="font-mono text-[var(--text)] truncate mt-0.5 tabular-nums">
                      {diagnoseReport.hostsMappedIp || "—"}
                    </div>
                  </div>
                  <div className="px-2.5 py-2 rounded-lg bg-[var(--bg)] border border-[var(--divider)]">
                    <div className="text-[10.5px] text-[var(--muted)]">
                      {t("activity.diagnoseSelectedIp")}
                    </div>
                    <div className="font-mono text-[var(--text)] truncate mt-0.5 tabular-nums">
                      {diagnoseReport.selectedIp || "—"}
                      {typeof diagnoseReport.tcpLatencyMs === "number" && (
                        <span className="text-[var(--muted)]">
                          {" "}
                          · {diagnoseReport.tcpLatencyMs.toFixed(1)} ms
                        </span>
                      )}
                      {typeof diagnoseReport.httpStatus === "number" &&
                        diagnoseReport.httpStatus > 0 && (
                          <span className="text-[var(--muted)]">
                            {" "}
                            · HTTP {diagnoseReport.httpStatus}
                          </span>
                        )}
                    </div>
                  </div>
                </div>

                {diagnoseReport.resolvedIps.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] text-[var(--muted)] mr-1">
                      {t("activity.diagnoseResolvedIps")}:
                    </span>
                    {diagnoseReport.resolvedIps.map((ip) => (
                      <span
                        key={ip}
                        className="font-mono text-[11px] px-2 py-0.5 rounded bg-[var(--bg)] border border-[var(--divider)] text-[var(--text)] tabular-nums"
                      >
                        {ip}
                      </span>
                    ))}
                  </div>
                )}

                {diagnoseReport.strategies.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-[var(--muted)]">
                      {t("activity.diagnoseStrategies")}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {diagnoseReport.strategies.map((st) => (
                        <span
                          key={st.strategy}
                          title={st.error || st.errorKind || undefined}
                          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11.5px] font-medium tabular-nums ${
                            st.ok
                              ? "bg-[var(--success-soft)] text-[var(--success)] border-transparent"
                              : "bg-[var(--danger-soft)] text-[var(--danger)] border-transparent"
                          }`}
                        >
                          {st.ok ? (
                            <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                          ) : (
                            <XCircle className="w-3.5 h-3.5 shrink-0" />
                          )}
                          <span>{formatStrategyLabel(st.strategy)}</span>
                          {st.ok && typeof st.latencyMs === "number" ? (
                            <span className="font-mono text-[11px] opacity-85">
                              {st.latencyMs.toFixed(0)} ms
                            </span>
                          ) : !st.ok && st.errorKind ? (
                            <span className="font-mono text-[10.5px] opacity-85">
                              {st.errorKind}
                            </span>
                          ) : null}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
        </Card>
      )}

      {/* Latest Probe Results */}
      <Card className="overflow-hidden">
        <div className="px-5 py-3 border-b border-[var(--divider)] flex items-center justify-between gap-2">
          <h2 className="text-[13px] font-semibold text-[var(--text)]">
            {t("activity.probeResults")}
          </h2>
          {health && (
            <Badge tone={health.unhealthy === 0 ? "success" : "warn"} dot>
              {t("activity.healthOkCount", {
                healthy: health.healthy,
                total: health.total,
              })}
            </Badge>
          )}
        </div>

        {results.length === 0 ? (
          <EmptyState
            icon={<Activity className="w-5 h-5" />}
            message={t("activity.noProbeResults")}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse select-text">
              <thead>
                <tr className="border-b border-[var(--divider)] text-[11px] font-medium uppercase tracking-wider text-[var(--muted)]">
                  <th className="px-5 py-2.5">{t("activity.colRule")}</th>
                  <th className="px-4 py-2.5">{t("activity.colIp")}</th>
                  <th className="px-4 py-2.5 text-right">{t("activity.colLatency")}</th>
                  <th className="px-4 py-2.5 text-right">{t("activity.colJitter")}</th>
                  <th className="px-4 py-2.5 text-right">{t("activity.colSpeed")}</th>
                  <th className="px-5 py-2.5 text-right">{t("activity.colStatus")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--divider)] text-[12.5px]">
                {results.map((r) => (
                  <tr key={r.ruleId} className="hover:bg-[var(--surface-hover)] align-top">
                    <td className="px-5 py-2.5">
                      <div className="font-medium text-[var(--text)]">{r.ruleName}</div>
                      {r.reason && (
                        <div className="text-[11px] text-[var(--text-secondary)] mt-0.5 break-words">
                          {r.reason}
                        </div>
                      )}
                      {(r.sniBlocked ||
                        r.cloudflareActive ||
                        r.reused ||
                        r.selectedIpv6 ||
                        (r.cdnProviders && r.cdnProviders.length > 0)) && (
                        <div className="flex flex-wrap gap-1 mt-1">
                          {r.sniBlocked && (
                            <Badge tone="warn">{t("activity.badgeSniBlocked")}</Badge>
                          )}
                          {r.cloudflareActive && (
                            <Badge tone="primary">{t("activity.badgeCloudflare")}</Badge>
                          )}
                          {r.reused && <Badge tone="neutral">{t("activity.statusReused")}</Badge>}
                          {r.selectedIpv6 && <Badge tone="neutral">IPv6</Badge>}
                          {r.cdnProviders?.map((prov) => (
                            <Badge key={prov} tone="neutral">
                              {prov}
                            </Badge>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[12px] text-[var(--text-secondary)]">
                      <div>{r.selectedIp || "—"}</div>
                      {r.selectedIpv6 && (
                        <div className="text-[11px] text-[var(--muted)]">{r.selectedIpv6}</div>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap text-[var(--text)]">
                      {typeof r.bestLatencyMs === "number"
                        ? `${r.bestLatencyMs.toFixed(1)} ms`
                        : "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap text-[var(--text-secondary)]">
                      {typeof r.jitterMs === "number" ? `${r.jitterMs.toFixed(1)} ms` : "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap text-[var(--text-secondary)]">
                      {formatThroughput(r.speedKBps)}
                    </td>
                    <td className="px-5 py-2.5 text-right">
                      <Badge tone={statusTone(r.status, r.sniRescued)}>
                        {r.sniRescued ? t("home.modeSni") : formatStatus(r.status)}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Health Check Items */}
      {health && healthItems.length > 0 && (
        <Card className="overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--divider)] flex items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              {t("activity.healthItemsTitle")}
            </h2>
            <span className="text-[11.5px] text-[var(--muted)] tabular-nums">
              {formatShortTime(health.checkedAt, locale)}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse select-text text-[12px]">
              <thead>
                <tr className="border-b border-[var(--divider)] text-[11px] font-medium uppercase tracking-wider text-[var(--muted)]">
                  <th className="px-5 py-2">{t("activity.colDomain")}</th>
                  <th className="px-4 py-2">{t("activity.colIp")}</th>
                  <th className="px-4 py-2">TCP / TLS</th>
                  <th className="px-4 py-2 text-right">{t("activity.colLatency")}</th>
                  <th className="px-5 py-2 text-right">{t("activity.colStatus")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--divider)]">
                {healthItems.map((item) => (
                  <tr
                    key={`${item.domain}-${item.ip}-${item.port}`}
                    className="hover:bg-[var(--surface-hover)]"
                  >
                    <td className="px-5 py-2 font-mono text-[var(--text)]">
                      <div>{item.domain}</div>
                      {item.error && (
                        <div className="text-[11px] text-[var(--danger)] break-words">
                          {item.error}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-2 font-mono text-[var(--text-secondary)]">
                      {item.ip}:{item.port}
                    </td>
                    <td className="px-4 py-2 text-[11px]">
                      <div className="flex flex-wrap gap-1">
                        <Badge tone={item.tcpReachable ? "success" : "danger"}>TCP</Badge>
                        {typeof item.tlsValid === "boolean" && (
                          <Badge tone={item.tlsValid ? "success" : "warn"}>TLS</Badge>
                        )}
                        {item.loopbackOnly && <Badge tone="neutral">Loopback</Badge>}
                      </div>
                    </td>
                    <td className="px-4 py-2 text-right font-mono tabular-nums text-[var(--text-secondary)]">
                      {typeof item.latencyMs === "number" ? `${item.latencyMs.toFixed(1)} ms` : "—"}
                    </td>
                    <td className="px-5 py-2 text-right">
                      <Badge tone={item.healthy ? "success" : "danger"}>
                        {item.healthy ? t("activity.statusOk") : t("activity.statusFail")}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* Checkup + DNS Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card className="overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--divider)] flex items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              {t("activity.checkupTitle")}
            </h2>
            {doctor && (
              <div className="flex items-center gap-1.5">
                {doctor.problems > 0 && (
                  <Badge tone="danger">
                    {t("activity.checkupProblems", { count: doctor.problems })}
                  </Badge>
                )}
                {doctor.warnings > 0 && (
                  <Badge tone="warn">
                    {t("activity.checkupWarnings", { count: doctor.warnings })}
                  </Badge>
                )}
                {doctor.problems === 0 && doctor.warnings === 0 && (
                  <Badge tone="success">{t("activity.statusOk")}</Badge>
                )}
              </div>
            )}
          </div>
          {!doctor || (doctor.items ?? []).length === 0 ? (
            <EmptyState message={t("activity.noCheckup")} />
          ) : (
            <div className="divide-y divide-[var(--divider)] select-text">
              {(doctor.items ?? []).map((item) => {
                const fix = getDoctorFix(item);
                return (
                  <div key={item.id} className="px-5 py-3 flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[12.5px] font-medium text-[var(--text)]">{item.name}</div>
                      <div className="text-[11.5px] text-[var(--text-secondary)] mt-0.5 break-words">
                        {item.detail}
                      </div>
                      {item.hint && (
                        <div className="text-[11px] text-[var(--primary-text)] mt-1 break-words">
                          {t("activity.hintPrefix")}: {item.hint}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      {fix && onDoctorRemediate && (
                        <Button
                          variant="secondary"
                          size="sm"
                          icon={<Wrench className="w-3 h-3" />}
                          loading={isBusy(`doctor-fix:${fix.action}`)}
                          onClick={() =>
                            void run(`doctor-fix:${fix.action}`, () =>
                              onDoctorRemediate(fix.action),
                            )
                          }
                        >
                          {fix.label}
                        </Button>
                      )}
                      <Badge
                        tone={
                          item.status === "ok"
                            ? "success"
                            : item.status === "warn"
                              ? "warn"
                              : item.status === "fail"
                                ? "danger"
                                : "neutral"
                        }
                      >
                        {formatStatus(item.status)}
                      </Badge>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card className="overflow-hidden flex flex-col">
          <div className="px-5 py-3 border-b border-[var(--divider)] space-y-2.5">
            <h2 className="text-[13px] font-semibold text-[var(--text)] whitespace-nowrap">
              {t("activity.dnsTitle")}
            </h2>
            <div className="flex items-center gap-2">
              <input
                aria-label={t("activity.dnsDomainPlaceholder")}
                value={dnsDomain}
                onChange={(e) => setDnsDomain(e.target.value)}
                placeholder={t("activity.dnsDomainPlaceholder")}
                className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
              />
              <Button
                variant="secondary"
                size="sm"
                icon={<Globe className="w-3.5 h-3.5" />}
                disabled={jobRunning}
                loading={isBusy("dns")}
                onClick={() => void run("dns", () => onTestDns(dnsDomain.trim() || undefined))}
              >
                {t("activity.testDns")}
              </Button>
            </div>
          </div>

          {resolvers.length === 0 ? (
            <EmptyState message={t("activity.noDns")} />
          ) : (
            <div className="divide-y divide-[var(--divider)] select-text">
              {resolvers.map((node) => (
                <div
                  key={`${node.name}-${node.address}`}
                  className="px-5 py-2.5 flex items-start justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[12.5px] font-medium text-[var(--text)] truncate">
                        {node.name}
                      </span>
                      {node.type && (
                        <Badge tone="neutral" className="uppercase !text-[10px]">
                          {node.type}
                        </Badge>
                      )}
                    </div>
                    <div className="text-[11px] font-mono text-[var(--muted)] truncate">
                      {node.address}
                    </div>
                    {node.ips && node.ips.length > 0 && (
                      <div className="text-[11px] font-mono text-[var(--text-secondary)] mt-0.5 break-all">
                        {node.ips.join(", ")}
                      </div>
                    )}
                    {node.error && (
                      <div className="text-[11px] text-[var(--danger)] mt-0.5 break-words">
                        {node.error}
                      </div>
                    )}
                  </div>
                  <span className="font-mono text-[12px] tabular-nums whitespace-nowrap text-[var(--text-secondary)] shrink-0">
                    {node.success ? `${node.latencyMs.toFixed(1)} ms` : t("activity.statusFail")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* DNS Resolve Tool */}
      {(onResolveDns || onClearDnsCache) && (
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              {t("activity.dnsResolveTitle")}
            </h2>
            {onClearDnsCache && (
              <Button
                variant="ghost"
                size="sm"
                icon={<Eraser className="w-3.5 h-3.5" />}
                loading={isBusy("clearDns")}
                onClick={() => void run("clearDns", onClearDnsCache)}
              >
                {t("activity.clearDnsCache")}
              </Button>
            )}
          </div>
          {onResolveDns && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                aria-label={t("activity.dnsResolvePlaceholder")}
                value={resolveDomain}
                onChange={(e) => setResolveDomain(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && resolveDomain.trim()) {
                    void run("resolveDns", async () => {
                      const res = await onResolveDns(resolveDomain.trim(), resolveFresh);
                      if (res) setResolveResult(res);
                    });
                  }
                }}
                placeholder={t("activity.dnsResolvePlaceholder")}
                className="flex-1 min-w-[200px] px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
              />
              <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                <span>{t("activity.dnsResolveFresh")}</span>
                <Switch
                  checked={resolveFresh}
                  onChange={setResolveFresh}
                  label={t("activity.dnsResolveFresh")}
                />
              </div>
              <Button
                variant="secondary"
                size="sm"
                icon={<Search className="w-3.5 h-3.5" />}
                disabled={!resolveDomain.trim()}
                loading={isBusy("resolveDns")}
                onClick={() =>
                  void run("resolveDns", async () => {
                    const res = await onResolveDns(resolveDomain.trim(), resolveFresh);
                    if (res) setResolveResult(res);
                  })
                }
              >
                {t("activity.dnsResolveBtn")}
              </Button>
            </div>
          )}
          {resolveResult && (
            <div className="p-3 rounded-lg bg-[var(--surface-subtle)] border border-[var(--divider)] space-y-2 text-[12px] select-text">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono font-semibold text-[var(--text)]">
                  {resolveResult.domain}
                </span>
                <Badge tone="neutral" className="tabular-nums">
                  {resolveResult.durationMs} ms
                </Badge>
                {resolveResult.systemFallback && (
                  <Badge tone="warn">{t("activity.dnsSystemFallback")}</Badge>
                )}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {resolveResult.ips.length === 0 ? (
                  <span className="text-[var(--muted)]">{t("activity.dnsNoIps")}</span>
                ) : (
                  resolveResult.ips.map((ip) => (
                    <span
                      key={ip}
                      className="font-mono text-[11.5px] px-2 py-0.5 rounded bg-[var(--bg)] border border-[var(--divider)] text-[var(--text)]"
                    >
                      {ip}
                    </span>
                  ))
                )}
              </div>
            </div>
          )}
        </Card>
      )}

      {/* Proxy Upstreams & SNI Cache */}
      {onFetchProxyDiagnostics && (
        <Card className="overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--divider)] flex items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              {t("activity.proxyDiagTitle")}
            </h2>
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              loading={isBusy("proxyDiag")}
              onClick={() =>
                void run("proxyDiag", async () => {
                  const res = await onFetchProxyDiagnostics();
                  if (res) setProxyDiag(res);
                })
              }
            >
              {t("common.refresh")}
            </Button>
          </div>
          {!proxyDiag ? (
            <EmptyState message={t("activity.proxyDiagEmpty")} />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-[var(--divider)] select-text">
              <div className="p-4 space-y-2">
                <div className="text-[11.5px] font-semibold text-[var(--text-secondary)]">
                  {t("activity.proxyUpstreamsTitle")} ({upstreamEntries.length})
                </div>
                {upstreamEntries.length === 0 ? (
                  <p className="text-[12px] text-[var(--muted)]">{t("activity.noneRecorded")}</p>
                ) : (
                  <div className="max-h-48 overflow-y-auto divide-y divide-[var(--divider)] rounded-lg border border-[var(--divider)] text-[11.5px]">
                    {upstreamEntries.map(([host, ips]) => (
                      <div key={host} className="px-3 py-1.5 flex items-start justify-between gap-2">
                        <span className="font-mono text-[var(--text)] truncate">{host}</span>
                        <span className="font-mono text-[var(--text-secondary)] text-right break-all">
                          {ips.join(", ")}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="p-4 space-y-2">
                <div className="text-[11.5px] font-semibold text-[var(--text-secondary)]">
                  {t("activity.proxySniCacheTitle")} ({sniEntries.length})
                </div>
                {sniEntries.length === 0 ? (
                  <p className="text-[12px] text-[var(--muted)]">{t("activity.noneRecorded")}</p>
                ) : (
                  <div className="max-h-48 overflow-y-auto divide-y divide-[var(--divider)] rounded-lg border border-[var(--divider)] text-[11.5px]">
                    {sniEntries.map((entry) => (
                      <div
                        key={entry.host}
                        className="px-3 py-1.5 flex items-center justify-between gap-2"
                      >
                        <span className="font-mono text-[var(--text)] truncate">{entry.host}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Badge tone="primary">{entry.mode}</Badge>
                          {entry.expiresAt && (
                            <span className="text-[10.5px] text-[var(--muted)] tabular-nums">
                              {formatShortTime(entry.expiresAt, locale)}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </Card>
      )}

      {/* Backups Preview & Maintenance Recovery */}
      {(backups.length > 0 || onRestoreInitialHosts || onResetState) && (
        <Card className="p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              {t("activity.maintenanceTitle")}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {onRestoreInitialHosts && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RotateCcw className="w-3.5 h-3.5" />}
                  loading={isBusy("restoreInitial")}
                  onClick={() => setConfirmRestoreInitial(true)}
                >
                  {t("activity.restoreInitialHosts")}
                </Button>
              )}
              {onResetState && (
                <Button
                  variant="danger"
                  size="sm"
                  icon={<Trash2 className="w-3.5 h-3.5" />}
                  loading={isBusy("resetState")}
                  onClick={() => setConfirmResetState(true)}
                >
                  {t("activity.resetState")}
                </Button>
              )}
            </div>
          </div>
          {backups.length > 0 && onPreviewBackup && (
            <div className="divide-y divide-[var(--divider)] rounded-lg border border-[var(--divider)] select-text">
              {backups.slice(0, 5).map((b) => (
                <div
                  key={b.id}
                  className="px-3.5 py-2 flex items-center justify-between gap-3 text-[12px]"
                >
                  <div className="min-w-0">
                    <span className="font-mono text-[var(--text)] truncate block">{b.id}</span>
                    <span className="text-[11px] text-[var(--muted)] tabular-nums">
                      {formatShortTime(b.createdAt, locale)} · {t("home.entriesCount", { count: b.entryCount })}
                    </span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<Eye className="w-3.5 h-3.5" />}
                    loading={isBusy(`backup:${b.id}`)}
                    onClick={() => void run(`backup:${b.id}`, () => onPreviewBackup(b.id))}
                  >
                    {t("rules.subPreview")}
                  </Button>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <ConfirmDialog
        open={confirmRestoreInitial}
        title={t("activity.restoreInitialTitle")}
        description={t("activity.restoreInitialDesc")}
        confirmLabel={t("home.restoreAction")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={isBusy("restoreInitial")}
        onClose={() => setConfirmRestoreInitial(false)}
        onConfirm={async () => {
          if (!onRestoreInitialHosts) return;
          const ok = await run("restoreInitial", onRestoreInitialHosts);
          if (ok) setConfirmRestoreInitial(false);
        }}
      />

      <ConfirmDialog
        open={confirmResetState}
        title={t("activity.resetStateTitle")}
        description={t("activity.resetStateDesc")}
        confirmLabel={t("activity.resetState")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={isBusy("resetState")}
        onClose={() => setConfirmResetState(false)}
        onConfirm={async () => {
          if (!onResetState) return;
          const ok = await run("resetState", onResetState);
          if (ok) setConfirmResetState(false);
        }}
      />
    </div>
  );
}
