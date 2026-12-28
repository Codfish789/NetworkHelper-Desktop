import { useEffect, useRef, useState, type ChangeEvent } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  Bell,
  ChevronDown,
  ChevronRight,
  Compass,
  Download,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Send,
  Square,
  Trash2,
  Undo2,
  Upload,
  Zap,
} from "lucide-react";
import {
  DEFAULT_DESKTOP_PREFERENCES,
  type AccentPreset,
  type AlertsPatch,
  type AlertTestResponse,
  type CoreSnapshot,
  type CoreUpdateCheckResult,
  type CoreUpgradeResult,
  type DesktopLogLevel,
  type DesktopPreferences,
  type EngineServiceStatus,
  type NetworkInterfaceInfo,
  type NetworkInterfacesResponse,
  type PreferFamily,
  type ResolverConfig,
  type SystemDNSResult,
  type ThemePreference,
  type UpdateCheckResult,
} from "../types/api";
import { SUPPORTED_LOCALES, useI18n, type LocaleCode, type TranslationKey } from "../i18n";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  CopyButton,
  SegmentedControl,
  SettingRow,
  Switch,
} from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import {
  ALERT_MAX_COOLDOWN_SEC,
  ALERT_MIN_COOLDOWN_SEC,
  formatShortTime,
  formatThroughput,
  IP_UPDATE_MAX_ATTEMPTS,
  IP_UPDATE_MAX_BACKOFF_SEC,
  IP_UPDATE_MAX_INTERVAL_SEC,
  IP_UPDATE_MIN_ATTEMPTS,
  IP_UPDATE_MIN_BACKOFF_SEC,
  IP_UPDATE_MIN_INTERVAL_SEC,
  isValidAlertUrl,
  isValidResolverEntry,
  isValidRuleDomain,
  splitDomainInput,
  isValidSystemDnsListen,
  LOG_MAX_BACKUPS,
  LOG_MAX_FILE_MB,
  LOG_MIN_BACKUPS,
  LOG_MIN_FILE_MB,
  normalizeRuleDomainInput,
  parseStrictInteger,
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
  reconcileConfigConflict,
  extractAdvancedSettings,
  extractAlertsSettings,
  extractIpAutoUpdateSettings,
  extractProbeTuningSettings,
  extractResolversSettings,
  extractSchedulerSettings,
  extractSpeedTestSettings,
  type AdvancedSettingsValues,
  type AlertsSettingsValues,
  type ConfigGroupSubmission,
  type ConfigSaveResult,
  type IpAutoUpdateSettingsValues,
  type ProbeTuningSettingsValues,
  type ResolversSettingsValues,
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
  onSaveResolvers?: (
    values: ResolversSettingsValues, changes: Partial<ResolversSettingsValues>, version: number,
  ) => Promise<void>;
  onSaveProbeTuning?: (
    values: ProbeTuningSettingsValues, changes: Partial<ProbeTuningSettingsValues>, version: number,
  ) => Promise<void>;
  onSaveAlerts?: (patch: AlertsPatch, version: number) => Promise<void>;
  onTestAlert?: () => Promise<AlertTestResponse | undefined>;
  desktopPrefs?: DesktopPreferences;
  onChangeDesktopPrefs?: (next: DesktopPreferences) => Promise<void>;
  onChangeDesktopLogLevel?: (level: DesktopLogLevel) => Promise<void>;
  appVersion: string;
  updateChecking: boolean;
  updateInstalling: boolean;
  updateInfo: UpdateCheckResult | null;
  coreUpdateChecking?: boolean;
  coreUpdateInfo?: CoreUpdateCheckResult | null;
  coreUpdateInstalling?: boolean;
  coreUpgradeResult?: CoreUpgradeResult | null;
  onCheckCoreUpdate?: () => Promise<void>;
  onInstallCoreUpdate?: (expectedVersion?: string) => Promise<void>;
  onApplySystemDns?: () => Promise<SystemDNSResult | undefined>;
  onRestoreSystemDns?: () => Promise<SystemDNSResult | undefined>;
  onFetchNetworkInterfaces?: () => Promise<NetworkInterfacesResponse | undefined>;
  autoInstallUpdates: boolean;
  onChangeAutoInstallUpdates: (enabled: boolean) => void;
  onCheckUpdates: () => void;
  onOpenUpdateDownload: () => void;
  serviceStatus?: EngineServiceStatus | null;
  onRestartCore?: () => Promise<void>;
  onExportBackup?: () => Promise<void>;
  onImportBackup?: (file: File) => Promise<void>;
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
  outboundInterface: "settings.advOutboundInterface",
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
  dnsAutoConfigureSystemDns: "settings.advDnsAutoSystemTitle",
  dnsAllowPrivateForward: "settings.advDnsAllowPrivateTitle",
  dnsPrivateDomains: "settings.advDnsPrivateDomains",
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
  onSaveResolvers,
  onSaveProbeTuning,
  onSaveAlerts,
  onTestAlert,
  desktopPrefs = DEFAULT_DESKTOP_PREFERENCES,
  onChangeDesktopPrefs,
  onChangeDesktopLogLevel,
  appVersion,
  updateChecking,
  updateInstalling,
  updateInfo,
  coreUpdateChecking = false,
  coreUpdateInfo = null,
  coreUpdateInstalling = false,
  coreUpgradeResult = null,
  onCheckCoreUpdate,
  onInstallCoreUpdate,
  onApplySystemDns,
  onRestoreSystemDns,
  onFetchNetworkInterfaces,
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
  const schedInstance = useRef(snapshot.info.instanceId);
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
  const speedInstance = useRef(snapshot.info.instanceId);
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

  const ipInstance = useRef(snapshot.info.instanceId);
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
  const [resolversOpen, setResolversOpen] = useState(false);
  const [probeTuningOpen, setProbeTuningOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [aboutPathsOpen, setAboutPathsOpen] = useState(false);

  // Upstream DNS Resolvers draft state
  // Use the snapshot that populated each editor. Incoming snapshots are
  // compared on save, never paired with unchanged fields from a stale draft.
  const resolverBase = useRef(snapshot);
  const probeBase = useRef(snapshot);
  const alertsBase = useRef(snapshot);
  const reviewEdit = <T extends object,>(
    base: CoreSnapshot,
    draft: T,
    extract: (source: CoreSnapshot) => T,
    report: (message: string) => void,
  ) => {
    if (base.info.instanceId !== snapshot.info.instanceId || base.configVersion > snapshot.configVersion) {
      report(t("rules.instanceChanged"));
      return null;
    }
    const result = reconcileConfigConflict(extract(base), draft, extract(snapshot));
    if (result.kind === "conflict") {
      report(t("settings.staleDraft", { fields: result.conflictingFields.join(", ") }));
      return null;
    }
    return result;
  };

  const [resolversDraft, setResolversDraft] = useState<ResolverConfig[]>(
    () => extractResolversSettings(snapshot).resolvers,
  );
  const [fallbackSystemDraft, setFallbackSystemDraft] = useState<boolean>(
    () => extractResolversSettings(snapshot).fallbackToSystem,
  );
  const [newResolverType, setNewResolverType] = useState<"doh" | "dot" | "udp">("doh");
  const [newResolverName, setNewResolverName] = useState("");
  const [newResolverAddress, setNewResolverAddress] = useState("");
  const [newResolverServerName, setNewResolverServerName] = useState("");
  const [resolversDirty, setResolversDirty] = useState(false);
  const [savingResolvers, setSavingResolvers] = useState(false);
  const [resolversError, setResolversError] = useState<string | null>(null);

  // Probe & Scoring Tuning draft state
  const initProbeTuning = extractProbeTuningSettings(snapshot);
  const [ptTimeoutMs, setPtTimeoutMs] = useState(() => String(initProbeTuning.timeoutMs));
  const [ptConcurrency, setPtConcurrency] = useState(() => String(initProbeTuning.concurrency));
  const [ptSamples, setPtSamples] = useState(() => String(initProbeTuning.samples));
  const [ptRounds, setPtRounds] = useState(() => String(initProbeTuning.rounds));
  const [ptIcmp, setPtIcmp] = useState(() => initProbeTuning.icmp);
  const [ptTlsCheck, setPtTlsCheck] = useState(() => initProbeTuning.tlsCheck);
  const [ptLatencyWeight, setPtLatencyWeight] = useState(() => String(initProbeTuning.latencyWeight));
  const [ptSpeedWeight, setPtSpeedWeight] = useState(() => String(initProbeTuning.speedWeight));
  const [ptDualStack, setPtDualStack] = useState(() => initProbeTuning.dualStackLoopback);
  const [ptAllowAll, setPtAllowAll] = useState(() => initProbeTuning.proxyAllowAll);
  const [ptAllowedDomainsText, setPtAllowedDomainsText] = useState(() =>
    initProbeTuning.proxyAllowedDomains.join("\n"),
  );
  const [probeTuningDirty, setProbeTuningDirty] = useState(false);
  const [savingProbeTuning, setSavingProbeTuning] = useState(false);
  const [probeTuningError, setProbeTuningError] = useState<string | null>(null);

  // Alerts & Notifications draft state
  const initAlerts = extractAlertsSettings(snapshot);
  const [alertsEnabled, setAlertsEnabled] = useState(() => initAlerts.enabled);
  const [alertsProvider, setAlertsProvider] = useState<AlertsSettingsValues["provider"]>(
    () => initAlerts.provider,
  );
  const [alertsUrl, setAlertsUrl] = useState(() => initAlerts.url);
  const [alertsTokenDraft, setAlertsTokenDraft] = useState("");
  const [alertsClearToken, setAlertsClearToken] = useState(false);
  const [alertsChatId, setAlertsChatId] = useState(() => initAlerts.chatId);
  const [alertsEvents, setAlertsEvents] = useState<string[]>(() => initAlerts.events);
  const [alertsCooldownDraft, setAlertsCooldownDraft] = useState(() =>
    String(initAlerts.cooldownSec),
  );
  const [alertsDirty, setAlertsDirty] = useState(false);
  const [savingAlerts, setSavingAlerts] = useState(false);
  const [testingAlert, setTestingAlert] = useState(false);
  const [alertsError, setAlertsError] = useState<string | null>(null);
  const [enginePanelOpen, setEnginePanelOpen] = useState(false);
  const [restartingCore, setRestartingCore] = useState(false);
  const [savingPrefs, setSavingPrefs] = useState(false);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [importingBackup, setImportingBackup] = useState(false);
  const backupFileInputRef = useRef<HTMLInputElement>(null);
  const advInstance = useRef(snapshot.info.instanceId);
  const [advBaseVersion, setAdvBaseVersion] = useState(snapshot.configVersion);
  const [advBaseValues, setAdvBaseValues] = useState<AdvancedSettingsValues>(() =>
    extractAdvancedSettings(snapshot),
  );
  const [advOutboundInterface, setAdvOutboundInterface] = useState(
    () => advBaseValues.outboundInterface,
  );
  const [networkIfaces, setNetworkIfaces] = useState<NetworkInterfaceInfo[]>([]);
  const [loadingIfaces, setLoadingIfaces] = useState(false);
  const [ifacesLoaded, setIfacesLoaded] = useState(false);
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
  const [advDnsAutoSystem, setAdvDnsAutoSystem] = useState(
    () => advBaseValues.dnsAutoConfigureSystemDns,
  );
  const [advDnsAllowPrivate, setAdvDnsAllowPrivate] = useState(
    () => advBaseValues.dnsAllowPrivateForward,
  );
  const [advDnsPrivateDomainsText, setAdvDnsPrivateDomainsText] = useState(() =>
    advBaseValues.dnsPrivateDomains.join("\n"),
  );
  const [applyingSystemDns, setApplyingSystemDns] = useState(false);
  const [restoringSystemDns, setRestoringSystemDns] = useState(false);
  const [advDirty, setAdvDirty] = useState(false);
  const [savingAdv, setSavingAdv] = useState(false);
  const [advError, setAdvError] = useState<string | null>(null);
  const [advConflictFields, setAdvConflictFields] = useState<(keyof AdvancedSettingsValues)[]>([]);

  useEffect(() => {
    if (!schedDirty) {
      const next = extractSchedulerSettings(snapshot);
      schedInstance.current = snapshot.info.instanceId;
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
      speedInstance.current = snapshot.info.instanceId;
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
      ipInstance.current = snapshot.info.instanceId;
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
      advInstance.current = snapshot.info.instanceId;
      setAdvBaseVersion(snapshot.configVersion);
      setAdvBaseValues(next);
      setAdvOutboundInterface(next.outboundInterface);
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
      setAdvDnsAutoSystem(next.dnsAutoConfigureSystemDns);
      setAdvDnsAllowPrivate(next.dnsAllowPrivateForward);
      setAdvDnsPrivateDomainsText(next.dnsPrivateDomains.join("\n"));
      setAdvError(null);
      setAdvConflictFields([]);
    }
  }, [advDirty, snapshot]);

  useEffect(() => {
    if (!resolversDirty) {
      resolverBase.current = snapshot;
      const next = extractResolversSettings(snapshot);
      setResolversDraft(next.resolvers);
      setFallbackSystemDraft(next.fallbackToSystem);
      setResolversError(null);
    }
  }, [resolversDirty, snapshot]);

  useEffect(() => {
    if (!probeTuningDirty) {
      probeBase.current = snapshot;
      const next = extractProbeTuningSettings(snapshot);
      setPtTimeoutMs(String(next.timeoutMs));
      setPtConcurrency(String(next.concurrency));
      setPtSamples(String(next.samples));
      setPtRounds(String(next.rounds));
      setPtIcmp(next.icmp);
      setPtTlsCheck(next.tlsCheck);
      setPtLatencyWeight(String(next.latencyWeight));
      setPtSpeedWeight(String(next.speedWeight));
      setPtDualStack(next.dualStackLoopback);
      setPtAllowAll(next.proxyAllowAll);
      setPtAllowedDomainsText(next.proxyAllowedDomains.join("\n"));
      setProbeTuningError(null);
    }
  }, [probeTuningDirty, snapshot]);

  useEffect(() => {
    if (!alertsDirty) {
      alertsBase.current = snapshot;
      const next = extractAlertsSettings(snapshot);
      setAlertsEnabled(next.enabled);
      setAlertsProvider(next.provider);
      setAlertsUrl(next.url);
      setAlertsTokenDraft("");
      setAlertsClearToken(false);
      setAlertsChatId(next.chatId);
      setAlertsEvents(next.events);
      setAlertsCooldownDraft(String(next.cooldownSec));
      setAlertsError(null);
    }
  }, [alertsDirty, snapshot]);

  useEffect(() => {
    if (!advancedOpen || !onFetchNetworkInterfaces || ifacesLoaded) return;
    let cancelled = false;
    setLoadingIfaces(true);
    void onFetchNetworkInterfaces()
      .then((res) => {
        if (!cancelled) {
          if (res?.interfaces) setNetworkIfaces(res.interfaces);
          setIfacesLoaded(true);
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingIfaces(false);
      });
    return () => {
      cancelled = true;
    };
  }, [advancedOpen, ifacesLoaded, onFetchNetworkInterfaces]);

  const anyDirty =
    schedDirty || speedDirty || ipDirty || advDirty || resolversDirty || probeTuningDirty || alertsDirty;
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
      await onImportBackup(file);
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
                        baseInstanceId: schedInstance.current,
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
                      baseInstanceId: speedInstance.current,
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
                      baseInstanceId: ipInstance.current,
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

      {/* Collapsible Upstream DNS Resolvers */}
      {onSaveResolvers && (
        <section className="space-y-2">
          <Card className="overflow-hidden">
            <button
              type="button"
              aria-expanded={resolversOpen}
              onClick={() => setResolversOpen((v) => !v)}
              className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
            >
              <div>
                <div className="text-[13px] font-semibold text-[var(--text)]">
                  {t("settings.sectionResolvers")}
                </div>
                <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                  {t("settings.sectionResolversDesc")}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Badge tone="neutral" className="tabular-nums">
                  {t("settings.resolversBadge", {
                    count: resolversDraft.filter((r) => r.enabled !== false).length,
                  })}
                </Badge>
                {resolversOpen ? (
                  <ChevronDown className="w-4 h-4 text-[var(--muted)] shrink-0" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-[var(--muted)] shrink-0" />
                )}
              </div>
            </button>

            {resolversOpen && (
              <div className="border-t border-[var(--divider)]">
                <SettingRow
                  title={t("settings.resolversFallback")}
                  description={t("settings.resolversFallbackDesc")}
                >
                  <Switch
                    checked={fallbackSystemDraft}
                    label={t("settings.resolversFallback")}
                    onChange={(v) => {
                      setFallbackSystemDraft(v);
                      setResolversDirty(true);
                      if (resolversError) setResolversError(null);
                    }}
                  />
                </SettingRow>

                <div className="px-5 py-3.5 space-y-2.5 border-b border-[var(--divider)]">
                  {resolversDraft.length === 0 ? (
                    <p className="text-[12px] text-[var(--muted)]">{t("settings.resolverEmpty")}</p>
                  ) : (
                    <div className="divide-y divide-[var(--divider)] rounded-lg border border-[var(--divider)] bg-[var(--bg)]">
                      {resolversDraft.map((res, idx) => (
                        <div
                          key={`${res.type}-${res.address}-${idx}`}
                          className="px-3 py-2 flex items-center justify-between gap-2 text-[12px]"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <Badge tone="neutral" className="uppercase !text-[10px]">
                                {res.type}
                              </Badge>
                              <span className="font-medium text-[var(--text)] truncate">
                                {res.name || res.address}
                              </span>
                            </div>
                            <div className="font-mono text-[11px] text-[var(--muted)] truncate mt-0.5">
                              {res.address}
                              {res.serverName ? ` (SNI: ${res.serverName})` : ""}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <Switch
                              checked={res.enabled !== false}
                              label={res.name || res.address}
                              onChange={(checked) => {
                                setResolversDraft((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, enabled: checked } : item,
                                  ),
                                );
                                setResolversDirty(true);
                                if (resolversError) setResolversError(null);
                              }}
                            />
                            <button
                              type="button"
                              aria-label={`${t("common.delete")} ${res.name || res.address}`}
                              onClick={() => {
                                setResolversDraft((prev) => prev.filter((_, i) => i !== idx));
                                setResolversDirty(true);
                                if (resolversError) setResolversError(null);
                              }}
                              className="p-1 rounded text-[var(--muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Add Resolver Row */}
                  <div className="pt-1 space-y-2">
                    <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                      <select
                        aria-label={t("settings.resolverType")}
                        value={newResolverType}
                        onChange={(e) => {
                          setNewResolverType(e.target.value as "doh" | "dot" | "udp");
                          if (resolversError) setResolversError(null);
                        }}
                        className="sm:col-span-2 px-2 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] cursor-pointer"
                      >
                        <option value="doh">DoH</option>
                        <option value="dot">DoT</option>
                        <option value="udp">UDP</option>
                      </select>
                      <input
                        aria-label={t("settings.resolverName")}
                        value={newResolverName}
                        onChange={(e) => setNewResolverName(e.target.value)}
                        placeholder={t("settings.resolverName")}
                        className="sm:col-span-3 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                      />
                      <input
                        aria-label={t("settings.resolverAddress")}
                        value={newResolverAddress}
                        onChange={(e) => {
                          setNewResolverAddress(e.target.value);
                          if (resolversError) setResolversError(null);
                        }}
                        placeholder={
                          newResolverType === "doh"
                            ? "https://1.1.1.1/dns-query"
                            : newResolverType === "dot"
                              ? "1.1.1.1:853"
                              : "8.8.8.8:53"
                        }
                        className="sm:col-span-5 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                      />
                      <Button
                        variant="secondary"
                        size="sm"
                        className="sm:col-span-2"
                        icon={<Plus className="w-3.5 h-3.5" />}
                        disabled={!newResolverAddress.trim()}
                        onClick={() => {
                          const cand: ResolverConfig = {
                            type: newResolverType,
                            address: newResolverAddress.trim(),
                            name: newResolverName.trim() || undefined,
                            serverName:
                              newResolverType === "dot" && newResolverServerName.trim()
                                ? newResolverServerName.trim()
                                : undefined,
                            enabled: true,
                          };
                          if (!isValidResolverEntry(cand)) {
                            setResolversError(t("settings.validationResolverInvalid"));
                            return;
                          }
                          setResolversDraft((prev) => [...prev, cand]);
                          setNewResolverName("");
                          setNewResolverAddress("");
                          setNewResolverServerName("");
                          setResolversDirty(true);
                          setResolversError(null);
                        }}
                      >
                        {t("settings.resolverAdd")}
                      </Button>
                    </div>
                    {newResolverType === "dot" && (
                      <input
                        aria-label={t("settings.resolverServerName")}
                        value={newResolverServerName}
                        onChange={(e) => setNewResolverServerName(e.target.value)}
                        placeholder={t("settings.resolverServerName")}
                        className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                      />
                    )}
                  </div>
                </div>

                <div className="px-5 py-3 bg-[var(--surface-subtle)] space-y-2.5">
                  {resolversError && (
                    <div
                      role="alert"
                      className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{resolversError}</span>
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2">
                    {resolversDirty && (
                      <>
                        <Badge tone="warn" className="nh-chip-in">
                          {t("settings.unsavedChanges")}
                        </Badge>
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={<Undo2 className="w-3.5 h-3.5" />}
                          disabled={savingResolvers}
                          onClick={() => setResolversDirty(false)}
                        >
                          {t("common.discard")}
                        </Button>
                      </>
                    )}
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!resolversDirty}
                      loading={savingResolvers}
                      onClick={async () => {
                        const hasActive = resolversDraft.some((r) => r.enabled !== false);
                        if (!hasActive && !fallbackSystemDraft) {
                          setResolversError(t("settings.validationResolversNeedOne"));
                          return;
                        }
                        for (const r of resolversDraft) {
                          if (!isValidResolverEntry(r)) {
                            setResolversError(t("settings.validationResolverInvalid"));
                            return;
                          }
                        }
                        setResolversError(null);
                        setSavingResolvers(true);
                        try {
                          const edit = reviewEdit(resolverBase.current, {
                            resolvers: resolversDraft, fallbackToSystem: fallbackSystemDraft,
                          }, extractResolversSettings, setResolversError);
                          if (!edit) return;
                          if (!edit.mergedDraft.fallbackToSystem &&
                              !edit.mergedDraft.resolvers.some((r) => r.enabled !== false)) {
                            setResolversError(t("settings.validationResolversNeedOne"));
                            return;
                          }
                          if (edit.kind !== "noop") {
                            await onSaveResolvers(edit.mergedDraft, edit.retryDiff, snapshot.configVersion);
                          }
                          setResolversDirty(false);
                        } catch {
                          // preserve dirty draft on error
                        } finally {
                          setSavingResolvers(false);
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

      {/* Collapsible Probe & Scoring Tuning */}
      {onSaveProbeTuning && (
        <section className="space-y-2">
          <Card className="overflow-hidden">
            <button
              type="button"
              aria-expanded={probeTuningOpen}
              onClick={() => setProbeTuningOpen((v) => !v)}
              className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
            >
              <div>
                <div className="text-[13px] font-semibold text-[var(--text)]">
                  {t("settings.sectionProbeTuning")}
                </div>
                <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                  {t("settings.sectionProbeTuningDesc")}
                </div>
              </div>
              {probeTuningOpen ? (
                <ChevronDown className="w-4 h-4 text-[var(--muted)] shrink-0" />
              ) : (
                <ChevronRight className="w-4 h-4 text-[var(--muted)] shrink-0" />
              )}
            </button>

            {probeTuningOpen && (
              <div className="border-t border-[var(--divider)]">
                <div className="px-5 py-3.5 border-b border-[var(--divider)] grid grid-cols-2 sm:grid-cols-3 gap-3 text-[12px] text-[var(--text-secondary)]">
                  <label className="block space-y-1">
                    <span>{t("settings.probeTimeoutMs")}</span>
                    <input
                      type="number"
                      min={100}
                      max={30000}
                      value={ptTimeoutMs}
                      onChange={(e) => {
                        setPtTimeoutMs(e.target.value);
                        setProbeTuningDirty(true);
                        if (probeTuningError) setProbeTuningError(null);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] tabular-nums"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span>{t("settings.probeConcurrency")}</span>
                    <input
                      type="number"
                      min={1}
                      max={128}
                      value={ptConcurrency}
                      onChange={(e) => {
                        setPtConcurrency(e.target.value);
                        setProbeTuningDirty(true);
                        if (probeTuningError) setProbeTuningError(null);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] tabular-nums"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span>{t("settings.probeSamples")}</span>
                    <input
                      type="number"
                      min={1}
                      max={16}
                      value={ptSamples}
                      onChange={(e) => {
                        setPtSamples(e.target.value);
                        setProbeTuningDirty(true);
                        if (probeTuningError) setProbeTuningError(null);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] tabular-nums"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span>{t("settings.probeRounds")}</span>
                    <input
                      type="number"
                      min={1}
                      max={10}
                      value={ptRounds}
                      onChange={(e) => {
                        setPtRounds(e.target.value);
                        setProbeTuningDirty(true);
                        if (probeTuningError) setProbeTuningError(null);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] tabular-nums"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span>{t("settings.scoreLatencyWeight")}</span>
                    <input
                      type="number"
                      min={0}
                      max={1000}
                      step="0.1"
                      value={ptLatencyWeight}
                      onChange={(e) => {
                        setPtLatencyWeight(e.target.value);
                        setProbeTuningDirty(true);
                        if (probeTuningError) setProbeTuningError(null);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] tabular-nums"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span>{t("settings.scoreSpeedWeight")}</span>
                    <input
                      type="number"
                      min={0}
                      max={1000}
                      step="0.1"
                      value={ptSpeedWeight}
                      onChange={(e) => {
                        setPtSpeedWeight(e.target.value);
                        setProbeTuningDirty(true);
                        if (probeTuningError) setProbeTuningError(null);
                      }}
                      className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] tabular-nums"
                    />
                  </label>
                </div>

                <SettingRow title={t("settings.probeIcmp")}>
                  <Switch
                    checked={ptIcmp}
                    label={t("settings.probeIcmp")}
                    onChange={(v) => {
                      setPtIcmp(v);
                      setProbeTuningDirty(true);
                    }}
                  />
                </SettingRow>
                <SettingRow title={t("settings.probeTlsCheck")}>
                  <Switch
                    checked={ptTlsCheck}
                    label={t("settings.probeTlsCheck")}
                    onChange={(v) => {
                      setPtTlsCheck(v);
                      setProbeTuningDirty(true);
                    }}
                  />
                </SettingRow>
                <SettingRow
                  title={t("settings.hostsDualStackLoopback")}
                  description={t("settings.hostsDualStackLoopbackDesc")}
                >
                  <Switch
                    checked={ptDualStack}
                    label={t("settings.hostsDualStackLoopback")}
                    onChange={(v) => {
                      setPtDualStack(v);
                      setProbeTuningDirty(true);
                    }}
                  />
                </SettingRow>
                <SettingRow
                  title={t("settings.proxyAllowAll")}
                  description={t("settings.proxyAllowAllDesc")}
                >
                  <Switch
                    checked={ptAllowAll}
                    label={t("settings.proxyAllowAll")}
                    onChange={(v) => {
                      setPtAllowAll(v);
                      setProbeTuningDirty(true);
                    }}
                  />
                </SettingRow>

                <div className="px-5 py-3.5 border-b border-[var(--divider)] space-y-1">
                  <label className="block space-y-1">
                    <span className="text-[12.5px] font-medium text-[var(--text)]">
                      {t("settings.proxyAllowedDomains")}
                    </span>
                    <textarea
                      rows={3}
                      value={ptAllowedDomainsText}
                      onChange={(e) => {
                        setPtAllowedDomainsText(e.target.value);
                        setProbeTuningDirty(true);
                        if (probeTuningError) setProbeTuningError(null);
                      }}
                      placeholder={"example.com\n*.example.org"}
                      className="w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)] resize-y"
                    />
                  </label>
                </div>

                <div className="px-5 py-3 bg-[var(--surface-subtle)] space-y-2.5">
                  {probeTuningError && (
                    <div
                      role="alert"
                      className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
                    >
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{probeTuningError}</span>
                    </div>
                  )}
                  <div className="flex items-center justify-end gap-2">
                    {probeTuningDirty && (
                      <>
                        <Badge tone="warn" className="nh-chip-in">
                          {t("settings.unsavedChanges")}
                        </Badge>
                        <Button
                          variant="ghost"
                          size="sm"
                          icon={<Undo2 className="w-3.5 h-3.5" />}
                          disabled={savingProbeTuning}
                          onClick={() => setProbeTuningDirty(false)}
                        >
                          {t("common.discard")}
                        </Button>
                      </>
                    )}
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={!probeTuningDirty}
                      loading={savingProbeTuning}
                      onClick={async () => {
                        const timeoutMs = parseStrictInteger(ptTimeoutMs);
                        if (timeoutMs === null || timeoutMs < 100 || timeoutMs > 30000) {
                          setProbeTuningError(t("settings.validationProbeTimeout"));
                          return;
                        }
                        const concurrency = parseStrictInteger(ptConcurrency);
                        if (concurrency === null || concurrency < 1 || concurrency > 128) {
                          setProbeTuningError(t("settings.validationProbeConcurrency"));
                          return;
                        }
                        const samples = parseStrictInteger(ptSamples);
                        if (samples === null || samples < 1 || samples > 16) {
                          setProbeTuningError(t("settings.validationProbeSamples"));
                          return;
                        }
                        const rounds = parseStrictInteger(ptRounds);
                        if (rounds === null || rounds < 1 || rounds > 10) {
                          setProbeTuningError(t("settings.validationProbeRounds"));
                          return;
                        }
                        const latencyWeight = Number(ptLatencyWeight.trim());
                        const speedWeight = Number(ptSpeedWeight.trim());
                        if (
                          !Number.isFinite(latencyWeight) ||
                          !Number.isFinite(speedWeight) ||
                          latencyWeight < 0 ||
                          latencyWeight > 1000 ||
                          speedWeight < 0 ||
                          speedWeight > 1000 ||
                          (latencyWeight === 0 && speedWeight === 0)
                        ) {
                          setProbeTuningError(t("settings.validationScoreWeight"));
                          return;
                        }
                        const proxyAllowedDomains = splitDomainInput(ptAllowedDomainsText)
                          .map((s) => normalizeRuleDomainInput(s))
                          .filter(Boolean);
                        for (const dom of proxyAllowedDomains) {
                          if (!isValidRuleDomain(dom)) {
                            setProbeTuningError(
                              t("settings.validationProxyAllowedDomain", { domain: dom }),
                            );
                            return;
                          }
                        }
                        setProbeTuningError(null);
                        setSavingProbeTuning(true);
                        try {
                          const edit = reviewEdit(probeBase.current, {
                            timeoutMs,
                            concurrency,
                            samples,
                            rounds,
                            icmp: ptIcmp,
                            tlsCheck: ptTlsCheck,
                            latencyWeight,
                            speedWeight,
                            dualStackLoopback: ptDualStack,
                            proxyAllowAll: ptAllowAll,
                            proxyAllowedDomains,
                          }, extractProbeTuningSettings, setProbeTuningError);
                          if (!edit) return;
                          if (edit.kind !== "noop") {
                            await onSaveProbeTuning(edit.mergedDraft, edit.retryDiff, snapshot.configVersion);
                          }
                          setProbeTuningDirty(false);
                        } catch {
                          // retain dirty draft
                        } finally {
                          setSavingProbeTuning(false);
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

      {/* Collapsible Alerts & Notifications */}
      {(onSaveAlerts || onChangeDesktopPrefs) && (
        <section className="space-y-2">
          <Card className="overflow-hidden">
            <button
              type="button"
              aria-expanded={alertsOpen}
              onClick={() => setAlertsOpen((v) => !v)}
              className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
            >
              <div className="flex items-start gap-2.5">
                <Bell className="w-4 h-4 text-[var(--primary)] mt-0.5 shrink-0" />
                <div>
                  <div className="text-[13px] font-semibold text-[var(--text)]">
                    {t("settings.sectionAlerts")}
                  </div>
                  <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                    {t("settings.sectionAlertsDesc")}
                  </div>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Badge tone={alertsEnabled ? "success" : "neutral"} dot={alertsEnabled}>
                  {alertsEnabled ? t("settings.alertsBadgeOn") : t("settings.alertsBadgeOff")}
                </Badge>
                {alertsOpen ? (
                  <ChevronDown className="w-4 h-4 text-[var(--muted)] shrink-0" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-[var(--muted)] shrink-0" />
                )}
              </div>
            </button>

            {alertsOpen && (
              <div className="border-t border-[var(--divider)]">
                <SettingRow
                  title={t("settings.desktopNotifyTitle")}
                  description={t("settings.desktopNotifyDesc")}
                >
                  <Switch
                    checked={desktopPrefs.desktopNotifications}
                    disabled={savingPrefs || !onChangeDesktopPrefs}
                    label={t("settings.desktopNotifyTitle")}
                    onChange={async (checked) => {
                      if (!onChangeDesktopPrefs) return;
                      setSavingPrefs(true);
                      try {
                        await onChangeDesktopPrefs({
                          ...desktopPrefs,
                          desktopNotifications: checked,
                        });
                      } finally {
                        setSavingPrefs(false);
                      }
                    }}
                  />
                </SettingRow>

                {onSaveAlerts && (
                  <>
                    <SettingRow
                      title={t("settings.alertsEnabledTitle")}
                      description={t("settings.alertsEnabledDesc")}
                    >
                      <Switch
                        checked={alertsEnabled}
                        label={t("settings.alertsEnabledTitle")}
                        onChange={(v) => {
                          setAlertsEnabled(v);
                          setAlertsDirty(true);
                          if (alertsError) setAlertsError(null);
                        }}
                      />
                    </SettingRow>

                    <div className="px-5 py-3.5 border-b border-[var(--divider)] space-y-3 text-[12px] text-[var(--text-secondary)]">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label className="block space-y-1">
                          <span>{t("settings.alertsProvider")}</span>
                          <select
                            aria-label={t("settings.alertsProvider")}
                            value={alertsProvider}
                            onChange={(e) => {
                              setAlertsProvider(
                                e.target.value as AlertsSettingsValues["provider"],
                              );
                              setAlertsDirty(true);
                              if (alertsError) setAlertsError(null);
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] cursor-pointer"
                          >
                            <option value="webhook">Webhook</option>
                            <option value="telegram">Telegram</option>
                            <option value="gotify">Gotify</option>
                            <option value="bark">Bark</option>
                          </select>
                        </label>

                        <label className="block space-y-1">
                          <span>{t("settings.alertsCooldownSec")}</span>
                          <input
                            type="number"
                            min={ALERT_MIN_COOLDOWN_SEC}
                            max={ALERT_MAX_COOLDOWN_SEC}
                            value={alertsCooldownDraft}
                            onChange={(e) => {
                              setAlertsCooldownDraft(e.target.value);
                              setAlertsDirty(true);
                              if (alertsError) setAlertsError(null);
                            }}
                            className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12px] text-[var(--text)] tabular-nums"
                          />
                        </label>
                      </div>

                      <label className="block space-y-1">
                        <span>{t("settings.alertsUrl")}</span>
                        <input
                          aria-label={t("settings.alertsUrl")}
                          value={alertsUrl}
                          onChange={(e) => {
                            setAlertsUrl(e.target.value);
                            setAlertsDirty(true);
                            if (alertsError) setAlertsError(null);
                          }}
                          placeholder={t("settings.alertsUrlPlaceholder")}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                        />
                      </label>

                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span>{t("settings.alertsToken")}</span>
                          <div className="flex items-center gap-2">
                            {(snapshot.alerts?.tokenConfigured ||
                              Boolean(
                                (snapshot.config?.alerts as { tokenConfigured?: boolean } | undefined)
                                  ?.tokenConfigured,
                              )) &&
                              !alertsClearToken && (
                                <Badge tone="success">
                                  {t("settings.alertsTokenConfigured")}
                                </Badge>
                              )}
                            {(snapshot.alerts?.tokenConfigured ||
                              Boolean(
                                (snapshot.config?.alerts as { tokenConfigured?: boolean } | undefined)
                                  ?.tokenConfigured,
                              )) && (
                              <button
                                type="button"
                                onClick={() => {
                                  setAlertsClearToken(true);
                                  setAlertsTokenDraft("");
                                  setAlertsDirty(true);
                                }}
                                className="text-[11px] text-[var(--danger)] hover:underline cursor-pointer"
                              >
                                {t("settings.alertsTokenClear")}
                              </button>
                            )}
                          </div>
                        </div>
                        <input
                          type="password"
                          aria-label={t("settings.alertsToken")}
                          value={alertsTokenDraft}
                          onChange={(e) => {
                            setAlertsTokenDraft(e.target.value);
                            setAlertsClearToken(false);
                            setAlertsDirty(true);
                          }}
                          placeholder={
                            snapshot.alerts?.tokenConfigured && !alertsClearToken
                              ? t("settings.alertsTokenKeepPlaceholder")
                              : t("settings.alertsTokenPlaceholder")
                          }
                          className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                        />
                      </div>

                      {alertsProvider === "telegram" && (
                        <label className="block space-y-1">
                          <span>{t("settings.alertsChatId")}</span>
                          <input
                            aria-label={t("settings.alertsChatId")}
                            value={alertsChatId}
                            onChange={(e) => {
                              setAlertsChatId(e.target.value);
                              setAlertsDirty(true);
                            }}
                            placeholder="123456789"
                            className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)]"
                          />
                        </label>
                      )}

                      <div className="space-y-1.5">
                        <div className="text-[12px] font-medium text-[var(--text)]">
                          {t("settings.alertsEvents")}
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {(
                            [
                              ["health_fail", t("settings.alertsEventHealthFail")],
                              ["ip_update_fail", t("settings.alertsEventIpUpdateFail")],
                              ["subscription_fail", t("settings.alertsEventSubFail")],
                              ["ca_expiring", t("settings.alertsEventCaExpiring")],
                            ] as const
                          ).map(([evId, label]) => {
                            const checked = alertsEvents.includes(evId);
                            return (
                              <div key={evId} className="flex items-center gap-2">
                                <Checkbox
                                  checked={checked}
                                  label={label}
                                  onChange={(next) => {
                                    setAlertsEvents((prev) =>
                                      next
                                        ? Array.from(new Set([...prev, evId]))
                                        : prev.filter((x) => x !== evId),
                                    );
                                    setAlertsDirty(true);
                                  }}
                                />
                                <span className="text-[12px] text-[var(--text)]">{label}</span>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {snapshot.alerts && (
                        <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-[var(--muted)] tabular-nums">
                          <span>
                            {t("settings.alertsStats", {
                              sent: snapshot.alerts.sentCount,
                              failed: snapshot.alerts.failedCount,
                            })}
                          </span>
                          {snapshot.alerts.lastError && (
                            <span role="alert" className="text-[var(--warn)] break-words">
                              {snapshot.alerts.lastError}
                            </span>
                          )}
                        </div>
                      )}
                    </div>

                    <div className="px-5 py-3 bg-[var(--surface-subtle)] space-y-2.5">
                      {alertsError && (
                        <div
                          role="alert"
                          className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
                        >
                          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                          <span>{alertsError}</span>
                        </div>
                      )}
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        {onTestAlert ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            icon={<Send className="w-3.5 h-3.5" />}
                            loading={testingAlert}
                            disabled={savingAlerts}
                            onClick={async () => {
                              setTestingAlert(true);
                              try {
                                await onTestAlert();
                              } finally {
                                setTestingAlert(false);
                              }
                            }}
                          >
                            {t("settings.alertsSendTest")}
                          </Button>
                        ) : (
                          <span />
                        )}
                        <div className="flex items-center gap-2">
                          {alertsDirty && (
                            <>
                              <Badge tone="warn" className="nh-chip-in">
                                {t("settings.unsavedChanges")}
                              </Badge>
                              <Button
                                variant="ghost"
                                size="sm"
                                icon={<Undo2 className="w-3.5 h-3.5" />}
                                disabled={savingAlerts}
                                onClick={() => setAlertsDirty(false)}
                              >
                                {t("common.discard")}
                              </Button>
                            </>
                          )}
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={!alertsDirty}
                            loading={savingAlerts}
                            onClick={async () => {
                              const urlClean = alertsUrl.trim();
                              if (!isValidAlertUrl(urlClean)) {
                                setAlertsError(t("settings.validationAlertsUrl"));
                                return;
                              }
                              const cooldown = parseStrictInteger(alertsCooldownDraft);
                              if (
                                cooldown === null ||
                                cooldown < ALERT_MIN_COOLDOWN_SEC ||
                                cooldown > ALERT_MAX_COOLDOWN_SEC
                              ) {
                                setAlertsError(t("settings.validationAlertsCooldown"));
                                return;
                              }
                              setAlertsError(null);
                              setSavingAlerts(true);
                              try {
                                const edit = reviewEdit(alertsBase.current, {
                                  enabled: alertsEnabled,
                                  provider: alertsProvider,
                                  url: urlClean,
                                  chatId: alertsChatId.trim(),
                                  events: alertsEvents,
                                  cooldownSec: cooldown,
                                }, extractAlertsSettings, setAlertsError);
                                if (!edit) return;
                                // The token is redacted, so its old and new values cannot be compared.
                                if ((alertsClearToken || alertsTokenDraft.trim()) &&
                                    alertsBase.current.configVersion !== snapshot.configVersion) {
                                  setAlertsError(t("settings.staleDraft", { fields: "token" }));
                                  return;
                                }
                                const patch: AlertsPatch = edit.retryDiff;
                                if (alertsClearToken) {
                                  patch.token = "";
                                } else if (alertsTokenDraft.trim()) {
                                  patch.token = alertsTokenDraft.trim();
                                }
                                if (Object.keys(patch).length) await onSaveAlerts(patch, snapshot.configVersion);
                                setAlertsTokenDraft("");
                                setAlertsClearToken(false);
                                setAlertsDirty(false);
                              } catch {
                                // retain dirty draft
                              } finally {
                                setSavingAlerts(false);
                              }
                            }}
                          >
                            {t("common.save")}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}
          </Card>
        </section>
      )}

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
              <div className="flex items-center gap-2 shrink-0">
                {advOutboundInterface && (
                  <Badge tone="primary" className="font-mono">
                    {advOutboundInterface}
                  </Badge>
                )}
                {snapshot.dnsServer?.running && (
                  <Badge tone="success" dot>
                    DNS
                  </Badge>
                )}
                {advancedOpen ? (
                  <ChevronDown className="w-4 h-4 text-[var(--muted)] shrink-0" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-[var(--muted)] shrink-0" />
                )}
              </div>
            </button>

            {advancedOpen && (
              <div className="border-t border-[var(--divider)]">
                <SettingRow
                  title={t("settings.advOutboundInterface")}
                  description={t("settings.advOutboundInterfaceDesc")}
                >
                  <div className="flex items-center gap-1.5">
                    <select
                      aria-label={t("settings.advOutboundInterface")}
                      value={advOutboundInterface}
                      onChange={(e) => {
                        setAdvOutboundInterface(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      className="max-w-[260px] px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[12.5px] text-[var(--text)] cursor-pointer"
                    >
                      <option value="">{t("settings.advOutboundDefault")}</option>
                      {advOutboundInterface &&
                        !networkIfaces.some((iface) => iface.name === advOutboundInterface) && (
                          <option value={advOutboundInterface}>{advOutboundInterface}</option>
                        )}
                      {networkIfaces.map((iface) => {
                        const tags: string[] = [];
                        if (iface.virtual) tags.push(t("settings.advOutboundVirtualTag"));
                        if (!iface.up) tags.push(t("settings.advOutboundOfflineTag"));
                        const ipHint = iface.ipv4?.[0] || iface.ipv6?.[0] || "";
                        const suffix = [
                          tags.length > 0 ? `[${tags.join(" · ")}]` : "",
                          ipHint ? `(${ipHint})` : "",
                        ]
                          .filter(Boolean)
                          .join(" ");
                        return (
                          <option key={`${iface.index}-${iface.name}`} value={iface.name}>
                            {suffix ? `${iface.name} ${suffix}` : iface.name}
                          </option>
                        );
                      })}
                    </select>
                    {onFetchNetworkInterfaces && (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`${t("common.refresh")} ${t("settings.advOutboundInterface")}`}
                        icon={<RefreshCw className="w-3.5 h-3.5" />}
                        loading={loadingIfaces}
                        onClick={async () => {
                          setLoadingIfaces(true);
                          try {
                            const res = await onFetchNetworkInterfaces();
                            if (res?.interfaces) setNetworkIfaces(res.interfaces);
                            setIfacesLoaded(true);
                          } finally {
                            setLoadingIfaces(false);
                          }
                        }}
                      />
                    )}
                  </div>
                </SettingRow>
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
                <div className="px-5 py-3 bg-[var(--surface-subtle)] border-b border-[var(--divider)] space-y-2.5">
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
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)] tabular-nums select-text">
                        <Badge tone={snapshot.dnsServer.running ? "success" : "neutral"} dot>
                          {snapshot.dnsServer.running ? t("common.active") : t("common.off")}
                        </Badge>
                        {snapshot.dnsServer.systemDnsActive && (
                          <Badge tone="primary" dot>
                            {t("settings.advDnsSystemActiveBadge")}
                          </Badge>
                        )}
                        <span className="font-mono">{snapshot.dnsServer.listen}</span>
                        <span>
                          {t("settings.advDnsServerStats", {
                            queries: snapshot.dnsServer.queries,
                            hits: snapshot.dnsServer.ruleHits,
                          })}
                        </span>
                        {(snapshot.dnsServer.privateForwarded ?? 0) > 0 && (
                          <span>
                            ·{" "}
                            {t("settings.advDnsPrivateForwarded", {
                              count: snapshot.dnsServer.privateForwarded ?? 0,
                            })}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {onApplySystemDns &&
                          snapshot.dnsServer.running &&
                          !snapshot.dnsServer.systemDnsActive &&
                          isValidSystemDnsListen(snapshot.dnsServer.listen) && (
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={applyingSystemDns}
                              disabled={restoringSystemDns}
                              onClick={async () => {
                                setApplyingSystemDns(true);
                                try {
                                  await onApplySystemDns();
                                } finally {
                                  setApplyingSystemDns(false);
                                }
                              }}
                            >
                              {t("settings.advDnsApplySystemBtn")}
                            </Button>
                          )}
                        {onRestoreSystemDns && (
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={restoringSystemDns}
                            disabled={applyingSystemDns}
                            onClick={async () => {
                              setRestoringSystemDns(true);
                              try {
                                await onRestoreSystemDns();
                              } finally {
                                setRestoringSystemDns(false);
                              }
                            }}
                          >
                            {t("settings.advDnsRestoreSystemBtn")}
                          </Button>
                        )}
                      </div>
                    </div>
                  )}
                  {snapshot.dnsServer?.systemDnsInterfaces &&
                    snapshot.dnsServer.systemDnsInterfaces.length > 0 && (
                      <div className="text-[11.5px] text-[var(--muted)] select-text">
                        {t("settings.advDnsSystemInterfaces", {
                          interfaces: snapshot.dnsServer.systemDnsInterfaces.join(", "),
                        })}
                      </div>
                    )}
                  {snapshot.dnsServer?.lastError && (
                    <div role="alert" className="text-[11.5px] text-[var(--danger)] break-words">
                      {snapshot.dnsServer.lastError}
                    </div>
                  )}
                  {snapshot.dnsServer?.systemDnsError && (
                    <div role="alert" className="text-[11.5px] text-[var(--warn)] break-words">
                      {snapshot.dnsServer.systemDnsError}
                    </div>
                  )}
                </div>

                <SettingRow
                  title={t("settings.advDnsAutoSystemTitle")}
                  description={t("settings.advDnsAutoSystemDesc")}
                >
                  <Switch
                    checked={advDnsAutoSystem}
                    label={t("settings.advDnsAutoSystemTitle")}
                    onChange={(v) => {
                      setAdvDnsAutoSystem(v);
                      setAdvDirty(true);
                      if (advError) setAdvError(null);
                    }}
                  />
                </SettingRow>
                {advDnsAutoSystem &&
                  !isValidSystemDnsListen(advDnsListen.trim() || "127.0.0.1:53") && (
                    <div className="px-5 py-2 border-b border-[var(--divider)] bg-[var(--warn-soft)] text-[var(--warn)] text-[11.5px]">
                      {t("settings.validationDnsSystemPort53")}
                    </div>
                  )}

                <SettingRow
                  title={t("settings.advDnsAllowPrivateTitle")}
                  description={t("settings.advDnsAllowPrivateDesc")}
                >
                  <Switch
                    checked={advDnsAllowPrivate}
                    label={t("settings.advDnsAllowPrivateTitle")}
                    onChange={(v) => {
                      setAdvDnsAllowPrivate(v);
                      setAdvDirty(true);
                      if (advError) setAdvError(null);
                    }}
                  />
                </SettingRow>

                <div className="px-5 py-3.5 border-b border-[var(--divider)] space-y-1">
                  <label className="block space-y-1">
                    <span className="text-[12.5px] font-medium text-[var(--text)]">
                      {t("settings.advDnsPrivateDomains")}
                    </span>
                    <textarea
                      rows={2}
                      value={advDnsPrivateDomainsText}
                      onChange={(e) => {
                        setAdvDnsPrivateDomainsText(e.target.value);
                        setAdvDirty(true);
                        if (advError) setAdvError(null);
                      }}
                      placeholder={t("settings.advDnsPrivateDomainsPlaceholder")}
                      className="w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)] resize-y"
                    />
                  </label>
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
                          outboundInterface: advOutboundInterface,
                          logMaxFileMBDraft: advLogMaxMB,
                          logMaxBackupsDraft: advLogBackups,
                          responseHeaderTimeoutSecDraft: advHeaderTimeout,
                          proxyListen: advProxyListen,
                          proxyHttpListen: advProxyHttpListen,
                          loopbackIP: advLoopbackIP,
                          dnsServerEnabled: advDnsEnabled,
                          dnsServerListen: advDnsListen,
                          dnsAutoConfigureSystemDns: advDnsAutoSystem,
                          dnsAllowPrivateForward: advDnsAllowPrivate,
                          dnsPrivateDomainsText: advDnsPrivateDomainsText,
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
                            baseInstanceId: advInstance.current,
                            baseVersion: advBaseVersion,
                            baseValues: advBaseValues,
                            draftValues: {
                              outboundInterface: validated.values.outboundInterface,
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
                              dnsAutoConfigureSystemDns:
                                validated.values.dnsAutoConfigureSystemDns,
                              dnsAllowPrivateForward: validated.values.dnsAllowPrivateForward,
                              dnsPrivateDomains: validated.values.dnsPrivateDomains,
                            },
                          });
                          if (result?.status === "conflict") {
                            setAdvBaseVersion(result.baseVersion);
                            setAdvBaseValues(result.baseValues);
                            setAdvOutboundInterface(result.mergedDraft.outboundInterface);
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
                            setAdvDnsAutoSystem(result.mergedDraft.dnsAutoConfigureSystemDns);
                            setAdvDnsAllowPrivate(result.mergedDraft.dnsAllowPrivateForward);
                            setAdvDnsPrivateDomainsText(
                              result.mergedDraft.dnsPrivateDomains.join("\n"),
                            );
                            setAdvConflictFields(result.conflictingFields);
                            setAdvDirty(true);
                          } else if (result?.status === "saved") {
                            setAdvBaseVersion(result.version);
                            setAdvBaseValues(result.values);
                            setAdvOutboundInterface(result.values.outboundInterface);
                            setAdvProxyListen(result.values.proxyListen);
                            setAdvProxyHttpListen(result.values.proxyHttpListen);
                            setAdvLoopbackIP(result.values.loopbackIP);
                            setAdvDnsListen(result.values.dnsServerListen);
                            setAdvDnsAutoSystem(result.values.dnsAutoConfigureSystemDns);
                            setAdvDnsAllowPrivate(result.values.dnsAllowPrivateForward);
                            setAdvDnsPrivateDomainsText(result.values.dnsPrivateDomains.join("\n"));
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

          {onCheckCoreUpdate && (
            <>
              <SettingRow
                title={`${t("settings.coreUpdateTitle")} v${snapshot.info?.version || "—"}`}
                description={
                  coreUpdateInfo
                    ? coreUpdateInfo.noReleaseYet
                      ? t("settings.coreUpdateNoRelease")
                      : coreUpdateInfo.updateAvailable
                        ? t("settings.coreUpdateAvailable", {
                            latest: coreUpdateInfo.latestVersion,
                            current: coreUpdateInfo.currentVersion,
                          })
                        : t("settings.coreUpdateUpToDate", {
                            version: coreUpdateInfo.currentVersion,
                          })
                    : t("settings.coreVersionLabel")
                }
              >
                {coreUpdateInfo && !coreUpdateInfo.noReleaseYet && (
                  <Badge
                    tone={coreUpdateInfo.updateAvailable ? "primary" : "success"}
                    dot={coreUpdateInfo.updateAvailable}
                  >
                    {coreUpdateInfo.updateAvailable
                      ? t("update.availableBadge", { version: coreUpdateInfo.latestVersion })
                      : t("update.upToDate")}
                  </Badge>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                  loading={coreUpdateChecking}
                  disabled={coreUpdateInstalling}
                  onClick={() => void onCheckCoreUpdate()}
                >
                  {t("settings.coreUpdateCheck")}
                </Button>
                {coreUpdateInfo?.updateAvailable && onInstallCoreUpdate && (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={
                      coreUpdateInstalling ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                      ) : (
                        <ArrowDownToLine className="w-3.5 h-3.5" />
                      )
                    }
                    loading={coreUpdateInstalling}
                    disabled={coreUpdateChecking}
                    onClick={() => void onInstallCoreUpdate(coreUpdateInfo.latestVersion)}
                  >
                    {coreUpdateInstalling
                      ? t("settings.coreUpdateInstalling")
                      : t("settings.coreUpdateInstallBtn")}
                  </Button>
                )}
              </SettingRow>
              {coreUpgradeResult && (
                <div
                  role={coreUpgradeResult.rolledBack ? "alert" : "status"}
                  className={`px-5 py-2.5 border-t border-[var(--divider)] text-[12px] flex flex-wrap items-center gap-2 select-text ${
                    coreUpgradeResult.rolledBack
                      ? "bg-[var(--warn-soft)] text-[var(--warn)]"
                      : "bg-[var(--success-soft)] text-[var(--success)]"
                  }`}
                >
                  <Badge tone={coreUpgradeResult.rolledBack ? "warn" : "success"} dot>
                    {coreUpgradeResult.rolledBack
                      ? t("settings.coreUpdateRolledBackBadge")
                      : t("settings.coreUpdateVerifiedBadge", {
                          version: coreUpgradeResult.installedVersion,
                        })}
                  </Badge>
                  <span className="leading-snug break-words">{coreUpgradeResult.message}</span>
                </div>
              )}
            </>
          )}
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
