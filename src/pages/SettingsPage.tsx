import { useEffect, useState } from "react";
import { AlertTriangle, ArrowDownToLine, Loader2, Play, RefreshCw, Zap } from "lucide-react";
import type {
  AccentPreset,
  CoreSnapshot,
  ThemePreference,
  UpdateCheckResult,
} from "../types/api";
import { SUPPORTED_LOCALES, useI18n, type LocaleCode, type TranslationKey } from "../i18n";
import { Badge, Button, Card, SegmentedControl, SettingRow, Switch } from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import { formatShortTime, formatThroughput, parseClampedInt } from "../utils/validation";

interface SettingsPageProps {
  snapshot: CoreSnapshot;
  jobBusy?: boolean;
  themePref: ThemePreference;
  onChangeTheme: (pref: ThemePreference) => void;
  accent: AccentPreset;
  onChangeAccent: (accent: AccentPreset) => void;
  locale: LocaleCode;
  onChangeLocale: (locale: LocaleCode) => Promise<void>;
  onSaveScheduler: (enabled: boolean, refreshIntervalSec: number, healthCheckSec: number) => Promise<void>;
  onSaveSpeedTest: (enabled: boolean, intervalSec: number, applyOnSuccess: boolean) => Promise<void>;
  onRunSpeedTestNow: () => Promise<void>;
  onSaveIpUpdate: (
    enabled: boolean,
    intervalSec: number,
    probeOnUpdate: boolean,
    applyOnUpdate: boolean,
  ) => Promise<void>;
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

  // Independent state & dirty flags for Scheduler, Scheduled Speed Test, and IP Auto-Update
  // (string drafts prevent snapping mid-edit)
  const [schedRunning, setSchedRunning] = useState(snapshot.scheduler.running);
  const [schedIntervalDraft, setSchedIntervalDraft] = useState(
    String(snapshot.scheduler.refreshIntervalSec),
  );
  const [schedHealthDraft, setSchedHealthDraft] = useState(
    String(snapshot.scheduler.healthCheckSec),
  );
  const [schedDirty, setSchedDirty] = useState(false);
  const [savingSched, setSavingSched] = useState(false);

  const speedCfg = snapshot.speedTestSchedule;
  const [speedEnabled, setSpeedEnabled] = useState(Boolean(speedCfg?.running || speedCfg?.enabled));
  const [speedIntervalDraft, setSpeedIntervalDraft] = useState(String(speedCfg?.intervalSec ?? 3600));
  const [speedApply, setSpeedApply] = useState(Boolean(speedCfg?.applyOnSuccess ?? false));
  const [speedDirty, setSpeedDirty] = useState(false);
  const [savingSpeed, setSavingSpeed] = useState(false);
  const [runningSpeed, setRunningSpeed] = useState(false);

  const ipCfg = snapshot.ipAutoUpdate;
  const [ipEnabled, setIpEnabled] = useState(Boolean(ipCfg?.running || ipCfg?.enabled));
  const [ipIntervalDraft, setIpIntervalDraft] = useState(String(ipCfg?.intervalSec ?? 3600));
  const [ipProbe, setIpProbe] = useState(Boolean(ipCfg?.probeOnUpdate ?? true));
  const [ipApply, setIpApply] = useState(Boolean(ipCfg?.applyOnUpdate ?? false));
  const [ipDirty, setIpDirty] = useState(false);
  const [savingIp, setSavingIp] = useState(false);
  const [runningIp, setRunningIp] = useState(false);

  useEffect(() => {
    if (!schedDirty) {
      setSchedRunning(snapshot.scheduler.running);
      setSchedIntervalDraft(String(snapshot.scheduler.refreshIntervalSec));
      setSchedHealthDraft(String(snapshot.scheduler.healthCheckSec));
    }
  }, [
    schedDirty,
    snapshot.scheduler.running,
    snapshot.scheduler.refreshIntervalSec,
    snapshot.scheduler.healthCheckSec,
  ]);

  useEffect(() => {
    if (!speedDirty && speedCfg) {
      setSpeedEnabled(Boolean(speedCfg.running || speedCfg.enabled));
      setSpeedIntervalDraft(String(speedCfg.intervalSec ?? 3600));
      setSpeedApply(Boolean(speedCfg.applyOnSuccess));
    }
  }, [
    speedDirty,
    speedCfg?.running,
    speedCfg?.enabled,
    speedCfg?.intervalSec,
    speedCfg?.applyOnSuccess,
  ]);

