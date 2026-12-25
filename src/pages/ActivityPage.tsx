import { useEffect, useState } from "react";
import type {
  AuditEntry,
  CoreSnapshot,
  DesktopLogsSnapshot,
  DiagnosticsHistoryResponse,
  DNSResolveResponse,
  DoctorReport,
  DomainDiagnoseReport,
  HealthReport,
  HostsBackupInfo,
  JobSnapshot,
  LogEntry,
  LogQueryOptions,
  ProxyDomainStatsResponse,
  ProxySNICacheEntry,
  ResolverNodeResult,
} from "../types/api";
import type { CoreLogStore } from "../state/logStore";
import { useI18n } from "../i18n";
import { SegmentedControl } from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import { DiagnosticsTab, type DoctorRemediationAction } from "./activity/DiagnosticsTab";
import { LogsTab, type LogSource } from "./activity/LogsTab";
import { AuditTab } from "./activity/AuditTab";
import { JobsTab } from "./activity/JobsTab";
import {
  extractLoggingSettings,
  type ConfigGroupSubmission,
  type ConfigSaveResult,
  type LoggingSettingsValues,
} from "../utils/configDraft";

type ActivitySection = "diagnostics" | "logs" | "audit" | "jobs";

interface ActivityPageProps {
  isDesktop: boolean;
  snapshot: CoreSnapshot;
  backups?: HostsBackupInfo[];
  doctor: DoctorReport | null;
  health: HealthReport | null;
  resolvers: ResolverNodeResult[];
  logs?: LogEntry[];
  logStore?: CoreLogStore;
  desktopLogs: DesktopLogsSnapshot | null;
  jobRunning: boolean;
  focusDiagnoseSeq?: number;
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
  onFetchProxyStats?: (limit?: number) => Promise<ProxyDomainStatsResponse | undefined>;
  onResetProxyStats?: () => Promise<void>;
  onFetchDiagnosticsHistory?: (limit?: number) => Promise<DiagnosticsHistoryResponse | undefined>;
  onFlushHosts?: () => Promise<void>;
  onPreviewBackup?: (backupId: string) => Promise<void>;
  onRestoreInitialHosts?: () => Promise<void>;
  onResetState?: () => Promise<void>;
  onRefreshLogs: (opts?: LogQueryOptions) => Promise<void>;
  onResetLogFilters: () => Promise<void>;
  onRefreshDesktopLogs: () => Promise<void>;
  onClearLogs: () => Promise<void>;
  onUpdateLogging: (
    submission: ConfigGroupSubmission<LoggingSettingsValues>,
  ) => Promise<ConfigSaveResult<LoggingSettingsValues> | void>;
  onOpenLogsFolder: (scope: LogSource) => Promise<void>;
  onExportReport: () => Promise<void>;
  onSaveReportFile?: () => Promise<void>;
  onSaveFilteredLogsFile?: (content: string, source: LogSource) => Promise<void>;
  onDownloadCoreLogFile?: () => Promise<void>;
  onListAudit?: (limit: number) => Promise<AuditEntry[]>;
  onListJobs?: () => Promise<JobSnapshot[]>;
  onCancelJob?: (jobId: string) => Promise<void>;
}

export function ActivityPage(props: ActivityPageProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<ActivitySection>("diagnostics");

  useEffect(() => {
    if (props.focusDiagnoseSeq && props.focusDiagnoseSeq > 0) {
      setTab("diagnostics");
    }
  }, [props.focusDiagnoseSeq]);

  return (
    <PageShell
      title={t("activity.title")}
      action={
        <SegmentedControl<ActivitySection>
          ariaLabel={t("activity.title")}
          value={tab}
          onChange={setTab}
          options={[
            { value: "diagnostics", label: t("activity.tabDiagnostics") },
            { value: "logs", label: t("activity.tabLogs") },
            { value: "audit", label: t("activity.tabAudit") },
            { value: "jobs", label: t("activity.tabJobs") },
          ]}
        />
      }
    >
      <div key={tab} className="nh-tab-panel">
        {tab === "diagnostics" ? (
          <DiagnosticsTab
            snapshot={props.snapshot}
            backups={props.backups}
            doctor={props.doctor}
            health={props.health}
            resolvers={props.resolvers}
            jobRunning={props.jobRunning}
            focusDiagnoseSeq={props.focusDiagnoseSeq}
            onRunProbe={props.onRunProbe}
            onRunHealth={props.onRunHealth}
            onRunCheckup={props.onRunCheckup}
            onTestDns={props.onTestDns}
            onDiagnoseDomain={props.onDiagnoseDomain}
            onRemediateDiagnose={props.onRemediateDiagnose}
            onDoctorRemediate={props.onDoctorRemediate}
            onResolveDns={props.onResolveDns}
            onClearDnsCache={props.onClearDnsCache}
            onFetchProxyDiagnostics={props.onFetchProxyDiagnostics}
            onFetchProxyStats={props.onFetchProxyStats}
            onResetProxyStats={props.onResetProxyStats}
            onFetchDiagnosticsHistory={props.onFetchDiagnosticsHistory}
            onFlushHosts={props.onFlushHosts}
            onPreviewBackup={props.onPreviewBackup}
            onRestoreInitialHosts={props.onRestoreInitialHosts}
            onResetState={props.onResetState}
          />
        ) : tab === "logs" ? (
          <LogsTab
            isDesktop={props.isDesktop}
            logs={props.logs}
            logStore={props.logStore}
            logging={props.snapshot.logging}
            configVersion={props.snapshot.configVersion}
            loggingConfig={extractLoggingSettings(props.snapshot)}
            desktopLogs={props.desktopLogs}
            onRefreshCore={props.onRefreshLogs}
            onResetCoreFilters={props.onResetLogFilters}
            onRefreshDesktop={props.onRefreshDesktopLogs}
            onClearCore={props.onClearLogs}
            onUpdateLogging={props.onUpdateLogging}
            onOpenLogsFolder={props.onOpenLogsFolder}
            onExportReport={props.onExportReport}
            onSaveReportFile={props.onSaveReportFile}
            onSaveFilteredLogsFile={props.onSaveFilteredLogsFile}
            onDownloadCoreLogFile={props.onDownloadCoreLogFile}
          />
        ) : tab === "audit" ? (
          <AuditTab onListAudit={props.onListAudit} />
        ) : (
          <JobsTab onListJobs={props.onListJobs} onCancelJob={props.onCancelJob} />
        )}
      </div>
    </PageShell>
  );
}
