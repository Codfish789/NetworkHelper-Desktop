import { useState } from "react";
import { Activity, Globe, HeartPulse, Play, Stethoscope } from "lucide-react";
import type {
  CoreSnapshot,
  DoctorReport,
  HealthReport,
  ResolverNodeResult,
} from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, Card, EmptyState, Switch } from "../../components/ui";
import { formatThroughput } from "../../utils/validation";

interface DiagnosticsTabProps {
  snapshot: CoreSnapshot;
  doctor: DoctorReport | null;
  health: HealthReport | null;
  resolvers: ResolverNodeResult[];
  jobRunning: boolean;
  onRunProbe: (fresh: boolean, withSpeed: boolean) => Promise<void>;
  onRunHealth: () => Promise<void>;
  onRunCheckup: () => Promise<void>;
  onTestDns: (domain?: string) => Promise<void>;
}

export function DiagnosticsTab({
  snapshot,
  doctor,
  health,
  resolvers,
  jobRunning,
  onRunProbe,
  onRunHealth,
  onRunCheckup,
  onTestDns,
}: DiagnosticsTabProps) {
  const { t } = useI18n();
  const [freshProbe, setFreshProbe] = useState(false);
  const [speedTest, setSpeedTest] = useState(false);
  const [dnsDomain, setDnsDomain] = useState("");
  const [busyKeys, setBusyKeys] = useState<Set<string>>(() => new Set());

  const isBusy = (key: string) => busyKeys.has(key);

  const run = async (key: string, fn: () => Promise<void>) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    try {
      await fn();
    } catch {
      // error toast already surfaced by caller
    } finally {
      setBusyKeys((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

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
      default:
        return status;
    }
  };

  const results = snapshot.lastResults ?? [];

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

      {/* Latest Probe Results */}
      <Card className="overflow-hidden">
        <div className="px-5 py-3 border-b border-[var(--divider)] flex items-center justify-between">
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
            <table className="w-full text-left border-collapse">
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
                  <tr key={r.ruleId} className="hover:bg-[var(--surface-hover)]">
                    <td className="px-5 py-2.5 font-medium text-[var(--text)]">{r.ruleName}</td>
                    <td className="px-4 py-2.5 font-mono text-[12px] text-[var(--text-secondary)]">
                      {r.selectedIp || "—"}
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
                      <Badge
                        tone={
                          r.status === "ok"
                            ? "success"
                            : r.sniRescued
                              ? "primary"
                              : "warn"
                        }
                      >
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

      {/* Checkup + DNS Grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <Card className="overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--divider)]">
            <h2 className="text-[13px] font-semibold text-[var(--text)]">
              {t("activity.checkupTitle")}
            </h2>
          </div>
          {!doctor || (doctor.items ?? []).length === 0 ? (
            <EmptyState message={t("activity.noCheckup")} />
          ) : (
            <div className="divide-y divide-[var(--divider)]">
              {(doctor.items ?? []).map((item) => (
                <div key={item.id} className="px-5 py-3 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[var(--text)]">{item.name}</div>
                    <div className="text-[11.5px] text-[var(--text-secondary)] mt-0.5">
                      {item.detail}
                    </div>
                  </div>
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
              ))}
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
                onClick={() =>
                  void run("dns", () => onTestDns(dnsDomain.trim() || undefined))
                }
              >
                {t("activity.testDns")}
              </Button>
            </div>
          </div>

          {resolvers.length === 0 ? (
            <EmptyState message={t("activity.noDns")} />
          ) : (
            <div className="divide-y divide-[var(--divider)]">
              {resolvers.map((node) => (
                <div
                  key={`${node.name}-${node.address}`}
                  className="px-5 py-2.5 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0">
                    <div className="text-[12.5px] font-medium text-[var(--text)] truncate">
                      {node.name}
                    </div>
                    <div className="text-[11px] font-mono text-[var(--muted)] truncate">
                      {node.address}
                    </div>
                  </div>
                  <span className="font-mono text-[12px] tabular-nums whitespace-nowrap text-[var(--text-secondary)]">
                    {node.success ? `${node.latencyMs.toFixed(1)} ms` : t("activity.statusFail")}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
