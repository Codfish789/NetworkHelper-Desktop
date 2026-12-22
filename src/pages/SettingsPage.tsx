import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ChevronDown,
  ChevronRight,
  Compass,
  Download,
  Loader2,
  Play,
  RefreshCw,
  RotateCw,
  Square,
  Undo2,
  Upload,
  Zap,
} from "lucide-react";
import {
  DEFAULT_DESKTOP_PREFERENCES,
  type AccentPreset,
  type CoreSnapshot,
  type DesktopLogLevel,
  type DesktopPreferences,
  type EngineServiceStatus,
  type PreferFamily,
  type ThemePreference,
  type UpdateCheckResult,
} from "../types/api";
import { SUPPORTED_LOCALES, useI18n, type LocaleCode, type TranslationKey } from "../i18n";
import {
  Badge,
  Button,
  Card,
  CopyButton,
  SegmentedControl,
  SettingRow,
  Switch,
} from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import {
  formatShortTime,
  formatThroughput,
  IP_UPDATE_MAX_ATTEMPTS,
  IP_UPDATE_MAX_BACKOFF_SEC,
  IP_UPDATE_MAX_INTERVAL_SEC,
  IP_UPDATE_MIN_ATTEMPTS,
  IP_UPDATE_MIN_BACKOFF_SEC,
  IP_UPDATE_MIN_INTERVAL_SEC,
  LOG_MAX_BACKUPS,
  LOG_MAX_FILE_MB,
  LOG_MIN_BACKUPS,
  LOG_MIN_FILE_MB,
  PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC,
  PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC,
  SCHEDULER_MAX_INTERVAL_SEC,
  SPEED_TEST_MAX_INTERVAL_SEC,
  SPEED_TEST_MIN_INTERVAL_SEC,
  validateAdvancedSettingsDraft,
  validateIpAutoUpdateDraft,
  validateSchedulerDraft,
  validateSpeedTestDraft,
} from "../utils/validation";
import {
  extractAdvancedSettings,
  extractIpAutoUpdateSettings,
  extractSchedulerSettings,
  extractSpeedTestSettings,
  type AdvancedSettingsValues,
  type ConfigGroupSubmission,
  type ConfigSaveResult,
  type IpAutoUpdateSettingsValues,
  type SchedulerSettingsValues,
  type SpeedTestSettingsValues,
} from "../utils/configDraft";

interface SettingsPageProps {
  snapshot: CoreSnapshot;
  jobBusy?: boolean;
  themePref: ThemePreference;
  onChangeTheme: (pref: ThemePreference) => void;
  accent: AccentPreset;
  onChangeAccent: (accent: AccentPreset) => void;
  locale: LocaleCode;
  onChangeLocale: (locale: LocaleCode) => Promise<void>;
  onSaveScheduler: (
    submission: ConfigGroupSubmission<SchedulerSettingsValues>,
  ) => Promise<ConfigSaveResult<SchedulerSettingsValues> | void>;
  onToggleSchedulerRuntime?: (start: boolean) => Promise<void>;
  onSaveSpeedTest: (
    submission: ConfigGroupSubmission<SpeedTestSettingsValues>,
  ) => Promise<ConfigSaveResult<SpeedTestSettingsValues> | void>;
  onSpeedTestRuntimeAction?: (action: "start" | "stop") => Promise<void>;
  onRunSpeedTestNow: () => Promise<void>;
  onSaveIpUpdate: (
    submission: ConfigGroupSubmission<IpAutoUpdateSettingsValues>,
  ) => Promise<ConfigSaveResult<IpAutoUpdateSettingsValues> | void>;
  onToggleIpUpdateRuntime?: (start: boolean) => Promise<void>;
  onRunIpUpdateNow: () => Promise<void>;
  onSaveAdvanced?: (
    submission: ConfigGroupSubmission<AdvancedSettingsValues>,
  ) => Promise<ConfigSaveResult<AdvancedSettingsValues> | void>;
  desktopPrefs?: DesktopPreferences;
  onChangeDesktopPrefs?: (next: DesktopPreferences) => Promise<void>;
  onChangeDesktopLogLevel?: (level: DesktopLogLevel) => Promise<void>;
  appVersion: string;
  updateChecking: boolean;
  updateInstalling: boolean;
  updateInfo: UpdateCheckResult | null;
  autoInstallUpdates: boolean;
  onChangeAutoInstallUpdates: (enabled: boolean) => void;
  onCheckUpdates: () => void;
  onOpenUpdateDownload: () => void;
  serviceStatus?: EngineServiceStatus | null;
  onRestartCore?: () => Promise<void>;
  onExportBackup?: () => Promise<void>;
  onImportBackup?: (rawJson: string) => Promise<void>;
  onOpenSetupGuide?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}

const ACCENT_SWATCHES: { id: AccentPreset; color: string; labelKey: TranslationKey }[] = [
  { id: "blue", color: "#2563eb", labelKey: "settings.accentBlue" },
  { id: "indigo", color: "#4f46e5", labelKey: "settings.accentIndigo" },
  { id: "emerald", color: "#059669", labelKey: "settings.accentEmerald" },
  { id: "slate", color: "#475569", labelKey: "settings.accentSlate" },
];

const SCHED_FIELD_LABELS: Record<keyof SchedulerSettingsValues, TranslationKey> = {
  autoStart: "settings.schedAutoStart",
  refreshIntervalSec: "settings.schedInterval",
  healthCheckSec: "settings.schedHealthInterval",
};

const SPEED_FIELD_LABELS: Record<keyof SpeedTestSettingsValues, TranslationKey> = {
  enabled: "settings.speedTestTitle",
  intervalSec: "settings.speedTestInterval",
  applyOnSuccess: "settings.speedTestApply",
};

const IP_FIELD_LABELS: Record<keyof IpAutoUpdateSettingsValues, TranslationKey> = {
  enabled: "settings.ipUpdateTitle",
  intervalSec: "settings.ipUpdateInterval",
  attemptsPerInterval: "settings.ipUpdateAttempts",
  retryBackoffSec: "settings.ipUpdateBackoff",
  probeOnUpdate: "settings.ipUpdateProbe",
  applyOnUpdate: "settings.ipUpdateApply",
};

const ADV_FIELD_LABELS: Record<keyof AdvancedSettingsValues, TranslationKey> = {
  refreshOnStartup: "settings.advRefreshOnStartup",
  refreshCloudflarePool: "settings.advRefreshCloudflarePool",
  customFeedUrls: "settings.advCustomFeedUrls",
  preferFamily: "settings.advPreferFamily",
  logMaxFileMB: "settings.advLogMaxFileMB",
  logMaxBackups: "settings.advLogMaxBackups",
  proxyListen: "settings.advProxyListen",
  proxyHttpListen: "settings.advProxyHttpListen",
  proxyResponseHeaderTimeoutSec: "settings.advResponseHeaderTimeout",
  loopbackIP: "settings.advLoopbackIP",
  dnsServerEnabled: "settings.advDnsServerTitle",
  dnsServerListen: "settings.advDnsServerListen",
};