  useEffect(() => {
    if (!ipDirty && ipCfg) {
      setIpEnabled(Boolean(ipCfg.running || ipCfg.enabled));
      setIpIntervalDraft(String(ipCfg.intervalSec));
      setIpProbe(Boolean(ipCfg.probeOnUpdate));
      setIpApply(Boolean(ipCfg.applyOnUpdate));
    }
  }, [
    ipDirty,
    ipCfg?.running,
    ipCfg?.enabled,
    ipCfg?.intervalSec,
    ipCfg?.probeOnUpdate,
    ipCfg?.applyOnUpdate,
  ]);

  const speedLastRun = formatShortTime(speedCfg?.lastRunAt);
  const speedNextRun = formatShortTime(speedCfg?.nextRunAt);
  const hasSpeedMetrics =
    (typeof speedCfg?.lastAvgKBps === "number" && speedCfg.lastAvgKBps > 0) ||
    (typeof speedCfg?.lastMaxKBps === "number" && speedCfg.lastMaxKBps > 0);
  const showSpeedStatus = Boolean(
    speedCfg && (speedCfg.runCount > 0 || speedCfg.running || speedCfg.lastError),
  );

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
            <Switch
              checked={schedRunning}
              label={t("settings.schedTitle")}
              onChange={(v) => {
                setSchedRunning(v);
                setSchedDirty(true);
              }}
            />
          </SettingRow>

          <div className="px-5 py-3.5 bg-[var(--surface-subtle)] flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-4">
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.schedInterval")}</span>
                <input
                  type="number"
                  min={60}
                  max={86400}
                  value={schedIntervalDraft}
                  onChange={(e) => {
                    setSchedIntervalDraft(e.target.value);
                    setSchedDirty(true);
                  }}
                  className={inputClass}
                />
              </label>
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.schedHealthInterval")}</span>
                <input
                  type="number"
                  min={30}
                  max={86400}
                  value={schedHealthDraft}
                  onChange={(e) => {
                    setSchedHealthDraft(e.target.value);
                    setSchedDirty(true);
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
                  const nextInterval = parseClampedInt(
                    schedIntervalDraft,
                    60,
                    86400,
                    snapshot.scheduler.refreshIntervalSec,
                  );
                  const nextHealth = parseClampedInt(
                    schedHealthDraft,
                    30,
                    86400,
                    snapshot.scheduler.healthCheckSec,
                  );
                  setSchedIntervalDraft(String(nextInterval));
                  setSchedHealthDraft(String(nextHealth));
                  setSavingSched(true);
                  try {
                    await onSaveScheduler(schedRunning, nextInterval, nextHealth);
                    setSchedDirty(false);
                  } catch {
                    // retain dirty flag on save failure
                  } finally {
                    setSavingSched(false);
                  }
                }}
              >
                {t("common.save")}
              </Button>
            </div>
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
              }}
            />
          </SettingRow>

          <div className="px-5 py-3.5 bg-[var(--surface-subtle)] space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.speedTestInterval")}</span>
                <input
                  type="number"
                  min={60}
                  max={86400}
                  value={speedIntervalDraft}
                  onChange={(e) => {
                    setSpeedIntervalDraft(e.target.value);
                    setSpeedDirty(true);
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
                  const nextSpeedInterval = parseClampedInt(
                    speedIntervalDraft,
                    60,
                    86400,
                    speedCfg?.intervalSec ?? 3600,
                  );
                  setSpeedIntervalDraft(String(nextSpeedInterval));
                  setSavingSpeed(true);
                  try {
                    await onSaveSpeedTest(speedEnabled, nextSpeedInterval, speedApply);
                    setSpeedDirty(false);
                  } catch {
                    // retain dirty flag on save failure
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
              }}
            />
          </SettingRow>

          <div className="px-5 py-3.5 bg-[var(--surface-subtle)] space-y-3">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2.5">
              <label className="flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                <span>{t("settings.ipUpdateInterval")}</span>
                <input
                  type="number"
                  min={300}
                  max={86400}
                  value={ipIntervalDraft}
                  onChange={(e) => {
                    setIpIntervalDraft(e.target.value);
                    setIpDirty(true);
                  }}
                  className={inputClass}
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
                  }}
                />
              </div>
            </div>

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
                  const nextIpInterval = parseClampedInt(
                    ipIntervalDraft,
                    300,
                    86400,
                    ipCfg?.intervalSec ?? 3600,
                  );
                  setIpIntervalDraft(String(nextIpInterval));
                  setSavingIp(true);
                  try {
                    await onSaveIpUpdate(ipEnabled, nextIpInterval, ipProbe, ipApply);
                    setIpDirty(false);
                  } catch {
                    // retain dirty flag on save failure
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
