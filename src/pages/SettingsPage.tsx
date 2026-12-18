import { useEffect, useState } from "react";
import { AlertTriangle, ArrowDownToLine, Loader2, Play, RefreshCw, Square, Zap } from "lucide-react";
import type {
  AccentPreset,
  CoreSnapshot,
  ThemePreference,
  UpdateCheckResult,
} from "../types/api";
import { SUPPORTED_LOCALES, useI18n, type LocaleCode, type TranslationKey } from "../i18n";
import { Badge, Button, Card, SegmentedControl, SettingRow, Switch } from "../components/ui";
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
  SCHEDULER_MAX_INTERVAL_SEC,
  SPEED_TEST_MAX_INTERVAL_SEC,
  SPEED_TEST_MIN_INTERVAL_SEC,
  validateIpAutoUpdateDraft,
  validateSchedulerDraft,
  validateSpeedTestDraft,
} from "../utils/validation";
import {
  extractIpAutoUpdateSettings,
  extractSchedulerSettings,
  extractSpeedTestSettings,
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
  onRunSpeedTestNow: () => Promise<void>;
  onSaveIpUpdate: (
    submission: ConfigGroupSubmission<IpAutoUpdateSettingsValues>,
  ) => Promise<ConfigSaveResult<IpAutoUpdateSettingsValues> | void>;
  onRunIpUpdateNow: () => Promise<void>;
  appVersion: string;
  updateChecking: boolean;
  updateInstalling: boolean;
  updateInfo: UpdateCheckResult | null;
  autoInstallUpdates: boolean;
  onChangeAutoInstallUpdates: (enabled: boolean) => void;
  onCheckUpdates: () => void;
  onOpenUpdateDownload: () => void;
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
  onRunSpeedTestNow,
  onSaveIpUpdate,
  onRunIpUpdateNow,
  appVersion,
  updateChecking,
  updateInstalling,
  updateInfo,
  autoInstallUpdates,
  onChangeAutoInstallUpdates,
  onCheckUpdates,
  onOpenUpdateDownload,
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
  const [runningIp, setRunningIp] = useState(false);
  const [ipError, setIpError] = useState<string | null>(null);
  const [ipConflictFields, setIpConflictFields] = useState<(keyof IpAutoUpdateSettingsValues)[]>(
    [],
  );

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

  const currentSavedSched = extractSchedulerSettings(snapshot);
  const hasSchedRuntimeOverride =
    snapshot.scheduler.running &&
    (snapshot.scheduler.refreshIntervalSec !== currentSavedSched.refreshIntervalSec ||
      snapshot.scheduler.healthCheckSec !== currentSavedSched.healthCheckSec);

  const speedLastRun = formatShortTime(speedCfg?.lastRunAt);
  const speedNextRun = formatShortTime(speedCfg?.nextRunAt);
  const hasSpeedMetrics =
    (typeof speedCfg?.lastAvgKBps === "number" && speedCfg.lastAvgKBps > 0) ||
    (typeof speedCfg?.lastMaxKBps === "number" && speedCfg.lastMaxKBps > 0);
  const showSpeedStatus = Boolean(
    speedCfg && (speedCfg.runCount > 0 || speedCfg.running || speedCfg.lastError),
  );

  const formatFieldList = <T extends object>(
    fields: (keyof T)[],
    labelMap: Record<keyof T, TranslationKey>,
  ) => fields.map((field) => t(labelMap[field])).join(", ");

  const inputClass =
    "w-24 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] tabular-nums text-right";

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
                label={t("settings.schedTitle")}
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
                  <Badge tone="warn" className="nh-chip-in">
                    {t("settings.unsavedChanges")}
                  </Badge>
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

            {schedError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{schedError}</span>
              </div>
            )}

            {schedConflictFields.length > 0 && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2"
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
                    className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2"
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
                className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{speedError}</span>
              </div>
            )}

            {speedConflictFields.length > 0 && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2"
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
                <Badge tone="warn" className="nh-chip-in">
                  {t("settings.unsavedChanges")}
                </Badge>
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

            {ipError && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{ipError}</span>
              </div>
            )}

            {ipConflictFields.length > 0 && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2"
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
                <Badge tone="warn" className="nh-chip-in">
                  {t("settings.unsavedChanges")}
                </Badge>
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
                ? `${t("update.lastChecked", { time: formatShortTime(updateInfo.checkedAt) })} · ${t("update.autoCheckHint")}`
                : t("update.autoCheckHint")
            }
          >
            {updateChecking ? (
              <Badge tone="primary" dot pulse>
                {t("update.checking")}
              </Badge>
            ) : updateInfo?.updateAvailable ? (
              <Badge tone="danger" dot pulse>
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
                variant="danger"
                size="sm"
                className="!bg-[var(--danger)] !text-white hover:brightness-110"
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
        <Card className="p-5 flex flex-wrap items-center justify-between gap-4">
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
          <div className="flex items-center gap-2 shrink-0">
            <Badge tone="neutral">
              {t("settings.versionLabel")} v{appVersion}
            </Badge>
            <Badge tone="primary">{t("settings.licenseLabel")}: GPLv3</Badge>
          </div>
        </Card>
      </section>
    </PageShell>
  );
}
