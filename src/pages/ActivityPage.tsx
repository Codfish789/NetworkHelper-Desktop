import { useState } from "react";
import type {
  CoreSnapshot,
  DesktopLogsSnapshot,
  DoctorReport,
  HealthReport,
  LogEntry,
  LogQueryOptions,
  ResolverNodeResult,
} from "../types/api";
import { useI18n } from "../i18n";
import { SegmentedControl } from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import { DiagnosticsTab } from "./activity/DiagnosticsTab";
import { LogsTab, type LogSource } from "./activity/LogsTab";
import {
  extractLoggingSettings,
  type ConfigGroupSubmission,
  type ConfigSaveResult,
  type LoggingSettingsValues,
} from "../utils/configDraft";

type ActivitySection = "diagnostics" | "logs";

interface ActivityPageProps {
  isDesktop: boolean;
  snapshot: CoreSnapshot;
  doctor: DoctorReport | null;
  health: HealthReport | null;
  resolvers: ResolverNodeResult[];
  logs: LogEntry[];
  desktopLogs: DesktopLogsSnapshot | null;
  jobRunning: boolean;
  onRunProbe: (fresh: boolean, withSpeed: boolean) => Promise<void>;
  onRunHealth: () => Promise<void>;
  onRunCheckup: () => Promise<void>;
  onTestDns: (domain?: string) => Promise<void>;
  onRefreshLogs: (opts?: LogQueryOptions) => Promise<void>;
  onResetLogFilters: () => Promise<void>;
  onRefreshDesktopLogs: () => Promise<void>;
  onClearLogs: () => Promise<void>;
  onUpdateLogging: (
    submission: ConfigGroupSubmission<LoggingSettingsValues>,
  ) => Promise<ConfigSaveResult<LoggingSettingsValues> | void>;
  onOpenLogsFolder: (scope: LogSource) => Promise<void>;
  onExportReport: () => Promise<void>;
}

export function ActivityPage(props: ActivityPageProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<ActivitySection>("diagnostics");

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
          ]}
        />
      }
    >
      <div key={tab} className="nh-tab-panel">
        {tab === "diagnostics" ? (
          <DiagnosticsTab
            snapshot={props.snapshot}
            doctor={props.doctor}
            health={props.health}
            resolvers={props.resolvers}
            jobRunning={props.jobRunning}
            onRunProbe={props.onRunProbe}
            onRunHealth={props.onRunHealth}
            onRunCheckup={props.onRunCheckup}
            onTestDns={props.onTestDns}
          />
        ) : (
          <LogsTab
            isDesktop={props.isDesktop}
            logs={props.logs}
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
          />
        )}
      </div>
    </PageShell>
  );
}