export function SettingsPage({
  snapshot,
  jobBusy = false,
  themePref,
  onChangeTheme,
  accent,
  onChangeAccent,
  locale,
  onChangeLocale,
  onSaveScheduler,
  onToggleSchedulerRuntime,
  onSaveSpeedTest,
  onSpeedTestRuntimeAction,
  onRunSpeedTestNow,
  onSaveIpUpdate,
  onToggleIpUpdateRuntime,
  onRunIpUpdateNow,
  onSaveAdvanced,
  desktopPrefs = DEFAULT_DESKTOP_PREFERENCES,
  onChangeDesktopPrefs,
  onChangeDesktopLogLevel,
  appVersion,
  updateChecking,
  updateInstalling,
  updateInfo,
  autoInstallUpdates,
  onChangeAutoInstallUpdates,
  onCheckUpdates,
  onOpenUpdateDownload,
  serviceStatus = null,
  onRestartCore,
  onExportBackup,
  onImportBackup,
  onOpenSetupGuide,
  onDirtyChange,
}: SettingsPageProps) {
  const { t } = useI18n();

  // Independent draft state, base version/values, validation, and conflict tracking for each
  // settings group. Dirty drafts retain their original baseVersion/baseValues across background
  // snapshot refreshes so concurrent edits from other clients are never silently overwritten.
  const [schedBaseVersion, setSchedBaseVersion] = useState(snapshot.configVersion);
  const [schedBaseValues, setSchedBaseValues] = useState<SchedulerSettingsValues>(() =>
    extractSchedulerSettings(snapshot),
  );
  const [schedAutoStart, setSchedAutoStart] = useState(() => schedBaseValues.autoStart);
  const [schedIntervalDraft, setSchedIntervalDraft] = useState(() =>
    String(schedBaseValues.refreshIntervalSec),
  );
  const [schedHealthDraft, setSchedHealthDraft] = useState(() =>
    String(schedBaseValues.healthCheckSec),
  );
  const [schedDirty, setSchedDirty] = useState(false);
  const [savingSched, setSavingSched] = useState(false);
  const [togglingSchedRuntime, setTogglingSchedRuntime] = useState(false);
  const [schedError, setSchedError] = useState<string | null>(null);
  const [schedConflictFields, setSchedConflictFields] = useState<(keyof SchedulerSettingsValues)[]>(
    [],
  );

  const speedCfg = snapshot.speedTestSchedule;
  const [speedBaseVersion, setSpeedBaseVersion] = useState(snapshot.configVersion);
  const [speedBaseValues, setSpeedBaseValues] = useState<SpeedTestSettingsValues>(() =>
    extractSpeedTestSettings(snapshot),
  );
  const [speedEnabled, setSpeedEnabled] = useState(() => speedBaseValues.enabled);
  const [speedIntervalDraft, setSpeedIntervalDraft] = useState(() =>
    String(speedBaseValues.intervalSec),
  );
  const [speedApply, setSpeedApply] = useState(() => speedBaseValues.applyOnSuccess);
  const [speedDirty, setSpeedDirty] = useState(false);
  const [savingSpeed, setSavingSpeed] = useState(false);
  const [togglingSpeedRuntime, setTogglingSpeedRuntime] = useState(false);
  const [runningSpeed, setRunningSpeed] = useState(false);
  const [speedError, setSpeedError] = useState<string | null>(null);
  const [speedConflictFields, setSpeedConflictFields] = useState<(keyof SpeedTestSettingsValues)[]>(
    [],
  );

  const [ipBaseVersion, setIpBaseVersion] = useState(snapshot.configVersion);
  const [ipBaseValues, setIpBaseValues] = useState<IpAutoUpdateSettingsValues>(() =>
    extractIpAutoUpdateSettings(snapshot),
  );
  const [ipEnabled, setIpEnabled] = useState(() => ipBaseValues.enabled);
  const [ipIntervalDraft, setIpIntervalDraft] = useState(() => String(ipBaseValues.intervalSec));
  const [ipAttemptsDraft, setIpAttemptsDraft] = useState(() =>
    String(ipBaseValues.attemptsPerInterval),
  );
  const [ipBackoffDraft, setIpBackoffDraft] = useState(() => String(ipBaseValues.retryBackoffSec));
  const [ipProbe, setIpProbe] = useState(() => ipBaseValues.probeOnUpdate);
  const [ipApply, setIpApply] = useState(() => ipBaseValues.applyOnUpdate);
  const [ipDirty, setIpDirty] = useState(false);
  const [savingIp, setSavingIp] = useState(false);
  const [togglingIpRuntime, setTogglingIpRuntime] = useState(false);
  const [runningIp, setRunningIp] = useState(false);
  const [ipError, setIpError] = useState<string | null>(null);
  const [ipConflictFields, setIpConflictFields] = useState<(keyof IpAutoUpdateSettingsValues)[]>(
    [],
  );

  // Collapsible Advanced Settings draft state
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [aboutPathsOpen, setAboutPathsOpen] = useState(false);
  const [enginePanelOpen, setEnginePanelOpen] = useState(false);
  const [restartingCore, setRestartingCore] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [importingBackup, setImportingBackup] = useState(false);
  const backupFileInputRef = useRef<HTMLInputElement>(null);
  const [advBaseVersion, setAdvBaseVersion] = useState(snapshot.configVersion);
  const [advBaseValues, setAdvBaseValues] = useState<AdvancedSettingsValues>(() =>
    extractAdvancedSettings(snapshot),
  );
  const [advRefreshStartup, setAdvRefreshStartup] = useState(() => advBaseValues.refreshOnStartup);
  const [advRefreshCf, setAdvRefreshCf] = useState(() => advBaseValues.refreshCloudflarePool);
  const [advFeedUrlsText, setAdvFeedUrlsText] = useState(() =>
    advBaseValues.customFeedUrls.join("\n"),
  );
  const [advPreferFamily, setAdvPreferFamily] = useState<PreferFamily>(
    () => advBaseValues.preferFamily,
  );
  const [advLogMaxMB, setAdvLogMaxMB] = useState(() => String(advBaseValues.logMaxFileMB));
  const [advLogBackups, setAdvLogBackups] = useState(() => String(advBaseValues.logMaxBackups));
  const [advProxyListen, setAdvProxyListen] = useState(() => advBaseValues.proxyListen);
  const [advProxyHttpListen, setAdvProxyHttpListen] = useState(() => advBaseValues.proxyHttpListen);
  const [advHeaderTimeout, setAdvHeaderTimeout] = useState(() =>
    String(advBaseValues.proxyResponseHeaderTimeoutSec),
  );
  const [advLoopbackIP, setAdvLoopbackIP] = useState(() => advBaseValues.loopbackIP);
  const [advDnsEnabled, setAdvDnsEnabled] = useState(() => advBaseValues.dnsServerEnabled);
  const [advDnsListen, setAdvDnsListen] = useState(() => advBaseValues.dnsServerListen);
  const [advDirty, setAdvDirty] = useState(false);
  const [savingAdv, setSavingAdv] = useState(false);
  const [advError, setAdvError] = useState<string | null>(null);
  const [advConflictFields, setAdvConflictFields] = useState<(keyof AdvancedSettingsValues)[]>([]);

  useEffect(() => {
    if (!schedDirty) {
      const next = extractSchedulerSettings(snapshot);
      setSchedBaseVersion(snapshot.configVersion);
      setSchedBaseValues(next);
      setSchedAutoStart(next.autoStart);
      setSchedIntervalDraft(String(next.refreshIntervalSec));
      setSchedHealthDraft(String(next.healthCheckSec));
      setSchedError(null);
      setSchedConflictFields([]);
    }
  }, [schedDirty, snapshot]);

  useEffect(() => {
    if (!speedDirty) {
      const next = extractSpeedTestSettings(snapshot);
      setSpeedBaseVersion(snapshot.configVersion);
      setSpeedBaseValues(next);
      setSpeedEnabled(next.enabled);
      setSpeedIntervalDraft(String(next.intervalSec));
      setSpeedApply(next.applyOnSuccess);
      setSpeedError(null);
      setSpeedConflictFields([]);
    }
  }, [speedDirty, snapshot]);

  useEffect(() => {
    if (!ipDirty) {
      const next = extractIpAutoUpdateSettings(snapshot);
      setIpBaseVersion(snapshot.configVersion);
      setIpBaseValues(next);
      setIpEnabled(next.enabled);
      setIpIntervalDraft(String(next.intervalSec));
      setIpAttemptsDraft(String(next.attemptsPerInterval));
      setIpBackoffDraft(String(next.retryBackoffSec));
      setIpProbe(next.probeOnUpdate);
      setIpApply(next.applyOnUpdate);
      setIpError(null);
      setIpConflictFields([]);
    }
  }, [ipDirty, snapshot]);

  useEffect(() => {
    if (!advDirty) {
      const next = extractAdvancedSettings(snapshot);
      setAdvBaseVersion(snapshot.configVersion);
      setAdvBaseValues(next);
      setAdvRefreshStartup(next.refreshOnStartup);
      setAdvRefreshCf(next.refreshCloudflarePool);
      setAdvFeedUrlsText(next.customFeedUrls.join("\n"));
      setAdvPreferFamily(next.preferFamily);
      setAdvLogMaxMB(String(next.logMaxFileMB));
      setAdvLogBackups(String(next.logMaxBackups));
      setAdvProxyListen(next.proxyListen);
      setAdvProxyHttpListen(next.proxyHttpListen);
      setAdvHeaderTimeout(String(next.proxyResponseHeaderTimeoutSec));
      setAdvLoopbackIP(next.loopbackIP);
      setAdvDnsEnabled(next.dnsServerEnabled);
      setAdvDnsListen(next.dnsServerListen);
      setAdvError(null);
      setAdvConflictFields([]);
    }
  }, [advDirty, snapshot]);

  const anyDirty = schedDirty || speedDirty || ipDirty || advDirty;
  useEffect(() => {
    onDirtyChange?.(anyDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [anyDirty, onDirtyChange]);

  const currentSavedSched = extractSchedulerSettings(snapshot);
  const hasSchedRuntimeOverride =
    snapshot.scheduler.running &&
    (snapshot.scheduler.refreshIntervalSec !== currentSavedSched.refreshIntervalSec ||
      snapshot.scheduler.healthCheckSec !== currentSavedSched.healthCheckSec);

  const schedLastRun = formatShortTime(snapshot.scheduler.lastRefreshAt, locale);
  const schedNextRun = formatShortTime(snapshot.scheduler.nextRefreshAt, locale);
  const showSchedStatus = Boolean(
    schedLastRun !== "—" ||
      (snapshot.scheduler.running && schedNextRun !== "—") ||
      snapshot.scheduler.lastError,
  );

  const speedLastRun = formatShortTime(speedCfg?.lastRunAt, locale);
  const speedNextRun = formatShortTime(speedCfg?.nextRunAt, locale);
  const hasSpeedMetrics =
    (typeof speedCfg?.lastAvgKBps === "number" && speedCfg.lastAvgKBps > 0) ||
    (typeof speedCfg?.lastMaxKBps === "number" && speedCfg.lastMaxKBps > 0);
  const showSpeedStatus = Boolean(
    speedCfg && (speedCfg.runCount > 0 || speedCfg.running || speedCfg.lastError),
  );

  const ipCfg = snapshot.ipAutoUpdate;
  const ipLastRun = formatShortTime(ipCfg?.lastAttemptAt || ipCfg?.lastSuccessAt, locale);
  const ipNextRun = formatShortTime(ipCfg?.nextAttemptAt, locale);
  const showIpStatus = Boolean(
    ipCfg && (ipLastRun !== "—" || (ipCfg.running && ipNextRun !== "—") || ipCfg.lastError),
  );

  const formatFieldList = <T extends object>(
    fields: (keyof T)[],
    labelMap: Record<keyof T, TranslationKey>,
  ) => fields.map((field) => t(labelMap[field])).join(", ");

  const inputClass =
    "w-24 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] tabular-nums text-right";

  const handleBackupFileSelected = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !onImportBackup) return;
    setImportingBackup(true);
    try {
      const text = await file.text();
      await onImportBackup(text);
    } catch {
      // error toast already surfaced by controller
    } finally {
      setImportingBackup(false);
    }
  };

  return (
    <PageShell title={t("settings.title")} maxWidthClass="max-w-[680px]">
      {/* Appearance */}
      <section className="space-y-2">
        <h2 className="px-1 text-[11.5px] font-semibold uppercase tracking-wider text-[var(--muted)]">
          {t("settings.sectionAppearance")}
        </h2>
        <Card className="overflow-hidden">
          <SettingRow title={t("settings.theme")} description={t("settings.themeDesc")}>
            <SegmentedControl<ThemePreference>
              ariaLabel={t("settings.theme")}
              value={themePref}
              onChange={onChangeTheme}
              options={[
                { value: "auto", label: t("settings.themeAuto") },
                { value: "light", label: t("settings.themeLight") },
                { value: "dark", label: t("settings.themeDark") },
              ]}
            />
          </SettingRow>

          <SettingRow title={t("settings.accent")} description={t("settings.accentDesc")}>
            <div className="flex items-center gap-2" role="radiogroup" aria-label={t("settings.accent")}>
              {ACCENT_SWATCHES.map((sw) => {
                const selected = accent === sw.id;
                return (
                  <button
                    key={sw.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={t(sw.labelKey)}
                    title={t(sw.labelKey)}
                    onClick={() => onChangeAccent(sw.id)}
                    className={`w-6 h-6 rounded-full cursor-pointer transition-all duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] active:scale-90 ${
                      selected
                        ? "scale-110 ring-2 ring-offset-2 ring-[var(--primary)] ring-offset-[var(--surface)]"
                        : "opacity-80 hover:opacity-100 hover:scale-110"
                    }`}
                    style={{ backgroundColor: sw.color }}
                  />
                );
              })}
            </div>
          </SettingRow>

          <SettingRow title={t("settings.language")} description={t("settings.languageDesc")}>
            <select
              aria-label={t("settings.language")}
              value={locale}
              onChange={(e) => void onChangeLocale(e.target.value as LocaleCode)}
              className="px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] cursor-pointer"
            >
              {SUPPORTED_LOCALES.map((loc) => (
                <option key={loc.code} value={loc.code}>
                  {loc.label}
                </option>
              ))}
            </select>
          </SettingRow>
        </Card>
      </section>

      {/* Desktop Preferences */}
      <section className="space-y-2">
        <h2 className="px-1 text-[11.5px] font-semibold uppercase tracking-wider text-[var(--muted)]">
          {t("settings.sectionDesktop")}
        </h2>
        <Card className="overflow-hidden">
          <SettingRow
            title={t("settings.prefAutostart")}
            description={t("settings.prefAutostartDesc")}
          >
            <Switch
              checked={desktopPrefs.autostart}
              disabled={savingPrefs || !onChangeDesktopPrefs}
              label={t("settings.prefAutostart")}
              onChange={async (checked) => {
                if (!onChangeDesktopPrefs) return;
                setSavingPrefs(true);
                try {
                  await onChangeDesktopPrefs({ ...desktopPrefs, autostart: checked });
                } finally {
                  setSavingPrefs(false);
                }
              }}
            />
          </SettingRow>
          <SettingRow
            title={t("settings.prefStartMinimized")}
            description={t("settings.prefStartMinimizedDesc")}
          >
            <Switch
              checked={desktopPrefs.startMinimized}
              disabled={savingPrefs || !onChangeDesktopPrefs}
              label={t("settings.prefStartMinimized")}
              onChange={async (checked) => {
                if (!onChangeDesktopPrefs) return;
                setSavingPrefs(true);
                try {
                  await onChangeDesktopPrefs({ ...desktopPrefs, startMinimized: checked });
                } finally {
                  setSavingPrefs(false);
                }
              }}
            />
          </SettingRow>
          <SettingRow
            title={t("settings.prefCloseToTray")}
            description={t("settings.prefCloseToTrayDesc")}
          >
            <Switch
              checked={desktopPrefs.closeToTray}
              disabled={savingPrefs || !onChangeDesktopPrefs}
              label={t("settings.prefCloseToTray")}
              onChange={async (checked) => {
                if (!onChangeDesktopPrefs) return;
                setSavingPrefs(true);
                try {
                  await onChangeDesktopPrefs({ ...desktopPrefs, closeToTray: checked });
                } finally {
                  setSavingPrefs(false);
                }
              }}
            />
          </SettingRow>
          <SettingRow
            title={t("settings.prefPersistCore")}
            description={
              snapshot.info?.mode === "service"
                ? t("settings.prefPersistCoreServiceDesc")
                : t("settings.prefPersistCoreDesc")
            }
          >
            {snapshot.info?.mode === "service" ? (
              <Badge tone="success" dot>
                {t("settings.prefPersistCoreServiceBadge")}
              </Badge>
            ) : desktopPrefs.persistCore ? (
              <Badge tone="success" dot>
                {t("settings.prefPersistCoreActiveBadge")}
              </Badge>
            ) : (
              <Badge tone="neutral">{t("settings.prefPersistCoreSessionBadge")}</Badge>
            )}
            <Switch
              checked={desktopPrefs.persistCore}
              disabled={savingPrefs || !onChangeDesktopPrefs}
              label={t("settings.prefPersistCore")}
              onChange={async (checked) => {
                if (!onChangeDesktopPrefs) return;
                setSavingPrefs(true);
                try {
                  await onChangeDesktopPrefs({ ...desktopPrefs, persistCore: checked });
                } finally {
                  setSavingPrefs(false);
                }
              }}
            />
          </SettingRow>
          <SettingRow
            title={t("settings.prefAutoCheckUpdates")}
            description={t("settings.prefAutoCheckUpdatesDesc")}
          >
            <Switch
              checked={desktopPrefs.autoCheckUpdates}
              disabled={savingPrefs || !onChangeDesktopPrefs}
              label={t("settings.prefAutoCheckUpdates")}
              onChange={async (checked) => {
                if (!onChangeDesktopPrefs) return;
                setSavingPrefs(true);
                try {
                  await onChangeDesktopPrefs({ ...desktopPrefs, autoCheckUpdates: checked });
                } finally {
                  setSavingPrefs(false);
                }
              }}
            />
          </SettingRow>
          <SettingRow
            title={t("settings.prefLogLevel")}
            description={t("settings.prefLogLevelDesc")}
          >
            <select
              aria-label={t("settings.prefLogLevel")}
              disabled={savingPrefs || !onChangeDesktopLogLevel}
              value={desktopPrefs.logLevel}
              onChange={async (e) => {
                if (!onChangeDesktopLogLevel) return;
                setSavingPrefs(true);
                try {
                  await onChangeDesktopLogLevel(e.target.value as DesktopLogLevel);
                } finally {
                  setSavingPrefs(false);
                }
              }}
              className="px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] cursor-pointer disabled:opacity-50"
            >
              {(["error", "warn", "info", "debug", "trace"] as const).map((lv) => (
                <option key={lv} value={lv}>
                  {lv.toUpperCase()}
                </option>
              ))}
            </select>
          </SettingRow>
        </Card>
      </section>

      {/* Automation */}
      <section className="space-y-2">
        <h2 className="px-1 text-[11.5px] font-semibold uppercase tracking-wider text-[var(--muted)]">
          {t("settings.sectionAutomation")}
        </h2>

        {/* Scheduler */}
        <Card className="overflow-hidden">
          <SettingRow title={t("settings.schedTitle")} description={t("settings.schedDesc")}>
            <Badge tone={snapshot.scheduler.running ? "success" : "neutral"} dot>
              {snapshot.scheduler.running ? t("common.active") : t("common.paused")}
            </Badge>
            {onToggleSchedulerRuntime && (
              <Button
                variant="ghost"
                size="sm"
                icon={
                  snapshot.scheduler.running ? (
                    <Square className="w-3 h-3" />
                  ) : (
                    <Play className="w-3 h-3" />
                  )
                }
                loading={togglingSchedRuntime}
                disabled={savingSched}
                onClick={async () => {
                  const wantStart = !snapshot.scheduler.running;
                  if (
                    wantStart &&
                    currentSavedSched.refreshIntervalSec === 0 &&
                    currentSavedSched.healthCheckSec === 0
                  ) {
                    setSchedError(t("settings.validationSchedBothZero"));
                    return;
                  }
                  setSchedError(null);
                  setTogglingSchedRuntime(true);
                  try {
                    await onToggleSchedulerRuntime(wantStart);
                  } catch {
                    // toast shown by controller
                  } finally {
                    setTogglingSchedRuntime(false);
                  }
                }}
              >
                {snapshot.scheduler.running ? t("settings.schedStop") : t("settings.schedStart")}
              </Button>
            )}
            <div className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
              <span>{t("settings.schedAutoStart")}</span>
              <Switch
                checked={schedAutoStart}
                label={t("settings.schedAutoStart")}
                onChange={(v) => {
                  setSchedAutoStart(v);
                  setSchedDirty(true);
                  if (schedError) setSchedError(null);
                }}
              />
            </div>
          </SettingRow>

          <div className="px-5 py-3.5 bg-[var(--surface-subtle)] space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                  <span>{t("settings.schedInterval")}</span>
                  <input
                    type="number"
                    min={0}
                    max={SCHEDULER_MAX_INTERVAL_SEC}
                    step={1}
                    value={schedIntervalDraft}
                    onChange={(e) => {
                      setSchedIntervalDraft(e.target.value);
                      setSchedDirty(true);
                      if (schedError) setSchedError(null);
                    }}
                    className={inputClass}
                  />
                </label>
                <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                  <span>{t("settings.schedHealthInterval")}</span>
                  <input
                    type="number"
                    min={0}
                    max={SCHEDULER_MAX_INTERVAL_SEC}
                    step={1}
                    value={schedHealthDraft}
                    onChange={(e) => {
                      setSchedHealthDraft(e.target.value);
                      setSchedDirty(true);
                      if (schedError) setSchedError(null);
                    }}
                    className={inputClass}
                  />
                </label>
              </div>

              <div className="flex items-center gap-2">
                {schedDirty && (
                  <>
                    <Badge tone="warn" className="nh-chip-in">
                      {t("settings.unsavedChanges")}
                    </Badge>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Undo2 className="w-3.5 h-3.5" />}
                      disabled={savingSched}
                      onClick={() => setSchedDirty(false)}
                    >
                      {t("common.discard")}
                    </Button>
                  </>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!schedDirty}
                  loading={savingSched}
                  onClick={async () => {
                    const validated = validateSchedulerDraft({
                      autoStart: schedAutoStart,
                      refreshIntervalDraft: schedIntervalDraft,
                      healthCheckDraft: schedHealthDraft,
                    });
                    if (!validated.ok) {
                      setSchedError(t(validated.errorKey));
                      return;
                    }
                    setSchedError(null);
                    setSavingSched(true);
                    try {
                      const result = await onSaveScheduler({
                        baseVersion: schedBaseVersion,
                        baseValues: schedBaseValues,
                        draftValues: validated.values,
                      });
                      if (result?.status === "conflict") {
                        setSchedBaseVersion(result.baseVersion);
                        setSchedBaseValues(result.baseValues);
                        setSchedAutoStart(result.mergedDraft.autoStart);
                        setSchedIntervalDraft(String(result.mergedDraft.refreshIntervalSec));
                        setSchedHealthDraft(String(result.mergedDraft.healthCheckSec));
                        setSchedConflictFields(result.conflictingFields);
                        setSchedDirty(true);
                      } else if (result?.status === "partial") {
                        setSchedBaseVersion(result.version);
                        setSchedBaseValues(result.values);
                        setSchedAutoStart(result.values.autoStart);
                        setSchedIntervalDraft(String(result.values.refreshIntervalSec));
                        setSchedHealthDraft(String(result.values.healthCheckSec));
                        setSchedConflictFields([]);
                        setSchedError(
                          t("toast.settingsSavedRuntimeFailed", { error: result.error }),
                        );
                        setSchedDirty(true);
                      } else if (result?.status === "saved") {
                        setSchedBaseVersion(result.version);
                        setSchedBaseValues(result.values);
                        setSchedAutoStart(result.values.autoStart);
                        setSchedIntervalDraft(String(result.values.refreshIntervalSec));
                        setSchedHealthDraft(String(result.values.healthCheckSec));
                        setSchedConflictFields([]);
                        setSchedDirty(false);
                      } else {
                        setSchedConflictFields([]);
                        setSchedDirty(false);
                      }
                    } catch {
                      // retain dirty flag, baseVersion, and draft on save failure
                    } finally {
                      setSavingSched(false);
                    }
                  }}
                >
                  {t("common.save")}
                </Button>
              </div>
            </div>

            {hasSchedRuntimeOverride && (
              <div className="flex items-center gap-2">
                <Badge tone="primary">
                  {t("settings.schedRuntimeOverride", {
                    refresh: snapshot.scheduler.refreshIntervalSec,
                    health: snapshot.scheduler.healthCheckSec,
                  })}
                </Badge>
              </div>
            )}

            {showSchedStatus && (
              <div className="space-y-2">
                {(schedLastRun !== "—" || (snapshot.scheduler.running && schedNextRun !== "—")) && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--muted)] tabular-nums">
                    {schedLastRun !== "—" && (
                      <span>{t("settings.lastRun", { time: schedLastRun })}</span>
                    )}
                    {snapshot.scheduler.running && schedNextRun !== "—" && (
                      <span>{t("settings.nextRun", { time: schedNextRun })}</span>
                    )}
                  </div>
                )}
                {snapshot.scheduler.lastError && (
                  <div
                    role="alert"
                    className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span className="leading-snug break-words">{snapshot.scheduler.lastError}</span>
                  </div>
                )}
              </div>
            )}

            {schedError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{schedError}</span>
              </div>
            )}

            {schedConflictFields.length > 0 && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">
                  {t("settings.conflictWarning", {
                    fields: formatFieldList(schedConflictFields, SCHED_FIELD_LABELS),
                  })}
                </span>
              </div>
            )}
          </div>
        </Card>

        {/* Scheduled Speed Test */}
        <Card className="overflow-hidden">
          <SettingRow
            title={t("settings.speedTestTitle")}
            description={t("settings.speedTestDesc")}
          >
            <Badge tone={speedCfg?.running ? "success" : "neutral"} dot>
              {speedCfg?.running ? t("common.active") : t("common.paused")}
            </Badge>
            {onSpeedTestRuntimeAction && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={`${t("settings.speedTestTitle")} ${
                  speedCfg?.running ? t("settings.schedStop") : t("settings.schedStart")
                }`}
                icon={
                  speedCfg?.running ? (
                    <Square className="w-3 h-3" />
                  ) : (
                    <Play className="w-3 h-3" />
                  )
                }
                loading={togglingSpeedRuntime}
                disabled={savingSpeed}
                onClick={async () => {
                  setTogglingSpeedRuntime(true);
                  try {
                    await onSpeedTestRuntimeAction(speedCfg?.running ? "stop" : "start");
                  } catch {
                    // toast shown by controller
                  } finally {
                    setTogglingSpeedRuntime(false);
                  }
                }}
              >
                {speedCfg?.running ? t("settings.schedStop") : t("settings.schedStart")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              icon={<Play className="w-3 h-3" />}
              loading={runningSpeed}
              disabled={jobBusy}
              onClick={async () => {
                setRunningSpeed(true);
                try {
                  await onRunSpeedTestNow();
                } catch {
                  // toast shown by controller
                } finally {
                  setRunningSpeed(false);
                }
              }}
            >
              {t("settings.runNow")}
            </Button>
            <Switch
              checked={speedEnabled}
              label={t("settings.speedTestTitle")}
              onChange={(v) => {
                setSpeedEnabled(v);
                setSpeedDirty(true);
                if (speedError) setSpeedError(null);
              }}
            />
          </SettingRow>

          <div className="px-5 py-3.5 bg-[var(--surface-subtle)] space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.speedTestInterval")}</span>
                <input
                  type="number"
                  min={SPEED_TEST_MIN_INTERVAL_SEC}
                  max={SPEED_TEST_MAX_INTERVAL_SEC}
                  step={1}
                  value={speedIntervalDraft}
                  onChange={(e) => {
                    setSpeedIntervalDraft(e.target.value);
                    setSpeedDirty(true);
                    if (speedError) setSpeedError(null);
                  }}
                  className={inputClass}
                />
              </label>

              <div className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.speedTestApply")}</span>
                <Switch
                  checked={speedApply}
                  label={t("settings.speedTestApply")}
                  onChange={(v) => {
                    setSpeedApply(v);
                    setSpeedDirty(true);
                    if (speedError) setSpeedError(null);
                  }}
                />
              </div>
            </div>

            {showSpeedStatus && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--muted)] tabular-nums">
                  {speedLastRun !== "—" && (
                    <span>{t("settings.speedTestLastRun", { time: speedLastRun })}</span>
                  )}
                  {speedCfg?.running && speedNextRun !== "—" && (
                    <span>{t("settings.speedTestNextRun", { time: speedNextRun })}</span>
                  )}
                  {hasSpeedMetrics && (
                    <span className="font-mono text-[var(--text-secondary)]">
                      {t("settings.speedTestMetrics", {
                        avg: formatThroughput(speedCfg?.lastAvgKBps),
                        peak: formatThroughput(speedCfg?.lastMaxKBps),
                      })}
                    </span>
                  )}
                </div>
                {speedCfg?.lastError && (
                  <div
                    role="alert"
                    className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span className="leading-snug break-words">{speedCfg.lastError}</span>
                  </div>
                )}
              </div>
            )}

            {speedError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{speedError}</span>
              </div>
            )}

            {speedConflictFields.length > 0 && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">
                  {t("settings.conflictWarning", {
                    fields: formatFieldList(speedConflictFields, SPEED_FIELD_LABELS),
                  })}
                </span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--divider)]">
              {speedDirty && (
                <>
                  <Badge tone="warn" className="nh-chip-in">
                    {t("settings.unsavedChanges")}
                  </Badge>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<Undo2 className="w-3.5 h-3.5" />}
                    disabled={savingSpeed}
                    onClick={() => setSpeedDirty(false)}
                  >
                    {t("common.discard")}
                  </Button>
                </>
              )}
              <Button
                variant="primary"
                size="sm"
                disabled={!speedDirty}
                loading={savingSpeed}
                onClick={async () => {
                  const validated = validateSpeedTestDraft({
                    enabled: speedEnabled,
                    intervalDraft: speedIntervalDraft,
                    applyOnSuccess: speedApply,
                  });
                  if (!validated.ok) {
                    setSpeedError(t(validated.errorKey));
                    return;
                  }
                  setSpeedError(null);
                  setSavingSpeed(true);
                  try {
                    const result = await onSaveSpeedTest({
                      baseVersion: speedBaseVersion,
                      baseValues: speedBaseValues,
                      draftValues: validated.values,
                    });
                    if (result?.status === "conflict") {
                      setSpeedBaseVersion(result.baseVersion);
                      setSpeedBaseValues(result.baseValues);
                      setSpeedEnabled(result.mergedDraft.enabled);
                      setSpeedIntervalDraft(String(result.mergedDraft.intervalSec));
                      setSpeedApply(result.mergedDraft.applyOnSuccess);
                      setSpeedConflictFields(result.conflictingFields);
                      setSpeedDirty(true);
                    } else if (result?.status === "partial") {
                      setSpeedBaseVersion(result.version);
                      setSpeedBaseValues(result.values);
                      setSpeedEnabled(result.values.enabled);
                      setSpeedIntervalDraft(String(result.values.intervalSec));
                      setSpeedApply(result.values.applyOnSuccess);
                      setSpeedConflictFields([]);
                      setSpeedError(
                        t("toast.settingsSavedRuntimeFailed", { error: result.error }),
                      );
                      setSpeedDirty(true);
                    } else if (result?.status === "saved") {
                      setSpeedBaseVersion(result.version);
                      setSpeedBaseValues(result.values);
                      setSpeedEnabled(result.values.enabled);
                      setSpeedIntervalDraft(String(result.values.intervalSec));
                      setSpeedApply(result.values.applyOnSuccess);
                      setSpeedConflictFields([]);
                      setSpeedDirty(false);
                    } else {
                      setSpeedConflictFields([]);
                      setSpeedDirty(false);
                    }
                  } catch {
                    // retain dirty flag, baseVersion, and draft on save failure
                  } finally {
                    setSavingSpeed(false);
                  }
                }}
              >
                {t("common.save")}
              </Button>
            </div>
          </div>
        </Card>

        {/* IP Auto-Update */}
        <Card className="overflow-hidden">
          <SettingRow title={t("settings.ipUpdateTitle")} description={t("settings.ipUpdateDesc")}>
            <Badge tone={snapshot.ipAutoUpdate?.running ? "success" : "neutral"} dot>
              {snapshot.ipAutoUpdate?.running ? t("common.active") : t("common.paused")}
            </Badge>
            {onToggleIpUpdateRuntime && (
              <Button
                variant="ghost"
                size="sm"
                aria-label={`${t("settings.ipUpdateTitle")} ${
                  snapshot.ipAutoUpdate?.running ? t("settings.schedStop") : t("settings.schedStart")
                }`}
                icon={
                  snapshot.ipAutoUpdate?.running ? (
                    <Square className="w-3 h-3" />
                  ) : (
                    <Play className="w-3 h-3" />
                  )
                }
                loading={togglingIpRuntime}
                disabled={savingIp}
                onClick={async () => {
                  setTogglingIpRuntime(true);
                  try {
                    await onToggleIpUpdateRuntime(!snapshot.ipAutoUpdate?.running);
                  } catch {
                    // toast shown by controller
                  } finally {
                    setTogglingIpRuntime(false);
                  }
                }}
              >
                {snapshot.ipAutoUpdate?.running ? t("settings.schedStop") : t("settings.schedStart")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              icon={<Play className="w-3 h-3" />}
              loading={runningIp}
              onClick={async () => {
                setRunningIp(true);
                try {
                  await onRunIpUpdateNow();
                } catch {
                  // toast shown by controller
                } finally {
                  setRunningIp(false);
                }
              }}
            >
              {t("settings.runNow")}
            </Button>
            <Switch
              checked={ipEnabled}
              label={t("settings.ipUpdateTitle")}
              onChange={(v) => {
                setIpEnabled(v);
                setIpDirty(true);
                if (ipError) setIpError(null);
              }}
            />
          </SettingRow>

          <div className="px-5 py-3.5 bg-[var(--surface-subtle)] space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.ipUpdateInterval")}</span>
                <input
                  type="number"
                  min={IP_UPDATE_MIN_INTERVAL_SEC}
                  max={IP_UPDATE_MAX_INTERVAL_SEC}
                  step={1}
                  value={ipIntervalDraft}
                  onChange={(e) => {
                    setIpIntervalDraft(e.target.value);
                    setIpDirty(true);
                    if (ipError) setIpError(null);
                  }}
                  className={inputClass}
                />
              </label>

              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.ipUpdateAttempts")}</span>
                <input
                  type="number"
                  min={IP_UPDATE_MIN_ATTEMPTS}
                  max={IP_UPDATE_MAX_ATTEMPTS}
                  step={1}
                  value={ipAttemptsDraft}
                  onChange={(e) => {
                    setIpAttemptsDraft(e.target.value);
                    setIpDirty(true);
                    if (ipError) setIpError(null);
                  }}
                  className="w-20 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] tabular-nums text-right"
                />
              </label>

              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.ipUpdateBackoff")}</span>
                <input
                  type="number"
                  min={IP_UPDATE_MIN_BACKOFF_SEC}
                  max={IP_UPDATE_MAX_BACKOFF_SEC}
                  step={1}
                  value={ipBackoffDraft}
                  onChange={(e) => {
                    setIpBackoffDraft(e.target.value);
                    setIpDirty(true);
                    if (ipError) setIpError(null);
                  }}
                  className="w-20 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] tabular-nums text-right"
                />
              </label>

              <div className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.ipUpdateProbe")}</span>
                <Switch
                  checked={ipProbe}
                  label={t("settings.ipUpdateProbe")}
                  onChange={(v) => {
                    setIpProbe(v);
                    setIpDirty(true);
                    if (ipError) setIpError(null);
                  }}
                />
              </div>

              <div className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.ipUpdateApply")}</span>
                <Switch
                  checked={ipApply}
                  label={t("settings.ipUpdateApply")}
                  onChange={(v) => {
                    setIpApply(v);
                    setIpDirty(true);
                    if (ipError) setIpError(null);
                  }}
                />
              </div>
            </div>

            {showIpStatus && (
              <div className="space-y-2">
                {(ipLastRun !== "—" || (ipCfg?.running && ipNextRun !== "—")) && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--muted)] tabular-nums">
                    {ipLastRun !== "—" && (
                      <span>{t("settings.lastRun", { time: ipLastRun })}</span>
                    )}
                    {ipCfg?.running && ipNextRun !== "—" && (
                      <span>{t("settings.nextRun", { time: ipNextRun })}</span>
                    )}
                  </div>
                )}
                {ipCfg?.lastError && (
                  <div
                    role="alert"
                    className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span className="leading-snug break-words">{ipCfg.lastError}</span>
                  </div>
                )}
              </div>
            )}

            {ipError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{ipError}</span>
              </div>
            )}

            {ipConflictFields.length > 0 && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">
                  {t("settings.conflictWarning", {
                    fields: formatFieldList(ipConflictFields, IP_FIELD_LABELS),
                  })}
                </span>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--divider)]">
              {ipDirty && (
                <>
                  <Badge tone="warn" className="nh-chip-in">
                    {t("settings.unsavedChanges")}
                  </Badge>
                  <Button
                    variant="ghost"
                    size="sm"
                    icon={<Undo2 className="w-3.5 h-3.5" />}
                    disabled={savingIp}
                    onClick={() => setIpDirty(false)}
                  >
                    {t("common.discard")}
                  </Button>
                </>
              )}
              <Button
                variant="primary"
                size="sm"
                disabled={!ipDirty}
                loading={savingIp}
                onClick={async () => {
                  const validated = validateIpAutoUpdateDraft({
                    enabled: ipEnabled,
                    intervalDraft: ipIntervalDraft,
                    attemptsDraft: ipAttemptsDraft,
                    backoffDraft: ipBackoffDraft,
                    probeOnUpdate: ipProbe,
                    applyOnUpdate: ipApply,
                  });
                  if (!validated.ok) {
                    setIpError(t(validated.errorKey));
                    return;
                  }
                  setIpError(null);
                  setSavingIp(true);
                  try {
                    const result = await onSaveIpUpdate({
                      baseVersion: ipBaseVersion,
                      baseValues: ipBaseValues,
                      draftValues: validated.values,
                    });
                    if (result?.status === "conflict") {
                      setIpBaseVersion(result.baseVersion);
                      setIpBaseValues(result.baseValues);
                      setIpEnabled(result.mergedDraft.enabled);
                      setIpIntervalDraft(String(result.mergedDraft.intervalSec));
                      setIpAttemptsDraft(String(result.mergedDraft.attemptsPerInterval));
                      setIpBackoffDraft(String(result.mergedDraft.retryBackoffSec));
                      setIpProbe(result.mergedDraft.probeOnUpdate);
                      setIpApply(result.mergedDraft.applyOnUpdate);
                      setIpConflictFields(result.conflictingFields);
                      setIpDirty(true);
                    } else if (result?.status === "partial") {
                      setIpBaseVersion(result.version);
                      setIpBaseValues(result.values);
                      setIpEnabled(result.values.enabled);
                      setIpIntervalDraft(String(result.values.intervalSec));
                      setIpAttemptsDraft(String(result.values.attemptsPerInterval));
                      setIpBackoffDraft(String(result.values.retryBackoffSec));
                      setIpProbe(result.values.probeOnUpdate);
                      setIpApply(result.values.applyOnUpdate);
                      setIpConflictFields([]);
                      setIpError(
                        t("toast.settingsSavedRuntimeFailed", { error: result.error }),
                      );
                      setIpDirty(true);
                    } else if (result?.status === "saved") {
                      setIpBaseVersion(result.version);
                      setIpBaseValues(result.values);
                      setIpEnabled(result.values.enabled);
                      setIpIntervalDraft(String(result.values.intervalSec));
                      setIpAttemptsDraft(String(result.values.attemptsPerInterval));
                      setIpBackoffDraft(String(result.values.retryBackoffSec));
                      setIpProbe(result.values.probeOnUpdate);
                      setIpApply(result.values.applyOnUpdate);
                      setIpConflictFields([]);
                      setIpDirty(false);
                    } else {
                      setIpConflictFields([]);
                      setIpDirty(false);
                    }
                  } catch {
                    // retain dirty flag, baseVersion, and draft on save failure
                  } finally {
                    setSavingIp(false);
                  }
                }}
              >
                {t("common.save")}
              </Button>
            </div>
          </div>
        </Card>
      </section>

      {/* Collapsible Advanced Settings */}
      {onSaveAdvanced && (
        <section className="space-y-2">
          <Card className="overflow-hidden">
            <button
              type="button"
              aria-expanded={advancedOpen}
              onClick={() => setAdvancedOpen((v) => !v)}
              className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
            >
              <div>
                <div className="text-[13px] font-semibold text-[var(--text)]">
                  {t("settings.sectionAdvanced")}
                </div>
                <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                  {t("settings.sectionAdvancedDesc")}
                </div>
              </div>
              {advancedOpen ? (
                <ChevronDown className="w-4 h-4 text-[var(--muted)] shrink-0" />
              ) : (
                <ChevronRight className="w-4 h-4 text-[var(--muted)] shrink-0" />
              )}
            </button>

            {advancedOpen && (
              <div className="border-t border-[var(--divider)]">
                <SettingRow
                  title={t("settings.advRefreshOnStartup")}
                  description={t("settings.advRefreshOnStartupDesc")}
                >
                  <Switch
                    checked={advRefreshStartup}
                    label={t("settings.advRefreshOnStartup")}
                    onChange={(v) => {
                      setAdvRefreshStartup(v);
                      setAdvDirty(true);
                      if (advError) setAdvError(null);
                    }}
                  />
                </SettingRow>
                <SettingRow
                  title={t("settings.advRefreshCloudflarePool")}
                  description={t("settings.advRefreshCloudflarePoolDesc")}
                >
                  <Switch
                    checked={advRefreshCf}
                    label={t("settings.advRefreshCloudflarePool")}
                    onChange={(v) => {
                      setAdvRefreshCf(v);
                      setAdvDirty(true);
                      if (advError) setAdvError(null);
                    }}
                  />
                </SettingRow>
                <SettingRow
                  title={t("settings.advPreferFamily")}
                  description={t("settings.advPreferFamilyDesc")}
                >
                  <select
                    aria-label={t("settings.advPreferFamily")}
                    value={advPreferFamily}
                    onChange={(e) => {
                      setAdvPreferFamily(e.target.value as PreferFamily);
                      setAdvDirty(true);
                      if (advError) setAdvError(null);
                    }}
                    className="px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] cursor-pointer"
                  >
                    <option value="dual">{t("settings.familyDual")}</option>
                    <option value="ipv4">{t("settings.familyIpv4")}</option>
                    <option value="ipv6">{t("settings.familyIpv6")}</option>
                    <option value="ipv4_only">{t("settings.familyIpv4Only")}</option>
                    <option value="ipv6_only">{t("settings.familyIpv6Only")}</option>
                  </select>
                </SettingRow>
                <div className="px-5 py-3.5 border-b border-[var(--divider)] space-y-2">
                  <label className="block space-y-1">
                    <span className="text-[12.5px] font-medium text-[var(--text)]">
                      {t("settings.advCustomFeedUrls")}
                    </span>
                    <textarea
                      rows={3}
                      value={advFeedUrlsText}
                      onChange={(e) => {
                        setAdvFeedUrlsText(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      placeholder="https://example.com/ips.txt"
                      className="w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)] resize-y"
                    />
                  </label>
                </div>
                <div className="px-5 py-3.5 border-b border-[var(--divider)] flex flex-wrap items-center gap-x-5 gap-y-2.5 text-[12px] text-[var(--text-secondary)]">
                  <label className="flex items-center gap-2">
                    <span>{t("settings.advLogMaxFileMB")}</span>
                    <input
                      type="number"
                      min={LOG_MIN_FILE_MB}
                      max={LOG_MAX_FILE_MB}
                      step={1}
                      value={advLogMaxMB}
                      onChange={(e) => {
                        setAdvLogMaxMB(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      className={inputClass}
                    />
                  </label>
                  <label className="flex items-center gap-2">
                    <span>{t("settings.advLogMaxBackups")}</span>
                    <input
                      type="number"
                      min={LOG_MIN_BACKUPS}
                      max={LOG_MAX_BACKUPS}
                      step={1}
                      value={advLogBackups}
                      onChange={(e) => {
                        setAdvLogBackups(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      className={inputClass}
                    />
                  </label>
                  <label className="flex items-center gap-2">
                    <span>{t("settings.advResponseHeaderTimeout")}</span>
                    <input
                      type="number"
                      min={PROXY_MIN_RESPONSE_HEADER_TIMEOUT_SEC}
                      max={PROXY_MAX_RESPONSE_HEADER_TIMEOUT_SEC}
                      step={1}
                      value={advHeaderTimeout}
                      onChange={(e) => {
                        setAdvHeaderTimeout(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      className={inputClass}
                    />
                  </label>
                </div>
                <div className="px-5 py-3.5 border-b border-[var(--divider)] grid grid-cols-1 sm:grid-cols-3 gap-3 text-[12px] text-[var(--text-secondary)]">
                  <label className="block space-y-1">
                    <span>{t("settings.advProxyListen")}</span>
                    <input
                      value={advProxyListen}
                      onChange={(e) => {
                        setAdvProxyListen(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      placeholder="127.0.0.1:443"
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span>{t("settings.advProxyHttpListen")}</span>
                    <input
                      value={advProxyHttpListen}
                      onChange={(e) => {
                        setAdvProxyHttpListen(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      placeholder="127.0.0.1:80"
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)]"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span>{t("settings.advLoopbackIP")}</span>
                    <input
                      value={advLoopbackIP}
                      onChange={(e) => {
                        setAdvLoopbackIP(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      placeholder="127.0.0.1"
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)]"
                    />
                  </label>
                </div>
                <SettingRow
                  title={t("settings.advDnsServerTitle")}
                  description={t("settings.advDnsServerDesc")}
                >
                  <Switch
                    checked={advDnsEnabled}
                    label={t("settings.advDnsServerTitle")}
                    onChange={(v) => {
                      setAdvDnsEnabled(v);
                      setAdvDirty(true);
                      if (advError) setAdvError(null);
                    }}
                  />
                </SettingRow>
                <div className="px-5 py-3 bg-[var(--surface-subtle)] border-b border-[var(--divider)] space-y-2">
                  <label className="flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                    <span>{t("settings.advDnsServerListen")}</span>
                    <input
                      value={advDnsListen}
                      onChange={(e) => {
                        setAdvDnsListen(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      placeholder="127.0.0.1:53"
                      className="w-44 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)]"
                    />
                  </label>
                  {snapshot.dnsServer && (
                    <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)] tabular-nums select-text">
                      <Badge tone={snapshot.dnsServer.running ? "success" : "neutral"} dot>
                        {snapshot.dnsServer.running ? t("common.active") : t("common.off")}
                      </Badge>
                      <span className="font-mono">{snapshot.dnsServer.listen}</span>
                      <span>
                        {t("settings.advDnsServerStats", {
                          queries: snapshot.dnsServer.queries,
                          hits: snapshot.dnsServer.ruleHits,
                        })}
                      </span>
                      {snapshot.dnsServer.lastError && (
                        <span role="alert" className="text-[var(--danger)] break-words">
                          {snapshot.dnsServer.lastError}
                        </span>
                      )}
                    </div>
                  )}
                </div>

                <div className="px-5 py-3 bg-[var(--surface-subtle)] space-y-2.5">
                  {advError && (
                    <div
                      role="alert"
                      className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2 select-text"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span className="leading-snug break-words">{advError}</span>
                    </div>
                  )}
                  {advConflictFields.length > 0 && (
                    <div
                      role="alert"
                      className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span className="leading-snug break-words">
                        {t("settings.conflictWarning", {
                          fields: formatFieldList(advConflictFields, ADV_FIELD_LABELS),
                        })}
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2">
                    {advDirty && (
                      <>
                        <Badge tone="warn" className="nh-chip-in">
                          {t("settings.unsavedChanges")}
                        </Badge>
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={<Undo2 className="w-3.5 h-3.5" />}
                          disabled={savingAdv}
                          onClick={() => setAdvDirty(false)}
                        >
                          {t("common.discard")}
                        </Button>
                      </>
                    )}
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!advDirty}
                      loading={savingAdv}
                      onClick={async () => {
                        const validated = validateAdvancedSettingsDraft({
                          logMaxFileMBDraft: advLogMaxMB,
                          logMaxBackupsDraft: advLogBackups,
                          responseHeaderTimeoutSecDraft: advHeaderTimeout,
                          proxyListen: advProxyListen,
                          proxyHttpListen: advProxyHttpListen,
                          loopbackIP: advLoopbackIP,
                          dnsServerEnabled: advDnsEnabled,
                          dnsServerListen: advDnsListen,
                          customFeedUrlsText: advFeedUrlsText,
                        });
                        if (!validated.ok) {
                          setAdvError(t(validated.errorKey));
                          return;
                        }
                        setAdvError(null);
                        setSavingAdv(true);
                        try {
                          const result = await onSaveAdvanced({
                            baseVersion: advBaseVersion,
                            baseValues: advBaseValues,
                            draftValues: {
                              refreshOnStartup: advRefreshStartup,
                              refreshCloudflarePool: advRefreshCf,
                              customFeedUrls: validated.values.customFeedUrls,
                              preferFamily: advPreferFamily,
                              logMaxFileMB: validated.values.logMaxFileMB,
                              logMaxBackups: validated.values.logMaxBackups,
                              proxyListen: validated.values.proxyListen,
                              proxyHttpListen: validated.values.proxyHttpListen,
                              proxyResponseHeaderTimeoutSec:
                                validated.values.proxyResponseHeaderTimeoutSec,
                              loopbackIP: validated.values.loopbackIP,
                              dnsServerEnabled: advDnsEnabled,
                              dnsServerListen: validated.values.dnsServerListen,
                            },
                          });
                          if (result?.status === "conflict") {
                            setAdvBaseVersion(result.baseVersion);
                            setAdvBaseValues(result.baseValues);
                            setAdvRefreshStartup(result.mergedDraft.refreshOnStartup);
                            setAdvRefreshCf(result.mergedDraft.refreshCloudflarePool);
                            setAdvFeedUrlsText(result.mergedDraft.customFeedUrls.join("\n"));
                            setAdvPreferFamily(result.mergedDraft.preferFamily);
                            setAdvLogMaxMB(String(result.mergedDraft.logMaxFileMB));
                            setAdvLogBackups(String(result.mergedDraft.logMaxBackups));
                            setAdvProxyListen(result.mergedDraft.proxyListen);
                            setAdvProxyHttpListen(result.mergedDraft.proxyHttpListen);
                            setAdvHeaderTimeout(
                              String(result.mergedDraft.proxyResponseHeaderTimeoutSec),
                            );
                            setAdvLoopbackIP(result.mergedDraft.loopbackIP);
                            setAdvDnsEnabled(result.mergedDraft.dnsServerEnabled);
                            setAdvDnsListen(result.mergedDraft.dnsServerListen);
                            setAdvConflictFields(result.conflictingFields);
                            setAdvDirty(true);
                          } else if (result?.status === "saved") {
                            setAdvBaseVersion(result.version);
                            setAdvBaseValues(result.values);
                            setAdvProxyListen(result.values.proxyListen);
                            setAdvProxyHttpListen(result.values.proxyHttpListen);
                            setAdvLoopbackIP(result.values.loopbackIP);
                            setAdvConflictFields([]);
                            setAdvDirty(false);
                          } else {
                            setAdvConflictFields([]);
                            setAdvDirty(false);
                          }
                        } catch {
                          // retain dirty state
                        } finally {
                          setSavingAdv(false);
                        }
                      }}
                    >
                      {t("common.save")}
                    </Button>
                  </div>
                </div>
              </div>
            )}
          </Card>
        </section>
      )}

      {/* Software Updates */}
      <section className="space-y-2">
        <h2 className="px-1 text-[11.5px] font-semibold uppercase tracking-wider text-[var(--muted)]">
          {t("update.title")}
        </h2>
        <Card className="overflow-hidden">
          <SettingRow
            title={`NetworkHelper Desktop v${appVersion}`}
            description={
              updateInfo?.checkedAt
                ? `${t("update.lastChecked", { time: formatShortTime(updateInfo.checkedAt, locale) })} · ${
                    desktopPrefs.autoCheckUpdates
                      ? t("update.autoCheckHint")
                      : t("update.autoCheckPausedHint")
                  }`
                : desktopPrefs.autoCheckUpdates
                  ? t("update.autoCheckHint")
                  : t("update.autoCheckPausedHint")
            }
          >
            {updateChecking ? (
              <Badge tone="primary" dot pulse>
                {t("update.checking")}
              </Badge>
            ) : updateInfo?.updateAvailable ? (
              <Badge tone="primary" dot pulse>
                {t("update.availableBadge", { version: updateInfo.latestVersion })}
              </Badge>
            ) : updateInfo?.noReleaseYet ? (
              <Badge tone="neutral">{t("update.noReleaseYet")}</Badge>
            ) : updateInfo ? (
              <Badge tone="success">{t("update.upToDate")}</Badge>
            ) : null}
            <Button
              variant={updateInfo?.updateAvailable ? "secondary" : "primary"}
              size="sm"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              loading={updateChecking}
              disabled={updateInstalling}
              onClick={onCheckUpdates}
            >
              {t("update.checkForUpdates")}
            </Button>
            {updateInfo?.updateAvailable && (
              <Button
                variant="primary"
                size="sm"
                icon={
                  updateInstalling ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : (
                    <ArrowDownToLine className="w-3.5 h-3.5" />
                  )
                }
                disabled={updateChecking}
                onClick={onOpenUpdateDownload}
              >
                {t("update.downloadUpdate")}
              </Button>
            )}
          </SettingRow>

          <SettingRow title={t("update.autoInstallTitle")} description={t("update.autoInstallDesc")}>
            <Switch
              checked={autoInstallUpdates}
              label={t("update.autoInstallTitle")}
              onChange={onChangeAutoInstallUpdates}
            />
          </SettingRow>
        </Card>
      </section>

      {/* About */}
      <section className="space-y-2">
        <h2 className="px-1 text-[11.5px] font-semibold uppercase tracking-wider text-[var(--muted)]">
          {t("settings.sectionAbout")}
        </h2>
        <Card className="overflow-hidden">
          <div className="p-5 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="w-10 h-10 rounded-xl bg-[var(--primary)] text-[var(--primary-fg)] flex items-center justify-center shrink-0 transition-transform duration-300 ease-[cubic-bezier(0.34,1.56,0.64,1)] hover:scale-105 hover:rotate-3">
                <Zap className="w-5 h-5" strokeWidth={2.2} />
              </div>
              <div className="min-w-0">
                <div className="text-[14px] font-semibold text-[var(--text)]">
                  NetworkHelper Desktop
                </div>
                <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                  {t("settings.aboutDesc")}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Badge tone="neutral">
                {t("settings.versionLabel")} v{appVersion}
              </Badge>
              {snapshot.info?.version && (
                <Badge tone="neutral">
                  {t("settings.coreVersionLabel")} v{snapshot.info.version}
                </Badge>
              )}
              {snapshot.info?.mode && <Badge tone="neutral">{snapshot.info.mode}</Badge>}
              <Badge tone="primary">{t("settings.licenseLabel")}: MITNC-1.0</Badge>
              {onOpenSetupGuide && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Compass className="w-3.5 h-3.5" />}
                  onClick={onOpenSetupGuide}
                >
                  {t("settings.setupGuideBtn")}
                </Button>
              )}
            </div>
          </div>
          {(onExportBackup || onImportBackup) && (
            <div className="border-t border-[var(--divider)]">
              <SettingRow
                title={t("settings.backupRestoreTitle")}
                description={t("settings.backupRestoreDesc")}
              >
                {onExportBackup && (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<Download className="w-3.5 h-3.5" />}
                    loading={exportingBackup}
                    disabled={importingBackup}
                    onClick={async () => {
                      setExportingBackup(true);
                      try {
                        await onExportBackup();
                      } finally {
                        setExportingBackup(false);
                      }
                    }}
                  >
                    {t("settings.backupExport")}
                  </Button>
                )}
                {onImportBackup && (
                  <>
                    <input
                      ref={backupFileInputRef}
                      type="file"
                      accept=".json,application/json"
                      aria-label={t("settings.backupImport")}
                      onChange={(e) => void handleBackupFileSelected(e)}
                      className="hidden"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<Upload className="w-3.5 h-3.5" />}
                      loading={importingBackup}
                      disabled={exportingBackup}
                      onClick={() => backupFileInputRef.current?.click()}
                    >
                      {t("settings.backupImport")}
                    </Button>
                  </>
                )}
              </SettingRow>
            </div>
          )}
          {serviceStatus && (
            <div className="border-t border-[var(--divider)] bg-[var(--surface-subtle)] px-5 py-3 space-y-2.5">
              <button
                type="button"
                aria-expanded={enginePanelOpen}
                onClick={() => setEnginePanelOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
              >
                {enginePanelOpen ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
                {t("settings.enginePanelToggle")}
              </button>
              {enginePanelOpen && (
                <div className="space-y-2.5 select-text">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)] tabular-nums">
                      <Badge tone={serviceStatus.coreRunning ? "success" : "warn"} dot>
                        {serviceStatus.coreRunning
                          ? t("settings.engineStatusRunning")
                          : t("settings.engineStatusStopped")}
                      </Badge>
                      <span className="font-mono">
                        {t("settings.enginePid", { pid: serviceStatus.pid })}
                      </span>
                      {typeof serviceStatus.corePid === "number" && (
                        <span className="font-mono">
                          {t("settings.engineCorePid", { pid: serviceStatus.corePid })}
                        </span>
                      )}
                      <span>
                        {t("settings.engineRestarts", { count: serviceStatus.restartCount })}
                      </span>
                    </div>
                    {onRestartCore && (
                      <Button
                        variant="secondary"
                        size="sm"
                        icon={<RotateCw className="w-3.5 h-3.5" />}
                        loading={restartingCore}
                        onClick={async () => {
                          setRestartingCore(true);
                          try {
                            await onRestartCore();
                          } catch {
                            // error toast already shown by controller
                          } finally {
                            setRestartingCore(false);
                          }
                        }}
                      >
                        {t("settings.engineRestartCore")}
                      </Button>
                    )}
                  </div>
                  {serviceStatus.lastError && (
                    <div
                      role="alert"
                      className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span className="leading-snug break-words">{serviceStatus.lastError}</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
          {snapshot.info?.paths && (
            <div className="border-t border-[var(--divider)] bg-[var(--surface-subtle)] px-5 py-3 space-y-2">
              <button
                type="button"
                aria-expanded={aboutPathsOpen}
                onClick={() => setAboutPathsOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
              >
                {aboutPathsOpen ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
                {t("settings.aboutPathsToggle")}
              </button>
              {aboutPathsOpen && (
                <div className="space-y-1.5 text-[11.5px] select-text">
                  {(
                    [
                      ["Data", snapshot.info.paths.dataDir],
                      ["Config", snapshot.info.paths.configFile],
                      ["Rules", snapshot.info.paths.rulesFile],
                      ["State", snapshot.info.paths.stateFile],
                      ["CA", snapshot.info.paths.caDir],
                      ["Hosts", snapshot.info.paths.hostsFile],
                      ["IPC", snapshot.info.paths.ipcAddress],
                    ] as const
                  )
                    .filter(([, val]) => Boolean(val))
                    .map(([label, val]) => (
                      <div
                        key={label}
                        className="flex items-center justify-between gap-2 px-2.5 py-1 rounded bg-[var(--bg)] border border-[var(--divider)]"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <span className="text-[var(--muted)] w-12 shrink-0">{label}</span>
                          <span className="font-mono text-[11px] text-[var(--text)] truncate" title={val}>
                            {val}
                          </span>
                        </div>
                        <CopyButton
                          text={val!}
                          label={t("common.copy")}
                          copiedLabel={t("common.copied")}
                        />
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}
        </Card>
      </section>
    </PageShell>
  );
}
