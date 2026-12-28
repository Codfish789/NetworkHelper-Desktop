import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useTransition } from "react";
import { AlertCircle, AlertTriangle, Loader2, RefreshCw, WifiOff, X } from "lucide-react";
import { I18nContext, type LocaleCode, type TranslationKey } from "./i18n";
import { useAppController } from "./state/useAppController";
import { desktopClient, type RuleImportOptions } from "./services/client";
import { DEMO_HOSTS_RAW } from "./services/demoData";
import { Sidebar } from "./components/layout/Sidebar";
import { Button, ConfirmDialog, ToastStack } from "./components/ui";
import { UpdateModal } from "./components/modals/UpdateModal";
import { BackupPreviewModal } from "./components/modals/BackupPreviewModal";
import { OnboardingModal, type OnboardingSelection } from "./components/modals/OnboardingModal";
import { HomePage } from "./pages/HomePage";
import { ActivityPage, ProxyPage, RulesPage, SettingsPage } from "./pages/deferred";
import type { DoctorRemediationAction } from "./pages/activity/DiagnosticsTab";
import { classifyWithLocale, notifyApplyOutcome } from "./utils/applyOutcomeToast";
import {
  buildConfigBackupBundle,
  MAX_BACKUP_JSON_BYTES,
  parseAndValidateConfigBackup,
  stringifyConfigBackupBundle,
  type ParsedConfigBackup,
} from "./utils/configBackup";
import { restoreWrite } from "./utils/restoreWrite";
import { planRuleEdit, planPreset } from "./utils/ruleChanges";
import { SCENE_PRESETS } from "./utils/scenePresets";
import { providerIpPatch, providerSourcePatch } from "./utils/proxyConfig";
import {
  buildAdvancedPatch,
  buildIpAutoUpdatePatch,
  buildLoggingPatch,
  buildProbeTuningPatch,
  buildSchedulerPatch,
  buildSpeedTestPatch,
  executeConfigGroupSaveWithRebase,
  extractAdvancedSettings,
  extractIpAutoUpdateSettings,
  extractLoggingSettings,
  extractSchedulerSettings,
  extractSpeedTestSettings,
  type AdvancedSettingsValues,
  type ConfigGroupSubmission,
  type ConfigSaveResult,
  type IpAutoUpdateSettingsValues,
  type LoggingSettingsValues,
  type ProbeTuningSettingsValues,
  type SchedulerSettingsValues,
  type SpeedTestSettingsValues,
} from "./utils/configDraft";
import {
  doLoopbackListenAddrsCollide,
  formatShortTime,
  isValidSystemDnsListen,
} from "./utils/validation";
import type {
  AlertsPatch,
  AlertTestResponse,
  ApplyOutcome,
  CAStatus,
  CloudflarePoolStatus,
  CoreSnapshot,
  CoreUpdateCheckResult,
  CoreUpgradeResult,
  DevToolCAId,
  DomainDiagnoseReport,
  GitCATrustStatus,
  HostsBackupDocument,
  HostsRawDocument,
  IPAutoUpdateStatus,
  JobSnapshot,
  NavPage,
  ProxySniMode,
  Rule,
  RuleSelectionRequest,
  Subscription,
  SubscriptionPatch,
  SubscriptionSyncResult,
} from "./types/api";

const MAX_CONFIG_CONFLICT_REBASES = 3;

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

const LOGGING_FIELD_LABELS: Record<keyof LoggingSettingsValues, TranslationKey> = {
  logLevel: "activity.logsVerbosity",
  logFileEnabled: "activity.logsPersist",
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

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.11.0";

let demoModPromise: Promise<typeof import("./services/demoClient")> | null = null;
function getDemo() {
  return (demoModPromise ??= import("./services/demoClient"));
}

function isJobSnapshot(val: unknown): val is JobSnapshot {
  return Boolean(
    val && typeof val === "object" && typeof (val as JobSnapshot).jobId === "string",
  );
}

function isZeroMitmPassthrough(snap: CoreSnapshot | null | undefined): boolean {
  if (!snap) return false;
  const cfgProxy = snap.config?.proxy as { sniMode?: unknown } | undefined;
  const raw =
    typeof cfgProxy?.sniMode === "string" && cfgProxy.sniMode
      ? cfgProxy.sniMode
      : snap.proxy?.sniMode;
  return raw === "passthrough";
}

type PendingCertAction =
  | { kind: "mode"; hostsOptimize: boolean; sniGuard: boolean }
  | { kind: "proxy"; action: "start" | "restart" }
  | { kind: "optimize" }
  | { kind: "syncSub"; id: string; apply: boolean; force?: boolean };

export function App() {
  const ctrl = useAppController();
  const { t, snapshot, isDesktop } = ctrl;
  const applyRuleSelection = async (selection: RuleSelectionRequest) => {
    if (isDesktop) {
      await ctrl.runAction(() => desktopClient.applyRuleSelection(selection));
      return;
    }
    const enabled = new Set(selection.enabledRuleIds);
    ctrl.updateDemoSnapshot((s) => ({
      ...s,
      rulesVersion: s.rulesVersion + 1,
      rules: s.rules.map((r) => ({ ...r, enabled: enabled.has(r.id) })),
    }));
  };
  const [pendingCertAction, setPendingCertAction] = useState<PendingCertAction | null>(null);
  const [installingCert, setInstallingCert] = useState(false);
  const [importPreview, setImportPreview] = useState<{
    data: ParsedConfigBackup;
    target: CoreSnapshot;
  } | null>(null);
  const [importingBackup, setImportingBackup] = useState(false);
  const [previewBackup, setPreviewBackup] = useState<HostsBackupDocument | null>(null);
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const onboardingAutoPromptedRef = useRef(false);
  const [upgradeBannerDismissed, setUpgradeBannerDismissed] = useState(false);
  const [dirtyPages, setDirtyPages] = useState<Set<NavPage>>(() => new Set());
  const [pendingNavPage, setPendingNavPage] = useState<NavPage | null>(null);
  const [navigating, startNavigation] = useTransition();
  const [focusRulesSearchSeq, setFocusRulesSearchSeq] = useState(0);
  const [focusDiagnoseSeq, setFocusDiagnoseSeq] = useState(0);
  const [coreUpdateChecking, setCoreUpdateChecking] = useState(false);
  const [coreUpdateInfo, setCoreUpdateInfo] = useState<CoreUpdateCheckResult | null>(null);
  const [coreUpdateInstalling, setCoreUpdateInstalling] = useState(false);
  const [coreUpgradeResult, setCoreUpgradeResult] = useState<CoreUpgradeResult | null>(null);
  const [demoGitCaStatus, setDemoGitCaStatus] = useState<GitCATrustStatus | null>(null);
  const [demoDevtoolsCa, setDemoDevtoolsCa] = useState<Set<DevToolCAId>>(() => new Set());
  const [demoHostsRaw, setDemoHostsRaw] = useState<HostsRawDocument>(() => ({
    ...DEMO_HOSTS_RAW,
  }));
  const demoTrafficClearedRef = useRef(false);

  useEffect(() => {
    if (!ctrl.trayCertAction) return;
    if (ctrl.trayCertAction === "mode_sni") {
      setPendingCertAction({ kind: "mode", hostsOptimize: false, sniGuard: true });
    } else if (ctrl.trayCertAction === "mode_combined") {
      setPendingCertAction({ kind: "mode", hostsOptimize: true, sniGuard: true });
    } else {
      setPendingCertAction({ kind: "optimize" });
    }
    ctrl.clearTrayCertAction();
  }, [ctrl.trayCertAction, ctrl.clearTrayCertAction]);

  // Auto-open the first-run setup guide strictly on brand-new Desktop installations.
  useEffect(() => {
    if (
      onboardingAutoPromptedRef.current ||
      !isDesktop ||
      !ctrl.prefsLoaded ||
      ctrl.desktopPrefs.onboardingCompleted ||
      !snapshot
    ) {
      return;
    }
    const isBrandNew =
      snapshot.hosts.entryCount === 0 &&
      !snapshot.hosts.dynamicEntryCount &&
      (!snapshot.lastAppliedAt || formatShortTime(snapshot.lastAppliedAt) === "—");
    if (isBrandNew) {
      onboardingAutoPromptedRef.current = true;
      setOnboardingOpen(true);
    }
  }, [ctrl.desktopPrefs.onboardingCompleted, ctrl.prefsLoaded, isDesktop, snapshot]);

  const handleSetLocale = useCallback(
    (loc: LocaleCode) => {
      void ctrl.setLocale(loc);
    },
    [ctrl.setLocale],
  );

  const i18nValue = useMemo(
    () => ({
      locale: ctrl.locale,
      setLocale: handleSetLocale,
      t,
    }),
    [ctrl.locale, handleSetLocale, t],
  );

  const markPageDirty = useCallback((page: NavPage, dirty: boolean) => {
    setDirtyPages((prev) => {
      if (prev.has(page) === dirty) return prev;
      const next = new Set(prev);
      if (dirty) next.add(page);
      else next.delete(page);
      return next;
    });
  }, []);

  const handleHomeDirtyChange = useCallback(
    (dirty: boolean) => markPageDirty("home", dirty),
    [markPageDirty],
  );

  const handleProxyDirtyChange = useCallback(
    (dirty: boolean) => markPageDirty("proxy", dirty),
    [markPageDirty],
  );

  const handleSettingsDirtyChange = useCallback(
    (dirty: boolean) => markPageDirty("settings", dirty),
    [markPageDirty],
  );

  const handleNavigate = useCallback(
    (next: NavPage) => {
      // Keep the last page visible until its replacement has loaded. A second
      // click on the visible page cancels an in-flight navigation.
      if (next === ctrl.activePage && !navigating) return;
      if (!navigating && dirtyPages.has(ctrl.activePage)) {
        setPendingNavPage(next);
        return;
      }
      startNavigation(() => ctrl.setActivePage(next));
    },
    [ctrl, dirtyPages, navigating, startNavigation],
  );

  const patchConfigWithVersion = (patch: Record<string, unknown>) => {
    const cur = ctrl.snapshotRef.current ?? snapshot;
    const nextPatch: Record<string, unknown> = { ...patch };
    if (
      nextPatch.proxyEnabled === false &&
      cur?.modes.sniGuard &&
      nextPatch.sniGuard === undefined
    ) {
      nextPatch.sniGuard = false;
    }
    const ver = cur?.configVersion;
    const payload = typeof ver === "number" ? { expectedVersion: ver, ...nextPatch } : nextPatch;
    return desktopClient.patchConfig(payload);
  };

  // The expected version must describe the exact snapshot used to reconcile
  // the form and rebuild its CDN maps, even if a refresh has since arrived.
  const saveProxyPatch = (target: CoreSnapshot, patch: Record<string, unknown>, toast: TranslationKey) =>
    ctrl.runAction(async () => {
      if (ctrl.snapshotRef.current?.info.instanceId !== target.info.instanceId ||
          !Number.isSafeInteger(target.configVersion)) {
        throw new Error(t("rules.instanceChanged"));
      }
      return desktopClient.patchConfig({ ...patch, expectedVersion: target.configVersion });
    }, toast);

  async function saveConfigGroupWithRebase<T extends object>(opts: {
    submission: ConfigGroupSubmission<T>;
    extract: (snap: CoreSnapshot) => T;
    buildPatch: (diff: Partial<T>) => Record<string, unknown>;
    fieldLabels: Record<keyof T, TranslationKey>;
    successToastKey: TranslationKey;
    validateRebased?: (merged: T) => TranslationKey | null;
    afterPatch?: (ctx: {
      diff: Partial<T>;
      appliedValues: T;
      latestSnapshot: CoreSnapshot;
    }) => Promise<void>;
  }): Promise<ConfigSaveResult<T>> {
    return executeConfigGroupSaveWithRebase<T, TranslationKey>({
      ...opts,
      patchConfig: (payload) => desktopClient.patchConfig(payload),
      fetchLatestSnapshot: () => ctrl.fetchLatestSnapshot(),
      getCurrentSnapshot: () => ctrl.snapshotRef.current,
      pushToast: (tone, msg) => ctrl.pushToast(tone, msg),
      translate: (key, vars) => t(key, vars),
      maxRebases: MAX_CONFIG_CONFLICT_REBASES,
    });
  }

  const copyToClipboard = async (text: string, successToast: string) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error("Clipboard API unavailable");
      }
      await navigator.clipboard.writeText(text);
      ctrl.pushToast("success", successToast);
    } catch (e) {
      ctrl.pushToast(
        "error",
        t("toast.actionFailed", { error: e instanceof Error ? e.message : String(e) }),
      );
    }
  };

  const saveTextFile = async (suggestedName: string, content: string) => {
    if (!isDesktop) {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(content).catch(() => {});
      }
      ctrl.pushToast("success", t("toast.fileSaved", { path: suggestedName }));
      return;
    }
    try {
      const savedPath = await ctrl.runAction(
        () => desktopClient.saveTextFile(suggestedName, content),
        undefined,
        false,
      );
      if (typeof savedPath === "string" && savedPath) {
        ctrl.pushToast("success", t("toast.fileSaved", { path: savedPath }));
      }
    } catch {
      // error toast already surfaced
    }
  };

  const handlePreviewBackup = async (backupId: string) => {
    if (!isDesktop) {
      const demo = await getDemo();
      setPreviewBackup(demo.buildDemoBackupDoc(backupId, demoHostsRaw));
      return;
    }
    try {
      const doc = await ctrl.runAction(
        () => desktopClient.getHostsBackup(backupId),
        undefined,
        false,
      );
      if (doc) setPreviewBackup(doc);
    } catch {
      // error toast already surfaced
    }
  };

  const applyModeChange = async (hostsOptimize: boolean, sniGuard: boolean) => {
    if (!isDesktop) {
      const demo = await getDemo();
      ctrl.updateDemoSnapshot((s) => demo.applyDemoMode(s, hostsOptimize, sniGuard));
      ctrl.pushToast("success", t("toast.modeUpdated"));
      return;
    }
    await ctrl.runAction(
      () => patchConfigWithVersion({ hostsOptimize, sniGuard }),
      "toast.modeUpdated",
    );
  };

  const startOptimization = async () => {
    if (!isDesktop) {
      const demo = await getDemo();
      ctrl.updateDemoSnapshot((s) => demo.applyDemoOptimization(s));
      ctrl.pushToast("success", t("toast.appliedSuccess"));
      return;
    }
    const job = await ctrl.runAction(
      () => desktopClient.startApply(false, false),
      undefined,
      false,
    );
    if (job) ctrl.trackStartedJob(job);
  };

  const stopOptimization = async () => {
    if (!isDesktop) {
      ctrl.updateDemoSnapshot((s) => ({
        ...s,
        hosts: { ...s.hosts, entryCount: 0, dynamicEntryCount: 0, entries: [] },
      }));
      ctrl.pushToast("success", t("toast.optimizationStopped"));
      return;
    }
    const outcome = (await ctrl.runAction(
      () => desktopClient.restoreHosts(false),
      undefined,
      true,
    )) as ApplyOutcome | undefined;
    void ctrl.refreshBackups();
    notifyApplyOutcome({
      outcome,
      t,
      pushToast: ctrl.pushToast,
      successKey: "toast.optimizationStopped",
      fallbackError: "Restore failed",
      onCommitted: ctrl.bumpHostsCommitSeq,
      throwOnFailure: true,
    });
  };

  const handleToggleStartStopShortcutRef = useRef<() => void>(() => {});
  handleToggleStartStopShortcutRef.current = () => {
    const cur = ctrl.snapshotRef.current ?? snapshot;
    if (!cur || ctrl.activeJob) return;
    if (cur.hosts.entryCount > 0 || (cur.hosts.dynamicEntryCount ?? 0) > 0) {
      void stopOptimization().catch(() => {});
      return;
    }
    if (cur.modes.sniGuard && !cur.ca.systemTrusted && !isZeroMitmPassthrough(cur)) {
      setPendingCertAction({ kind: "optimize" });
      return;
    }
    void startOptimization().catch(() => {});
  };

  const handleNavigateRef = useRef(handleNavigate);
  handleNavigateRef.current = handleNavigate;

  // Global in-app keyboard shortcuts (safely ignored while editing inputs or when modals are open).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable ||
          Boolean(target.closest?.('[contenteditable="true"]'))
        ) {
          return;
        }
      }
      if (document.querySelector('[role="dialog"]')) return;

      const key = e.key.toLowerCase();
      if (e.shiftKey && key === "s") {
        e.preventDefault();
        handleToggleStartStopShortcutRef.current();
      } else if (!e.shiftKey && key === "k") {
        e.preventDefault();
        handleNavigateRef.current("rules");
        setFocusRulesSearchSeq((n) => n + 1);
      } else if (e.shiftKey && key === "d") {
        e.preventDefault();
        handleNavigateRef.current("activity");
        setFocusDiagnoseSeq((n) => n + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const applyProxyAction = async (action: "start" | "stop" | "restart") => {
    if (!isDesktop) {
      ctrl.updateDemoSnapshot((s) => ({
        ...s,
        proxy: {
          ...s.proxy,
          running: action !== "stop",
          restartRequired: false,
        },
      }));
      ctrl.pushToast("success", t("toast.proxyUpdated"));
      return;
    }
    await ctrl.runAction(() => desktopClient.proxyAction(action), "toast.proxyUpdated");
  };

  const executeSyncSub = async (id: string, apply: boolean, force = false) => {
    if (!isDesktop) {
      ctrl.pushToast("success", t("toast.subSynced"));
      return;
    }
    const res = await ctrl.runAction(
      () => desktopClient.syncSubscription(id, force, apply),
      undefined,
      true,
    );
    if (isJobSnapshot(res)) {
      ctrl.trackStartedJob(res);
      return;
    }
    const syncRes = res as SubscriptionSyncResult | undefined;
    if (syncRes?.error) {
      ctrl.pushToast("error", t("toast.actionFailed", { error: syncRes.error }));
      return;
    }
    if (syncRes?.applyOutcome) {
      const classified = classifyWithLocale(syncRes.applyOutcome, t);
      if (classified.status === "failed") {
        ctrl.pushToast(
          "error",
          t("toast.actionFailed", { error: classified.detail || "Apply failed" }),
        );
        return;
      }
      ctrl.bumpHostsCommitSeq();
      if (classified.status === "partial") {
        ctrl.pushToast(
          "warn",
          t("toast.appliedPartial", { detail: classified.detail || "partial" }),
        );
        return;
      }
    }
    ctrl.pushToast("success", t("toast.subSynced"));
  };

  const handleConfirmCertInstall = async () => {
    const action = pendingCertAction;
    if (!action || installingCert) return;
    setInstallingCert(true);
    try {
      if (!isDesktop) {
        ctrl.updateDemoSnapshot((s) => ({
          ...s,
          ca: { ...s.ca, exists: true, systemTrusted: true },
        }));
        setPendingCertAction(null);
      } else {
        const status = (await ctrl.runAction(
          () => desktopClient.caAction("install"),
          undefined,
          true,
        )) as CAStatus | undefined;
        if (!status?.systemTrusted) {
          ctrl.pushToast("error", t("toast.caTrustRequired"));
          return;
        }
        setPendingCertAction(null);
      }

      if (action.kind === "mode") {
        await applyModeChange(action.hostsOptimize, action.sniGuard);
      } else if (action.kind === "proxy") {
        await applyProxyAction(action.action);
      } else if (action.kind === "optimize") {
        await startOptimization();
      } else if (action.kind === "syncSub") {
        await executeSyncSub(action.id, action.apply, Boolean(action.force));
      }
    } catch {
      // error toast already surfaced by controller; keep modal open for retry or cancel
    } finally {
      setInstallingCert(false);
    }
  };

  const persistOnboardingCompleted = async () => {
    if (ctrl.desktopPrefs.onboardingCompleted) return;
    await ctrl
      .updateDesktopPrefs({ ...ctrl.desktopPrefs, onboardingCompleted: true }, { silent: true })
      .catch(() => {});
  };

  const handleSkipOnboarding = async () => {
    setOnboardingOpen(false);
    await persistOnboardingCompleted();
  };

  const handleCompleteOnboarding = async (selection: OnboardingSelection) => {
    const currentSnap = ctrl.snapshotRef.current ?? snapshot;
    if (!currentSnap) return;

    const hostsOptimize = selection.mode === "hosts" || selection.mode === "both";
    const sniGuard = selection.mode === "sni" || selection.mode === "both";
    const proxySniMode: ProxySniMode =
      selection.sniMethod === "passthrough" ? "passthrough" : "auto";

    const preset = SCENE_PRESETS.find((p) => p.id === selection.presetId);
    const preview = preset && planPreset(
      currentSnap.rules, currentSnap.rulesVersion, preset.groups, [], preset.id === "all",
    );
    if (!preview?.selection.enabledRuleIds.length) {
      ctrl.pushToast("error", t("rules.presetNoMatch"));
      return;
    }

    // Step A: Install local root CA first if user selected Full SNI Evasion + Local CA
    if (sniGuard && selection.sniMethod === "local_ca" && !currentSnap.ca.systemTrusted) {
      if (!isDesktop) {
        ctrl.updateDemoSnapshot((s) => ({
          ...s,
          ca: { ...s.ca, exists: true, systemTrusted: true },
        }));
      } else {
        const status = (await ctrl.runAction(
          () => desktopClient.caAction("install"),
          undefined,
          true,
        )) as CAStatus | undefined;
        if (!status?.systemTrusted) {
          ctrl.pushToast("error", t("toast.caTrustRequired"));
          return;
        }
      }
    }

    // Step B: Commit the original versioned selection once.
    if (preview.enable || preview.disable) await applyRuleSelection(preview.selection);

    // Step C: Apply protection mode & SNI strategy
    if (!isDesktop) {
      const demo = await getDemo();
      ctrl.updateDemoSnapshot((s) => {
        let next = demo.applyDemoMode(s, hostsOptimize, sniGuard);
        if (sniGuard) {
          next = demo.applyDemoStrategy(next, proxySniMode);
        }
        return next;
      });
    } else {
      const patch: Record<string, unknown> = { hostsOptimize, sniGuard };
      if (sniGuard) {
        patch.proxySniMode = proxySniMode;
      }
      await ctrl.runAction(() => patchConfigWithVersion(patch), undefined, true);
    }

    await persistOnboardingCompleted();
    setOnboardingOpen(false);
    ctrl.pushToast("success", t("toast.onboardingCompleted"));

    const refreshedSnap = ctrl.snapshotRef.current ?? currentSnap;
    if (!isDesktop || refreshedSnap.hosts.writable) {
      await startOptimization();
    }
  };

  const handleExportConfigBackup = async () => {
    const latest =
      (isDesktop ? await ctrl.fetchLatestSnapshot() : null) ?? ctrl.snapshotRef.current ?? snapshot;
    if (!latest) return;
    const bundle = buildConfigBackupBundle({
      snapshot: latest,
      desktopPrefs: ctrl.desktopPrefs,
      appVersion: APP_VERSION,
    });
    try {
      await saveTextFile("networkhelper-backup.json", stringifyConfigBackupBundle(bundle));
    } catch (error) {
      ctrl.pushToast("error", t("toast.actionFailed", {
        error: error instanceof Error ? error.message : String(error),
      }));
    }
  };

  const handleImportConfigBackup = async (file: File) => {
    const target = ctrl.snapshotRef.current ?? snapshot;
    if (!target) return;
    if (!file.size || file.size > MAX_BACKUP_JSON_BYTES) {
      ctrl.pushToast("error", t("settings.backupSize"));
      return;
    }
    let rawJson: string;
    try {
      rawJson = await file.text();
    } catch {
      ctrl.pushToast("error", t("settings.backupReadFailed"));
      return;
    }
    const parsed = parseAndValidateConfigBackup(rawJson, target);
    if (!parsed.ok) {
      ctrl.pushToast("error", t("toast.backupInvalid", { error: parsed.error }));
      return;
    }

    setImportPreview({ data: parsed.data, target });
  };

  const restoreConfigBackup = async (data: ParsedConfigBackup, target: CoreSnapshot) => {
    const latest = ctrl.snapshotRef.current ?? snapshot;
    if (!latest || latest.info.instanceId !== target.info.instanceId ||
        latest.configVersion !== target.configVersion || latest.rulesVersion !== target.rulesVersion) {
      ctrl.pushToast("error", t("settings.backupTargetChanged"));
      return;
    }
    const { coreConfigPatch, customRules, subscriptions, desktopPrefs, customPresets } = data;
    const ensureTarget = async (retry = false, version?: "configVersion" | "rulesVersion") => {
      if (!isDesktop) return;
      const current = retry ? await desktopClient.snapshot() : ctrl.snapshotRef.current;
      if (!current || current.info.instanceId !== target.info.instanceId ||
          ctrl.snapshotRef.current?.info.instanceId !== target.info.instanceId ||
          (version && current[version] !== target[version])) {
        throw new Error(t("settings.backupTargetChanged"));
      }
    };
    let restoredSettings = 0;
    let restoredRules = 0;
    let restoredSubs = 0;

    try {
      if (Object.keys(coreConfigPatch).length > 0) {
        if (!isDesktop) {
          const demo = await getDemo();
          ctrl.updateDemoSnapshot((s) => {
            let next = s;
            if (
              typeof coreConfigPatch.hostsOptimize === "boolean" ||
              typeof coreConfigPatch.sniGuard === "boolean"
            ) {
              next = demo.applyDemoMode(
                next,
                typeof coreConfigPatch.hostsOptimize === "boolean"
                  ? coreConfigPatch.hostsOptimize
                  : next.modes.hostsOptimize,
                typeof coreConfigPatch.sniGuard === "boolean"
                  ? coreConfigPatch.sniGuard
                  : next.modes.sniGuard,
              );
            }
            if (typeof coreConfigPatch.proxySniMode === "string") {
              next = demo.applyDemoStrategy(next, coreConfigPatch.proxySniMode as ProxySniMode);
            }
            return next;
          });
        } else {
          await restoreWrite(
            () => desktopClient.patchConfig({ ...coreConfigPatch, expectedVersion: target.configVersion }),
            (retry) => ensureTarget(retry, "configVersion"),
          );
        }
        restoredSettings = Object.keys(coreConfigPatch).length;
      }

      if (customRules.length) {
        if (!isDesktop) {
          const demo = await getDemo();
          ctrl.updateDemoSnapshot((s) => customRules.reduce(demo.applyDemoSaveRule, s));
        } else {
          const result = await restoreWrite(
            () => desktopClient.restoreRules({ expectedVersion: target.rulesVersion, rules: customRules }),
            (retry) => ensureTarget(retry, "rulesVersion"),
          );
          if (result?.imported !== customRules.length) {
            if (Number.isInteger(result?.imported) && result.imported > 0 && result.imported < customRules.length) {
              restoredRules = result.imported;
            }
            throw new Error(t("settings.backupRuleCount"));
          }
        }
        restoredRules = customRules.length;
      }

      for (const sub of subscriptions) {
        if (!isDesktop) {
          const demo = await getDemo();
          ctrl.updateDemoSnapshot((s) => demo.applyDemoUpsertSub(s, sub));
        } else {
          await restoreWrite(() => desktopClient.upsertSubscription(sub), ensureTarget);
        }
        restoredSubs++;
      }

      if (desktopPrefs || customPresets !== undefined) {
        // A restore may have waited for the Core write quota. Merge into live
        // preferences so fields outside the file keep their current values.
        await ensureTarget();
        const prefs = isDesktop ? await desktopClient.getPreferences() : ctrl.desktopPrefs;
        await ensureTarget();
        await ctrl.updateDesktopPrefs(
          {
            ...prefs,
            ...desktopPrefs,
            ...(customPresets === undefined ? {} : { customPresets }),
          },
          { silent: true },
        );
      }
    } catch (error) {
      ctrl.pushToast("error", t("toast.backupStopped", {
        settings: restoredSettings,
        rules: restoredRules,
        subs: restoredSubs,
        error: error instanceof Error ? error.message : String(error),
      }));
      return;
    } finally {
      if (isDesktop) await ctrl.refreshSnapshot();
    }

    if (data.skipped) {
      ctrl.pushToast(
        "warn",
        t("toast.backupImportedPartial", { detail: t("settings.backupSkipped", { count: data.skipped }) }),
      );
    } else {
      ctrl.pushToast(
        "success",
        t("toast.backupImported", { rules: restoredRules, subs: restoredSubs }),
      );
    }
  };

  const handleRemediateDiagnose = async (action: string, _report: DomainDiagnoseReport) => {
    const cur = ctrl.snapshotRef.current ?? snapshot;
    if (!cur) return;
    if (action === "enable_sni_guard") {
      if (!cur.ca.systemTrusted && !isZeroMitmPassthrough(cur)) {
        setPendingCertAction({
          kind: "mode",
          hostsOptimize: cur.modes.hostsOptimize,
          sniGuard: true,
        });
        return;
      }
      await applyModeChange(cur.modes.hostsOptimize, true);
      return;
    }
    if (action === "use_ech" || action === "use_passthrough" || action === "use_fragment") {
      const targetSni: ProxySniMode =
        action === "use_ech"
          ? "ech"
          : action === "use_passthrough"
            ? "passthrough"
            : "fragment";
      if (!isDesktop) {
        const demo = await getDemo();
        ctrl.updateDemoSnapshot((s) => {
          let next = demo.applyDemoStrategy(s, targetSni);
          if (action === "use_passthrough" || (action === "use_ech" && next.ca.systemTrusted)) {
            next = demo.applyDemoMode(next, next.modes.hostsOptimize, true);
          }
          return next;
        });
        ctrl.pushToast("success", t("toast.remediationApplied"));
        return;
      }
      const patch: Record<string, unknown> = { proxySniMode: targetSni };
      if (
        (action === "use_passthrough" || (action === "use_ech" && cur.ca.systemTrusted)) &&
        !cur.modes.sniGuard
      ) {
        patch.sniGuard = true;
      }
      await ctrl.runAction(() => patchConfigWithVersion(patch), "toast.remediationApplied");
      return;
    }
    if (action === "refresh_cdn_pool") {
      if (!isDesktop) {
        const demo = await getDemo();
        ctrl.updateDemoSnapshot((s) => demo.applyDemoRefreshPool(s));
        ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
        return;
      }
      await ctrl.runAction(() => desktopClient.cloudflareRefresh(), "toast.edgeIpsUpdated", true);
    }
  };

  const handleDoctorRemediate = async (action: DoctorRemediationAction) => {
    const cur = ctrl.snapshotRef.current ?? snapshot;
    if (!cur) return;
    if (action === "ca_install") {
      if (!isDesktop) {
        ctrl.updateDemoSnapshot((s) => ({
          ...s,
          ca: { ...s.ca, exists: true, systemTrusted: true },
        }));
        ctrl.pushToast("success", t("toast.caUpdated"));
      } else {
        await ctrl.runAction(() => desktopClient.caAction("install"), "toast.caUpdated");
      }
      await ctrl.refreshDoctor();
      return;
    }
    if (action === "proxy_start") {
      if (!cur.ca.systemTrusted && !isZeroMitmPassthrough(cur)) {
        setPendingCertAction({ kind: "proxy", action: "start" });
        return;
      }
      await applyProxyAction("start");
      await ctrl.refreshDoctor();
      return;
    }
    if (action === "redirect_install") {
      if (!isDesktop) {
        ctrl.updateDemoSnapshot((s) => ({
          ...s,
          redirect: { ...s.redirect, installed: true },
        }));
        ctrl.pushToast("success", t("toast.redirectUpdated"));
      } else {
        await ctrl.runAction(
          () => desktopClient.redirectAction("install"),
          "toast.redirectUpdated",
        );
      }
      await ctrl.refreshDoctor();
      return;
    }
    if (action === "disable_http_80") {
      if (!isDesktop) {
        ctrl.updateDemoSnapshot((s) => ({
          ...s,
          proxy: { ...s.proxy, httpListen: "", httpListenError: undefined },
        }));
        ctrl.pushToast("success", t("toast.remediationApplied"));
      } else {
        await ctrl.runAction(
          () => patchConfigWithVersion({ proxyHttpListen: "off" }),
          "toast.remediationApplied",
        );
      }
      await ctrl.refreshDoctor();
    }
  };

  return (
    <I18nContext.Provider value={i18nValue}>
      <div className="h-screen w-screen flex bg-[var(--bg)] text-[var(--text)] overflow-hidden">
        <Sidebar
          activePage={ctrl.activePage}
          onNavigate={handleNavigate}
          resolvedTheme={ctrl.resolvedTheme}
          themePref={ctrl.themePref}
          onCycleTheme={ctrl.cycleTheme}
          appVersion={APP_VERSION}
          updateAvailable={Boolean(ctrl.updateInfo?.updateAvailable)}
          updateLatestVersion={ctrl.updateInfo?.latestVersion}
          updateInstalling={ctrl.updateInstalling}
          onOpenUpdateDownload={ctrl.openUpdateDownload}
          dirtyPages={dirtyPages}
        />

        <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {/* Mid-session disconnect strip */}
          {isDesktop && !ctrl.connected && snapshot && (
            <div className="nh-banner px-6 py-2 bg-[var(--warn-soft)] text-[var(--warn)] text-[12.5px] flex items-center justify-between gap-3 border-b border-[var(--divider)] shrink-0">
              <span className="inline-flex items-center gap-2 font-medium select-text">
                <WifiOff className="w-3.5 h-3.5 shrink-0" />
                {t("common.reconnecting")}
              </span>
              <Button
                variant="secondary"
                size="sm"
                icon={<RefreshCw className="w-3 h-3" />}
                onClick={() => void ctrl.reconnect()}
              >
                {t("common.retry")}
              </Button>
            </div>
          )}

          {/* Background helper version upgrade notice */}
          {isDesktop && ctrl.serviceUpgradeNeeded && !upgradeBannerDismissed && snapshot && (
            <div className="nh-banner px-6 py-2 bg-[var(--warn-soft)] text-[var(--warn)] text-[12.5px] flex items-center justify-between gap-3 border-b border-[var(--divider)] shrink-0">
              <span className="inline-flex items-center gap-2 font-medium select-text">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {t("common.serviceUpgradeNeeded")}
              </span>
              <div className="flex items-center gap-1.5 shrink-0">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={ctrl.openManualUpdateCheck}
                >
                  {t("update.checkForUpdates")}
                </Button>
                <button
                  type="button"
                  aria-label={t("common.close")}
                  onClick={() => setUpgradeBannerDismissed(true)}
                  className="p-1 rounded hover:bg-[var(--surface-hover)] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* Startup / Unavailable State */}
          {!snapshot ? (
            <div className="nh-page flex-1 flex flex-col items-center justify-center p-8 text-center gap-4">
              <div
                className={`w-12 h-12 rounded-2xl flex items-center justify-center ${
                  ctrl.booting
                    ? "bg-[var(--primary-soft)] text-[var(--primary)] nh-boot-halo"
                    : "bg-[var(--danger-soft)] text-[var(--danger)]"
                }`}
              >
                {ctrl.booting ? (
                  <Loader2 className="w-6 h-6 animate-spin" />
                ) : (
                  <AlertCircle className="w-6 h-6" />
                )}
              </div>
              <div className="space-y-1 max-w-[420px]">
                <h2 className="text-[16px] font-semibold text-[var(--text)]">
                  {ctrl.booting ? t("common.starting") : t("common.startFailed")}
                </h2>
                <p className="text-[13px] text-[var(--text-secondary)] break-words select-text">
                  {ctrl.booting
                    ? t("common.startingDesc")
                    : ctrl.bootError || t("common.startingDesc")}
                </p>
              </div>
              {!ctrl.booting && (
                <Button
                  variant="primary"
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                  onClick={() => void ctrl.reconnect()}
                >
                  {t("common.retry")}
                </Button>
              )}
            </div>
          ) : (
            <Suspense fallback={
              <div role="status" className="flex flex-1 items-center justify-center text-[var(--muted)]">
                <Loader2 aria-label={t("common.starting")} className="h-5 w-5 animate-spin" />
              </div>
            }>
            <div
              key={ctrl.activePage}
              className="flex-1 min-h-0 overflow-hidden"
              inert={navigating}
              aria-busy={navigating}
            >
              {ctrl.activePage === "home" && (
                <HomePage
                  snapshot={snapshot}
                  backups={ctrl.backups}
                  activeJob={ctrl.activeJob}
                  hostsCommitSeq={ctrl.hostsCommitSeq}
                  onNavigate={handleNavigate}
                  onDirtyChange={handleHomeDirtyChange}
                  onSetMode={async (hostsOptimize, sniGuard) => {
                    if (
                      sniGuard &&
                      !snapshot.ca.systemTrusted &&
                      !isZeroMitmPassthrough(snapshot)
                    ) {
                      setPendingCertAction({ kind: "mode", hostsOptimize, sniGuard: true });
                      return;
                    }
                    await applyModeChange(hostsOptimize, sniGuard);
                  }}
                  onOptimize={async () => {
                    if (
                      snapshot.modes.sniGuard &&
                      !snapshot.ca.systemTrusted &&
                      !isZeroMitmPassthrough(snapshot)
                    ) {
                      setPendingCertAction({ kind: "optimize" });
                      return;
                    }
                    await startOptimization();
                  }}
                  onStop={stopOptimization}
                  onRestoreBackup={async (backupId) => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.backupRestored"));
                      return;
                    }
                    const outcome = (await ctrl.runAction(
                      () => desktopClient.restoreBackup(backupId),
                      undefined,
                      true,
                    )) as ApplyOutcome | undefined;
                    void ctrl.refreshBackups();
                    notifyApplyOutcome({
                      outcome,
                      t,
                      pushToast: ctrl.pushToast,
                      successKey: "toast.backupRestored",
                      fallbackError: "Restore failed",
                      onCommitted: ctrl.bumpHostsCommitSeq,
                      throwOnFailure: true,
                    });
                  }}
                  onPreviewBackup={handlePreviewBackup}
                  onLoadHostsRaw={async () => {
                    if (!isDesktop) return demoHostsRaw;
                    return desktopClient.hostsRaw();
                  }}
                  onSaveHostsRaw={async (opts) => {
                    if (!isDesktop) {
                      const nextDoc: HostsRawDocument = {
                        ...demoHostsRaw,
                        content: opts.content,
                        digest: `sha256:demo-${Date.now().toString(16)}`,
                        sizeBytes: new TextEncoder().encode(opts.content).length,
                      };
                      setDemoHostsRaw(nextDoc);
                      ctrl.pushToast("success", t("toast.hostsSaved"));
                      return { action: "manual", success: true, hostsCommitted: true };
                    }
                    const outcome = (await ctrl.runAction(
                      () => desktopClient.saveHostsRaw(opts),
                      undefined,
                      true,
                    )) as ApplyOutcome | undefined;
                    void ctrl.refreshBackups();
                    notifyApplyOutcome({
                      outcome,
                      t,
                      pushToast: ctrl.pushToast,
                      successKey: "toast.hostsSaved",
                      partialKey: "toast.hostsSavedPartial",
                      fallbackError: "Save failed",
                      throwOnFailure: true,
                    });
                    return outcome;
                  }}
                  onToggleProxy={async (enable) => {
                    if (
                      enable &&
                      !snapshot.ca.systemTrusted &&
                      !isZeroMitmPassthrough(snapshot)
                    ) {
                      setPendingCertAction({ kind: "proxy", action: "start" });
                      return;
                    }
                    await applyProxyAction(enable ? "start" : "stop");
                  }}
                  onCancelJob={async (jobId) => {
                    if (!isDesktop) return;
                    await ctrl.runAction(
                      () => desktopClient.cancelJob(jobId),
                      "toast.jobCanceled",
                    );
                  }}
                />
              )}

              {ctrl.activePage === "rules" && (
                <RulesPage
                  snapshot={snapshot}
                  activeJob={ctrl.activeJob}
                  focusSearchSeq={focusRulesSearchSeq}
                  customPresets={ctrl.desktopPrefs.customPresets}
                  onSaveCustomPresets={async (customPresets, action) => {
                    await ctrl.updateDesktopPrefs(
                      { ...ctrl.desktopPrefs, customPresets },
                      { silent: true },
                    );
                    ctrl.pushToast(
                      "success",
                      t(action === "save" ? "toast.presetSaved" : "toast.presetDeleted"),
                    );
                  }}
                  onProbe={async (ruleIds) => {
                    if (!isDesktop) {
                      ctrl.pushToast("info", t("common.probe"));
                      return;
                    }
                    const job = await ctrl.runAction(
                      () => desktopClient.startProbe(false, false, ruleIds),
                      undefined,
                      false,
                    );
                    if (job) ctrl.trackStartedJob(job);
                  }}
                  onCancelJob={async (jobId) => {
                    if (!isDesktop) return;
                    await ctrl.runAction(
                      () => desktopClient.cancelJob(jobId),
                      "toast.jobCanceled",
                    );
                  }}
                  onApplySelection={applyRuleSelection}
                  onSaveRule={async (rule: Rule, original, openedVersion) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoSaveRule(s, rule));
                      ctrl.pushToast("success", t("toast.ruleSaved"));
                      return;
                    }
                    if (original) {
                      const latest = ctrl.snapshotRef.current ?? snapshot;
                      const { patch, conflicts } = planRuleEdit(
                        original, rule, latest.rules.find((r) => r.id === original.id),
                      );
                      if (latest.rulesVersion < openedVersion || conflicts.length) {
                        throw new Error(t("rules.editConflict", { fields: conflicts.join(", ") || "version" }));
                      }
                      if (!Object.keys(patch).length) return;
                      await ctrl.runAction(
                        () => desktopClient.patchRule(rule.id, {
                          ...patch,
                          expectedVersion: latest.rulesVersion,
                        }),
                        "toast.ruleSaved",
                      );
                    } else {
                      await ctrl.runAction(
                        () => desktopClient.upsertRule(rule),
                        "toast.ruleSaved",
                      );
                    }
                  }}
                  onToggleRule={async (id, enabled) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        rules: s.rules.map((r) => (r.id === id ? { ...r, enabled } : r)),
                      }));
                      return;
                    }
                    await ctrl
                      .runAction(() => desktopClient.patchRule(id, { enabled }))
                      .catch(() => {});
                  }}
                  onDeleteRule={async (id) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        rules: s.rules.filter((r) => r.id !== id),
                      }));
                      ctrl.pushToast("success", t("toast.ruleDeleted"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.deleteRule(id),
                      "toast.ruleDeleted",
                    );
                  }}
                  onResetRule={async (id) => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.ruleReset"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.resetRule(id),
                      "toast.ruleReset",
                    );
                  }}
                  onResetBuiltinRules={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.rulesResetBuiltins"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.resetBuiltinRules(),
                      "toast.rulesResetBuiltins",
                    );
                  }}
                  onToggleGroup={async (group, enabled) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        rules: s.rules.map((r) =>
                          r.group === group ? { ...r, enabled } : r,
                        ),
                      }));
                      ctrl.pushToast("success", t("toast.groupUpdated"));
                      return;
                    }
                    await ctrl
                      .runAction(
                        () => desktopClient.toggleGroup(group, enabled),
                        "toast.groupUpdated",
                      )
                      .catch(() => {});
                  }}
                  onToggleAllRules={async (enabled) => {
                    const toastKey = enabled
                      ? "toast.allRulesEnabled"
                      : "toast.allRulesDisabled";
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        rules: s.rules.map((r) => ({ ...r, enabled })),
                      }));
                      ctrl.pushToast("success", t(toastKey));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.toggleGroup("*", enabled),
                      toastKey,
                    );
                  }}
                  onImportRules={async (opts: RuleImportOptions) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const res = demo.buildDemoImportResponse(snapshot.rules.length);
                      ctrl.pushToast("success", t("toast.rulesImported"));
                      return res;
                    }
                    const res = await ctrl.runAction(
                      () => desktopClient.importRules(opts),
                      undefined,
                      true,
                    );
                    const imported = res?.imported ?? 0;
                    const customIps = res?.customIpsImported ?? 0;
                    const ipFeeds = res?.ipFeedsImported ?? 0;
                    const warnings = Array.isArray(res?.warnings)
                      ? res.warnings.map((w) => String(w ?? "").trim()).filter(Boolean)
                      : [];
                    if (warnings.length > 0) {
                      ctrl.pushToast(
                        "warn",
                        `${t("toast.rulesImportedDetail", { imported, customIps, ipFeeds })} · ${warnings.join("; ")}`,
                      );
                    } else if (customIps > 0 || ipFeeds > 0) {
                      ctrl.pushToast(
                        "success",
                        t("toast.rulesImportedDetail", { imported, customIps, ipFeeds }),
                      );
                    } else {
                      ctrl.pushToast("success", t("toast.rulesImported"));
                    }
                    return res;
                  }}
                  onExportRules={async () => {
                    if (!isDesktop) {
                      await copyToClipboard(
                        JSON.stringify(snapshot.rules, null, 2),
                        t("rules.exportCopied"),
                      );
                      return;
                    }
                    try {
                      const yaml = await ctrl.runAction(
                        () => desktopClient.exportRules(),
                        undefined,
                        false,
                      );
                      if (typeof yaml === "string") {
                        await copyToClipboard(yaml, t("rules.exportCopied"));
                      }
                    } catch {
                      // error toast already displayed
                    }
                  }}
                  onSaveRulesFile={async () => {
                    if (!isDesktop) {
                      await saveTextFile(
                        "networkhelper-rules.json",
                        JSON.stringify(snapshot.rules, null, 2),
                      );
                      return;
                    }
                    try {
                      const yaml = await ctrl.runAction(
                        () => desktopClient.exportRules(),
                        undefined,
                        false,
                      );
                      if (typeof yaml === "string") {
                        await saveTextFile("networkhelper-rules.yaml", yaml);
                      }
                    } catch {
                      // error toast already displayed
                    }
                  }}
                  onUpsertSub={async (sub: Subscription) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoUpsertSub(s, sub));
                      ctrl.pushToast("success", t("toast.subSaved"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.upsertSubscription(sub),
                      "toast.subSaved",
                    );
                  }}
                  onEditSub={async (id: string, patch: SubscriptionPatch) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoPatchSub(s, id, patch));
                      ctrl.pushToast("success", t("toast.subSaved"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.patchSubscription(id, patch),
                      "toast.subSaved",
                    );
                  }}
                  onToggleSub={async (id, enabled) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoPatchSub(s, id, { enabled }));
                      return;
                    }
                    await ctrl
                      .runAction(() => desktopClient.patchSubscription(id, { enabled }))
                      .catch(() => {});
                  }}
                  onDeleteSub={async (id, removeRules = true) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) =>
                        demo.applyDemoDeleteSub(s, id, removeRules),
                      );
                      ctrl.pushToast("success", t("toast.subDeleted"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.deleteSubscription(id, removeRules),
                      "toast.subDeleted",
                    );
                  }}
                  onPreviewSub={async (id) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoSubPreview(id);
                    }
                    try {
                      return await ctrl.runAction(
                        () => desktopClient.previewSubscription(id),
                        undefined,
                        false,
                      );
                    } catch {
                      return undefined;
                    }
                  }}
                  onSyncSub={async (id, apply, force = false) => {
                    if (
                      apply &&
                      snapshot.modes.sniGuard &&
                      !snapshot.ca.systemTrusted &&
                      !isZeroMitmPassthrough(snapshot)
                    ) {
                      setPendingCertAction({ kind: "syncSub", id, apply: true, force });
                      return;
                    }
                    await executeSyncSub(id, apply, force);
                  }}
                  onSyncAll={async (force = false) => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.subSynced"));
                      return;
                    }
                    try {
                      const res = await ctrl.runAction(
                        () => desktopClient.syncAllSubscriptions(force, false),
                        undefined,
                        true,
                      );
                      if (isJobSnapshot(res)) {
                        ctrl.trackStartedJob(res);
                        return;
                      }
                      const results = Array.isArray(res) ? res : [];
                      const errs = results
                        .map((r) => {
                          if (r.error) return r.error;
                          if (r.applyOutcome) {
                            const c = classifyWithLocale(r.applyOutcome, t);
                            if (c.status === "failed") return c.detail || "Apply failed";
                          }
                          return "";
                        })
                        .filter(Boolean);
                      if (errs.length > 0) {
                        ctrl.pushToast(
                          "error",
                          t("toast.actionFailed", { error: errs.join("; ") }),
                        );
                        return;
                      }
                      const warns = results
                        .map((r) => {
                          if (r.applyOutcome) {
                            const c = classifyWithLocale(r.applyOutcome, t);
                            if (c.status === "partial") return c.detail || "partial";
                          }
                          return "";
                        })
                        .filter(Boolean);
                      if (warns.length > 0) {
                        ctrl.pushToast(
                          "warn",
                          t("toast.appliedPartial", { detail: warns.join("; ") }),
                        );
                        return;
                      }
                      ctrl.pushToast("success", t("toast.subSynced"));
                    } catch {
                      // error toast already surfaced
                    }
                  }}
                />
              )}

              {ctrl.activePage === "proxy" && (
                <ProxyPage
                  snapshot={snapshot}
                  onDirtyChange={handleProxyDirtyChange}
                  onProxyAction={async (action) => {
                    if (
                      (action === "start" || action === "restart") &&
                      !snapshot.ca.systemTrusted &&
                      !isZeroMitmPassthrough(snapshot)
                    ) {
                      setPendingCertAction({ kind: "proxy", action });
                      return;
                    }
                    await applyProxyAction(action);
                  }}
                  onChangeStrategy={async (sniMode) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoStrategy(s, sniMode));
                      ctrl.pushToast("success", t("toast.proxyUpdated"));
                      return;
                    }
                    await saveProxyPatch(snapshot, { proxySniMode: sniMode }, "toast.proxyUpdated");
                  }}
                  onCaAction={async (action) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        ca: {
                          ...s.ca,
                          exists: true,
                          systemTrusted:
                            action === "install"
                              ? true
                              : action === "remove"
                                ? false
                                : s.ca.systemTrusted,
                        },
                      }));
                      ctrl.pushToast("success", t("toast.caUpdated"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.caAction(action),
                      "toast.caUpdated",
                    );
                  }}
                  onCaRotate={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.caUpdated"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.caRotate(true),
                      "toast.caUpdated",
                    );
                  }}
                  onDownloadCaCert={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      await saveTextFile("networkhelper-root-ca.pem", demo.DEMO_CA_PEM);
                      return;
                    }
                    try {
                      const pem = await ctrl.runAction(
                        () => desktopClient.downloadCaCert(),
                        undefined,
                        false,
                      );
                      if (typeof pem === "string") {
                        await saveTextFile("networkhelper-root-ca.pem", pem);
                      }
                    } catch {
                      // error toast already surfaced
                    }
                  }}
                  onFetchFirefoxPolicy={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoFirefoxPolicy(snapshot.ca.certPath);
                    }
                    return ctrl
                      .runAction(() => desktopClient.caFirefoxPolicy(), undefined, false)
                      .catch(() => undefined);
                  }}
                  onApplyFirefoxPolicy={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const res = demo.buildDemoFirefoxPolicyApply(true);
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        ca: {
                          ...s.ca,
                          firefoxPolicyInstalled: true,
                          firefoxPolicyPath: res.path,
                        },
                      }));
                      ctrl.pushToast("success", t("toast.firefoxPolicyApplied"));
                      return res;
                    }
                    return ctrl
                      .runAction(
                        () => desktopClient.applyFirefoxPolicy(),
                        "toast.firefoxPolicyApplied",
                        true,
                      )
                      .catch(() => undefined);
                  }}
                  onRemoveFirefoxPolicy={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const res = demo.buildDemoFirefoxPolicyApply(false);
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        ca: {
                          ...s.ca,
                          firefoxPolicyInstalled: false,
                        },
                      }));
                      ctrl.pushToast("success", t("toast.firefoxPolicyRemoved"));
                      return res;
                    }
                    return ctrl
                      .runAction(
                        () => desktopClient.removeFirefoxPolicy(),
                        "toast.firefoxPolicyRemoved",
                        true,
                      )
                      .catch(() => undefined);
                  }}
                  onFetchGitCaStatus={async () => {
                    if (!isDesktop) {
                      if (demoGitCaStatus) return demoGitCaStatus;
                      const demo = await getDemo();
                      const st = demo.buildDemoGitCaStatus(false);
                      setDemoGitCaStatus(st);
                      return st;
                    }
                    return ctrl
                      .runAction(() => desktopClient.gitCaStatus(), undefined, false)
                      .catch(() => undefined);
                  }}
                  onApplyGitCaTrust={async (preferBundle) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const st = demo.buildDemoGitCaStatus(true);
                      setDemoGitCaStatus(st);
                      ctrl.pushToast("success", t("toast.gitCaApplied"));
                      return st;
                    }
                    return ctrl
                      .runAction(
                        () => desktopClient.applyGitCaTrust(preferBundle),
                        "toast.gitCaApplied",
                        false,
                      )
                      .catch(() => undefined);
                  }}
                  onRemoveGitCaTrust={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const st = demo.buildDemoGitCaStatus(false);
                      setDemoGitCaStatus(st);
                      ctrl.pushToast("success", t("toast.gitCaRemoved"));
                      return st;
                    }
                    return ctrl
                      .runAction(
                        () => desktopClient.removeGitCaTrust(),
                        "toast.gitCaRemoved",
                        false,
                      )
                      .catch(() => undefined);
                  }}
                  onFetchDevtoolsCaStatus={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoDevToolsCaStatus(demoDevtoolsCa);
                    }
                    return ctrl
                      .runAction(() => desktopClient.devtoolsCaStatus(), undefined, false)
                      .catch(() => undefined);
                  }}
                  onApplyDevtoolCa={async (tool) => {
                    const toolLabel =
                      tool === "node" ? "Node.js" : tool === "python" ? "Python" : "Cargo";
                    if (!isDesktop) {
                      const nextSet = new Set(demoDevtoolsCa);
                      nextSet.add(tool);
                      setDemoDevtoolsCa(nextSet);
                      const demo = await getDemo();
                      ctrl.pushToast("success", t("toast.devtoolCaApplied", { tool: toolLabel }));
                      return demo.buildDemoDevToolsCaStatus(nextSet);
                    }
                    const res = await ctrl
                      .runAction(() => desktopClient.applyDevtoolCa(tool), undefined, false)
                      .catch(() => undefined);
                    if (res) {
                      ctrl.pushToast("success", t("toast.devtoolCaApplied", { tool: toolLabel }));
                    }
                    return res;
                  }}
                  onRemoveDevtoolCa={async (tool) => {
                    const toolLabel =
                      tool === "node" ? "Node.js" : tool === "python" ? "Python" : "Cargo";
                    if (!isDesktop) {
                      const nextSet = new Set(demoDevtoolsCa);
                      nextSet.delete(tool);
                      setDemoDevtoolsCa(nextSet);
                      const demo = await getDemo();
                      ctrl.pushToast("success", t("toast.devtoolCaRemoved", { tool: toolLabel }));
                      return demo.buildDemoDevToolsCaStatus(nextSet);
                    }
                    const res = await ctrl
                      .runAction(() => desktopClient.removeDevtoolCa(tool), undefined, false)
                      .catch(() => undefined);
                    if (res) {
                      ctrl.pushToast("success", t("toast.devtoolCaRemoved", { tool: toolLabel }));
                    }
                    return res;
                  }}
                  onSaveForwardOptions={async (patch) => {
                    if (!isDesktop) {
                      const changes = {
                        ...(patch.proxyForwardListen !== undefined ? { forwardListen: patch.proxyForwardListen } : {}),
                        ...(patch.proxyExtraPorts !== undefined ? { extraPorts: patch.proxyExtraPorts } : {}),
                        ...(patch.proxyBlockQuic !== undefined ? { blockQuic: patch.proxyBlockQuic } : {}),
                      };
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        configVersion: s.configVersion + 1,
                        config: {
                          ...s.config,
                          proxy: {
                            ...((s.config?.proxy as Record<string, unknown> | undefined) ?? {}),
                            ...changes,
                          },
                        },
                        proxy: { ...s.proxy, ...changes, restartRequired: s.proxy.running },
                      }));
                      ctrl.pushToast("success", t("toast.proxyUpdated"));
                      return;
                    }
                    await saveProxyPatch(snapshot, patch, "toast.proxyUpdated");
                  }}
                  onRedirectAction={async (action) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        redirect: { ...s.redirect, installed: action === "install" },
                      }));
                      ctrl.pushToast("success", t("toast.redirectUpdated"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.redirectAction(action),
                      "toast.redirectUpdated",
                    );
                  }}
                  onUpdateProviderIps={async (providerId, ips) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoProviderIps(s, providerId, ips));
                      ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
                      return;
                    }
                    await saveProxyPatch(
                      snapshot, providerIpPatch(snapshot, providerId, ips), "toast.edgeIpsUpdated",
                    );
                  }}
                  onUpdateProviderSource={async (providerId, sourceUrl) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoProviderSource(s, providerId, sourceUrl));
                      ctrl.pushToast("success", t("toast.cdnSourceSaved"));
                      return;
                    }
                    await saveProxyPatch(
                      snapshot, providerSourcePatch(snapshot, providerId, sourceUrl), "toast.cdnSourceSaved",
                    );
                  }}
                  onRefreshPool={async (provider) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoRefreshPool(s, provider));
                      ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
                      return;
                    }
                    const res = (await ctrl.runAction(
                      () => desktopClient.cloudflareRefresh(provider),
                      undefined,
                      true,
                    )) as CloudflarePoolStatus | undefined;
                    let errMsg = "";
                    if (provider) {
                      const matched = res?.providers?.find((p) => p.id === provider);
                      errMsg =
                        matched?.lastError ||
                        (provider === "cloudflare" ? (res?.lastError ?? "") : "");
                    } else {
                      const errs: string[] = [];
                      for (const p of res?.providers ?? []) {
                        if (p.lastError) {
                          errs.push(`${p.name || p.id}: ${p.lastError}`);
                        }
                      }
                      if (res?.lastError && !errs.some((item) => item.includes(res.lastError!))) {
                        errs.push(res.lastError);
                      }
                      errMsg = errs.join("; ");
                    }
                    if (errMsg) {
                      ctrl.pushToast("error", t("toast.actionFailed", { error: errMsg }));
                      return;
                    }
                    ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
                  }}
                />
              )}

              {ctrl.activePage === "activity" && (
                <ActivityPage
                  isDesktop={isDesktop}
                  snapshot={snapshot}
                  backups={ctrl.backups}
                  doctor={ctrl.doctor}
                  health={ctrl.health}
                  resolvers={ctrl.resolvers}
                  logStore={ctrl.logStore}
                  desktopLogs={ctrl.desktopLogs}
                  jobRunning={Boolean(ctrl.activeJob)}
                  focusDiagnoseSeq={focusDiagnoseSeq}
                  onRunProbe={async (fresh, withSpeed, force) => {
                    if (!isDesktop) {
                      ctrl.pushToast("info", t("common.probe"));
                      return;
                    }
                    const job = await ctrl
                      .runAction(
                        () => desktopClient.startProbe(fresh, withSpeed, undefined, force),
                        undefined,
                        false,
                      )
                      .catch(() => undefined);
                    if (job) ctrl.trackStartedJob(job);
                  }}
                  onRunHealth={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.setHealth(demo.buildDemoHealthReport());
                      return;
                    }
                    const job = await ctrl
                      .runAction(() => desktopClient.startHealth(), undefined, false)
                      .catch(() => undefined);
                    if (job) ctrl.trackStartedJob(job);
                  }}
                  onRunCheckup={ctrl.refreshDoctor}
                  onTestDns={async (domain) => {
                    if (!isDesktop) return;
                    const job = await ctrl
                      .runAction(() => desktopClient.startResolvers(domain), undefined, false)
                      .catch(() => undefined);
                    if (job) ctrl.trackStartedJob(job);
                  }}
                  onDiagnoseDomain={async (domain, fresh) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoDomainDiagnose(domain, snapshot);
                    }
                    return ctrl
                      .runAction(
                        () => desktopClient.diagnoseDomain(domain, fresh),
                        undefined,
                        false,
                      )
                      .catch(() => undefined);
                  }}
                  onRemediateDiagnose={handleRemediateDiagnose}
                  onDoctorRemediate={handleDoctorRemediate}
                  onResolveDns={async (domain, fresh) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoDnsResolve(domain);
                    }
                    return ctrl
                      .runAction(
                        () => desktopClient.resolveDns(domain, fresh),
                        undefined,
                        false,
                      )
                      .catch(() => undefined);
                  }}
                  onClearDnsCache={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.dnsCacheCleared"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.clearDnsCache(),
                      "toast.dnsCacheCleared",
                      false,
                    );
                  }}
                  onFetchProxyDiagnostics={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return {
                        upstreams: demo.buildDemoProxyUpstreams().upstreams,
                        sniCache: demo.buildDemoProxySniCache().entries,
                      };
                    }
                    try {
                      const [up, sni] = await Promise.all([
                        desktopClient.proxyUpstreams(),
                        desktopClient.proxySniCache(),
                      ]);
                      return { upstreams: up.upstreams, sniCache: sni.entries };
                    } catch (e) {
                      ctrl.pushToast(
                        "error",
                        t("toast.actionFailed", {
                          error: e instanceof Error ? e.message : String(e),
                        }),
                      );
                      return undefined;
                    }
                  }}
                  onFetchProxyStats={async (limit) => {
                    if (!isDesktop) {
                      if (demoTrafficClearedRef.current) {
                        return { items: [], totalBytesIn: 0, totalBytesOut: 0, sniHits: {} };
                      }
                      const demo = await getDemo();
                      return demo.buildDemoProxyStats();
                    }
                    return ctrl
                      .runAction(() => desktopClient.proxyStats(limit), undefined, false)
                      .catch(() => undefined);
                  }}
                  onResetProxyStats={async () => {
                    if (!isDesktop) {
                      demoTrafficClearedRef.current = true;
                      ctrl.pushToast("success", t("toast.proxyStatsReset"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.resetProxyStats(),
                      "toast.proxyStatsReset",
                      false,
                    );
                  }}
                  onFetchDiagnosticsHistory={async (limit) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoDiagnosticsHistory();
                    }
                    return ctrl
                      .runAction(() => desktopClient.diagnosticsHistory(limit), undefined, false)
                      .catch(() => undefined);
                  }}
                  onFlushHosts={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      demo.buildDemoFlushResult();
                      ctrl.pushToast("success", t("toast.hostsFlushed"));
                      return;
                    }
                    const res = await ctrl.runAction(
                      () => desktopClient.flushHosts(),
                      undefined,
                      false,
                    );
                    if (res?.status === "error" || res?.error) {
                      ctrl.pushToast(
                        "error",
                        t("toast.actionFailed", { error: res.error || "Flush failed" }),
                      );
                      return;
                    }
                    ctrl.pushToast("success", t("toast.hostsFlushed"));
                  }}
                  onPreviewBackup={handlePreviewBackup}
                  onRestoreInitialHosts={async () => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        hosts: { ...s.hosts, entryCount: 0, dynamicEntryCount: 0, entries: [] },
                      }));
                      ctrl.pushToast("success", t("toast.backupRestored"));
                      return;
                    }
                    const outcome = (await ctrl.runAction(
                      () => desktopClient.restoreHosts(false, true),
                      undefined,
                      true,
                    )) as ApplyOutcome | undefined;
                    void ctrl.refreshBackups();
                    notifyApplyOutcome({
                      outcome,
                      t,
                      pushToast: ctrl.pushToast,
                      successKey: "toast.backupRestored",
                      fallbackError: "Restore failed",
                      onCommitted: ctrl.bumpHostsCommitSeq,
                    });
                  }}
                  onResetState={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      demo.buildDemoStateReset();
                      ctrl.updateDemoSnapshot((s) => ({ ...s, lastResults: [] }));
                      ctrl.pushToast("success", t("toast.stateReset"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.resetState(),
                      "toast.stateReset",
                      true,
                    );
                  }}
                  onRefreshLogs={(opts) => ctrl.refreshLogs({ limit: 500, ...opts })}
                  onResetLogFilters={ctrl.resetCoreLogFilters}
                  onRefreshDesktopLogs={() => ctrl.refreshDesktopLogs()}
                  onClearLogs={async () => {
                    const ok = await ctrl.clearLogs();
                    if (ok) ctrl.pushToast("success", t("toast.logsCleared"));
                  }}
                  onUpdateLogging={async (submission) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoLogging(s, next));
                      ctrl.pushToast("success", t("toast.loggingUpdated"));
                      return {
                        status: "saved",
                        version: snapshot.configVersion + 1,
                        values: next,
                      };
                    }
                    return saveConfigGroupWithRebase<LoggingSettingsValues>({
                      submission,
                      extract: extractLoggingSettings,
                      buildPatch: buildLoggingPatch,
                      fieldLabels: LOGGING_FIELD_LABELS,
                      successToastKey: "toast.loggingUpdated",
                    });
                  }}
                  onOpenLogsFolder={async (scope) => {
                    if (!isDesktop) return;
                    const openedPath = await ctrl
                      .runAction(() => desktopClient.openLogsFolder(scope), undefined, false)
                      .catch(() => undefined);
                    if (
                      scope === "core" &&
                      typeof openedPath === "string" &&
                      openedPath.toLowerCase().includes("core-exports")
                    ) {
                      ctrl.pushToast("info", t("toast.coreLogsExported", { path: openedPath }));
                    }
                  }}
                  onExportReport={async () => {
                    if (!isDesktop) {
                      await copyToClipboard(
                        JSON.stringify({ snapshot, logs: ctrl.logStore.getSnapshot() }, null, 2),
                        t("activity.reportCopied"),
                      );
                      return;
                    }
                    try {
                      const bundle = await ctrl.runAction(
                        () => desktopClient.supportBundle(),
                        undefined,
                        false,
                      );
                      if (bundle) {
                        await copyToClipboard(
                          JSON.stringify(bundle, null, 2),
                          t("activity.reportCopied"),
                        );
                      }
                    } catch {
                      // error toast already displayed
                    }
                  }}
                  onSaveReportFile={async () => {
                    if (!isDesktop) {
                      await saveTextFile(
                        "networkhelper-support-bundle.json",
                        JSON.stringify({ snapshot, logs: ctrl.logStore.getSnapshot() }, null, 2),
                      );
                      return;
                    }
                    try {
                      const bundle = await ctrl.runAction(
                        () => desktopClient.supportBundle(),
                        undefined,
                        false,
                      );
                      if (bundle) {
                        await saveTextFile(
                          "networkhelper-support-bundle.json",
                          JSON.stringify(bundle, null, 2),
                        );
                      }
                    } catch {
                      // error toast already displayed
                    }
                  }}
                  onSaveFilteredLogsFile={async (content, source) => {
                    await saveTextFile(`networkhelper-${source}-logs.log`, content);
                  }}
                  onDownloadCoreLogFile={async () => {
                    if (!isDesktop) {
                      const text = ctrl.logStore
                        .getSnapshot()
                        .map((e) => `${e.timestamp} [${e.level}] ${e.message}`)
                        .join("\n");
                      await saveTextFile("core.log", text);
                      return;
                    }
                    try {
                      const text = await ctrl.runAction(
                        () => desktopClient.downloadLogFile(),
                        undefined,
                        false,
                      );
                      if (typeof text === "string") {
                        await saveTextFile("core.log", text);
                      }
                    } catch {
                      // error toast already surfaced
                    }
                  }}
                  onListAudit={async (limit) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoAudit();
                    }
                    return ctrl
                      .runAction(() => desktopClient.listAudit(limit), undefined, false)
                      .catch(() => []);
                  }}
                  onListJobs={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      return demo.buildDemoJobs();
                    }
                    return ctrl
                      .runAction(() => desktopClient.listJobs(), undefined, false)
                      .catch(() => []);
                  }}
                  onCancelJob={async (jobId) => {
                    if (!isDesktop) return;
                    await ctrl.runAction(
                      () => desktopClient.cancelJob(jobId),
                      "toast.jobCanceled",
                    );
                  }}
                />
              )}

              {ctrl.activePage === "settings" && (
                <SettingsPage
                  snapshot={snapshot}
                  jobBusy={Boolean(ctrl.activeJob)}
                  themePref={ctrl.themePref}
                  onChangeTheme={ctrl.setThemePref}
                  accent={ctrl.accent}
                  onChangeAccent={ctrl.setAccent}
                  locale={ctrl.locale}
                  onChangeLocale={ctrl.setLocale}
                  desktopPrefs={ctrl.desktopPrefs}
                  onChangeDesktopPrefs={ctrl.updateDesktopPrefs}
                  onChangeDesktopLogLevel={ctrl.setDesktopLogLevel}
                  onDirtyChange={handleSettingsDirtyChange}
                  appVersion={APP_VERSION}
                  updateChecking={ctrl.updateChecking}
                  updateInstalling={ctrl.updateInstalling}
                  updateInfo={ctrl.updateInfo}
                  coreUpdateChecking={coreUpdateChecking}
                  coreUpdateInfo={coreUpdateInfo}
                  coreUpdateInstalling={coreUpdateInstalling}
                  coreUpgradeResult={coreUpgradeResult}
                  onCheckCoreUpdate={async () => {
                    setCoreUpdateChecking(true);
                    try {
                      if (!isDesktop) {
                        const demo = await getDemo();
                        setCoreUpdateInfo(
                          demo.buildDemoCoreUpdateCheck(snapshot.info?.version || "1.4.3"),
                        );
                        return;
                      }
                      const res = await ctrl.runAction(
                        () => desktopClient.checkCoreUpdate(),
                        undefined,
                        false,
                      );
                      if (res) setCoreUpdateInfo(res);
                    } catch {
                      // error toast already surfaced
                    } finally {
                      setCoreUpdateChecking(false);
                    }
                  }}
                  onInstallCoreUpdate={async (expectedVersion) => {
                    setCoreUpdateInstalling(true);
                    try {
                      if (!isDesktop) {
                        const demo = await getDemo();
                        const res = demo.buildDemoCoreUpgradeResult(
                          snapshot.info?.version || "1.4.3",
                          expectedVersion || coreUpdateInfo?.latestVersion || "1.5.0",
                        );
                        setCoreUpgradeResult(res);
                        ctrl.updateDemoSnapshot((s) => ({
                          ...s,
                          info: s.info ? { ...s.info, version: res.installedVersion } : s.info,
                        }));
                        setCoreUpdateInfo((prev) =>
                          prev
                            ? {
                                ...prev,
                                currentVersion: res.installedVersion,
                                updateAvailable: false,
                                canHotUpdate: false,
                              }
                            : prev,
                        );
                        ctrl.pushToast(
                          "success",
                          t("toast.coreUpgraded", { version: res.installedVersion }),
                        );
                        return;
                      }
                      const res = await ctrl.runAction(
                        () => desktopClient.installCoreUpdate(expectedVersion),
                        undefined,
                        true,
                      );
                      if (res) {
                        setCoreUpgradeResult(res);
                        void ctrl.refreshServiceStatus();
                        if (res.rolledBack) {
                          ctrl.pushToast(
                            "warn",
                            t("toast.coreUpgradeRolledBack", { detail: res.message }),
                          );
                        } else if (res.upgraded) {
                          setCoreUpdateInfo((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  currentVersion: res.installedVersion,
                                  updateAvailable: false,
                                  canHotUpdate: false,
                                }
                              : prev,
                          );
                          ctrl.pushToast(
                            "success",
                            t("toast.coreUpgraded", { version: res.installedVersion }),
                          );
                        }
                      }
                    } catch {
                      // error toast already surfaced
                    } finally {
                      setCoreUpdateInstalling(false);
                    }
                  }}
                  onApplySystemDns={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const res = demo.buildDemoSystemDnsResult(true);
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        dnsServer: s.dnsServer
                          ? {
                              ...s.dnsServer,
                              systemDnsActive: true,
                              systemDnsInterfaces: res.interfaces ?? ["Ethernet"],
                              systemDnsError: undefined,
                            }
                          : s.dnsServer,
                      }));
                      ctrl.pushToast("success", t("toast.systemDnsApplied"));
                      return res;
                    }
                    const res = await ctrl
                      .runAction(() => desktopClient.applySystemDns(), undefined, true)
                      .catch(() => undefined);
                    if (res?.error) {
                      ctrl.pushToast("error", t("toast.actionFailed", { error: res.error }));
                    } else if (res) {
                      ctrl.pushToast("success", t("toast.systemDnsApplied"));
                    }
                    return res;
                  }}
                  onRestoreSystemDns={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const res = demo.buildDemoSystemDnsResult(false);
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        dnsServer: s.dnsServer
                          ? {
                              ...s.dnsServer,
                              systemDnsActive: false,
                              systemDnsInterfaces: [],
                              systemDnsError: undefined,
                            }
                          : s.dnsServer,
                      }));
                      ctrl.pushToast("success", t("toast.systemDnsRestored"));
                      return res;
                    }
                    const res = await ctrl
                      .runAction(() => desktopClient.restoreSystemDns(), undefined, true)
                      .catch(() => undefined);
                    if (res?.error) {
                      ctrl.pushToast("error", t("toast.actionFailed", { error: res.error }));
                    } else if (res) {
                      ctrl.pushToast("success", t("toast.systemDnsRestored"));
                    }
                    return res;
                  }}
                  onFetchNetworkInterfaces={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const cfg = (snapshot.config as { outboundInterface?: string } | undefined)
                        ?.outboundInterface;
                      return demo.buildDemoNetworkInterfaces(cfg);
                    }
                    return ctrl
                      .runAction(() => desktopClient.networkInterfaces(), undefined, false)
                      .catch(() => undefined);
                  }}
                  autoInstallUpdates={ctrl.autoInstallUpdates}
                  onChangeAutoInstallUpdates={ctrl.setAutoInstallUpdates}
                  onCheckUpdates={ctrl.openManualUpdateCheck}
                  onOpenUpdateDownload={ctrl.openUpdateDownload}
                  serviceStatus={ctrl.serviceStatus}
                  onExportBackup={handleExportConfigBackup}
                  onImportBackup={handleImportConfigBackup}
                  onOpenSetupGuide={() => setOnboardingOpen(true)}
                  onRestartCore={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.coreRestarted"));
                      return;
                    }
                    const status = await ctrl.runAction(
                      () => desktopClient.engineRestartCore(),
                      "toast.coreRestarted",
                      true,
                    );
                    if (status && typeof status === "object") {
                      ctrl.setServiceStatus(status);
                    } else {
                      void ctrl.refreshServiceStatus();
                    }
                  }}
                  onSaveScheduler={async (submission) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoScheduler(s, next));
                      ctrl.pushToast("success", t("toast.automationSaved"));
                      return {
                        status: "saved",
                        version: snapshot.configVersion + 1,
                        values: next,
                      };
                    }
                    return saveConfigGroupWithRebase<SchedulerSettingsValues>({
                      submission,
                      extract: extractSchedulerSettings,
                      buildPatch: buildSchedulerPatch,
                      fieldLabels: SCHED_FIELD_LABELS,
                      successToastKey: "toast.automationSaved",
                      validateRebased: (merged) =>
                        merged.autoStart &&
                        merged.refreshIntervalSec === 0 &&
                        merged.healthCheckSec === 0
                          ? "settings.validationSchedBothZero"
                          : null,
                      afterPatch: async ({ diff, appliedValues, latestSnapshot }) => {
                        if (!latestSnapshot.scheduler.running) {
                          return;
                        }
                        if (
                          appliedValues.refreshIntervalSec === 0 &&
                          appliedValues.healthCheckSec === 0
                        ) {
                          await desktopClient.schedulerAction("stop");
                          return;
                        }
                        const isRuntimeRetry = Object.keys(diff).length === 0;
                        const intervalDrifted =
                          latestSnapshot.scheduler.refreshIntervalSec !==
                            appliedValues.refreshIntervalSec ||
                          latestSnapshot.scheduler.healthCheckSec !== appliedValues.healthCheckSec;
                        if (
                          diff.refreshIntervalSec !== undefined ||
                          diff.healthCheckSec !== undefined ||
                          (isRuntimeRetry && intervalDrifted)
                        ) {
                          await desktopClient.schedulerAction("stop");
                          await desktopClient.schedulerAction("start", {
                            refreshIntervalSec: appliedValues.refreshIntervalSec,
                            healthCheckSec: appliedValues.healthCheckSec,
                          });
                        }
                      },
                    });
                  }}
                  onToggleSchedulerRuntime={async (start) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        scheduler: {
                          ...s.scheduler,
                          running: start,
                        },
                      }));
                      ctrl.pushToast("success", t("toast.schedulerUpdated"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.schedulerAction(start ? "start" : "stop"),
                      "toast.schedulerUpdated",
                    );
                  }}
                  onSaveSpeedTest={async (submission) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoSpeedTest(s, next));
                      ctrl.pushToast("success", t("toast.automationSaved"));
                      return {
                        status: "saved",
                        version: snapshot.configVersion + 1,
                        values: next,
                      };
                    }
                    return saveConfigGroupWithRebase<SpeedTestSettingsValues>({
                      submission,
                      extract: extractSpeedTestSettings,
                      buildPatch: buildSpeedTestPatch,
                      fieldLabels: SPEED_FIELD_LABELS,
                      successToastKey: "toast.automationSaved",
                    });
                  }}
                  onSpeedTestRuntimeAction={async (action) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        speedTestSchedule: s.speedTestSchedule
                          ? { ...s.speedTestSchedule, running: action === "start" }
                          : undefined,
                      }));
                      ctrl.pushToast("success", t("toast.speedTestScheduleUpdated"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.speedTestAction(action),
                      "toast.speedTestScheduleUpdated",
                    );
                  }}
                  onRunSpeedTestNow={async () => {
                    if (!isDesktop) {
                      const nowIso = new Date().toISOString();
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        speedTestSchedule: {
                          running: s.speedTestSchedule?.running ?? false,
                          enabled: s.speedTestSchedule?.enabled ?? false,
                          intervalSec: s.speedTestSchedule?.intervalSec ?? 3600,
                          applyOnSuccess: s.speedTestSchedule?.applyOnSuccess ?? false,
                          runCount: (s.speedTestSchedule?.runCount ?? 0) + 1,
                          lastRunAt: nowIso,
                          nextRunAt: s.speedTestSchedule?.nextRunAt,
                          lastAvgKBps: 15240.0,
                          lastMaxKBps: 25120.4,
                          lastError: undefined,
                          recentEvents: s.speedTestSchedule?.recentEvents ?? [],
                        },
                      }));
                      ctrl.pushToast("info", t("toast.speedTestStarted"));
                      return;
                    }
                    const job = await ctrl.runAction(
                      () => desktopClient.speedTestAction("run"),
                      "toast.speedTestStarted",
                      false,
                    );
                    if (isJobSnapshot(job)) ctrl.trackStartedJob(job);
                  }}
                  onSaveIpUpdate={async (submission) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoIpUpdate(s, next));
                      ctrl.pushToast("success", t("toast.automationSaved"));
                      return {
                        status: "saved",
                        version: snapshot.configVersion + 1,
                        values: next,
                      };
                    }
                    return saveConfigGroupWithRebase<IpAutoUpdateSettingsValues>({
                      submission,
                      extract: extractIpAutoUpdateSettings,
                      buildPatch: buildIpAutoUpdatePatch,
                      fieldLabels: IP_FIELD_LABELS,
                      successToastKey: "toast.automationSaved",
                    });
                  }}
                  onToggleIpUpdateRuntime={async (start) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        ipAutoUpdate: s.ipAutoUpdate
                          ? { ...s.ipAutoUpdate, running: start }
                          : undefined,
                      }));
                      ctrl.pushToast("success", t("toast.ipUpdateUpdated"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.ipUpdateAction(start ? "start" : "stop"),
                      "toast.ipUpdateUpdated",
                    );
                  }}
                  onRunIpUpdateNow={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
                      return;
                    }
                    const res = await ctrl.runAction(
                      () => desktopClient.ipUpdateAction("run"),
                      undefined,
                      true,
                    );
                    if (isJobSnapshot(res)) {
                      ctrl.trackStartedJob(res);
                      return;
                    }
                    const status = res as IPAutoUpdateStatus | undefined;
                    if (status?.lastError) {
                      ctrl.pushToast("error", t("toast.actionFailed", { error: status.lastError }));
                      return;
                    }
                    ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
                  }}
                  onSaveResolvers={async ({ resolvers, fallbackToSystem }, changes, version) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        configVersion: s.configVersion + 1,
                        config: {
                          ...s.config,
                          resolvers,
                          fallbackToSystem,
                        },
                      }));
                      ctrl.pushToast("success", t("toast.resolversSaved"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.patchConfig({ ...changes, expectedVersion: version }),
                      "toast.resolversSaved",
                    );
                  }}
                  onSaveProbeTuning={async (values: ProbeTuningSettingsValues, changes, version) => {
                    const patch = buildProbeTuningPatch(changes);
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        configVersion: s.configVersion + 1,
                        config: {
                          ...s.config,
                          probe: {
                            ...((s.config?.probe as Record<string, unknown> | undefined) ?? {}),
                            timeoutMs: values.timeoutMs,
                            concurrency: values.concurrency,
                            samples: values.samples,
                            rounds: values.rounds,
                            icmp: values.icmp,
                            tlsCheck: values.tlsCheck,
                          },
                          score: {
                            latencyWeight: values.latencyWeight,
                            speedWeight: values.speedWeight,
                          },
                          hosts: {
                            ...((s.config?.hosts as Record<string, unknown> | undefined) ?? {}),
                            dualStackLoopback: values.dualStackLoopback,
                          },
                          proxy: {
                            ...((s.config?.proxy as Record<string, unknown> | undefined) ?? {}),
                            allowAll: values.proxyAllowAll,
                            allowedDomains: values.proxyAllowedDomains,
                          },
                        },
                        proxy: {
                          ...s.proxy,
                          allowAll: values.proxyAllowAll,
                        },
                      }));
                      ctrl.pushToast("success", t("toast.probeTuningSaved"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.patchConfig({ ...patch, expectedVersion: version }),
                      "toast.probeTuningSaved",
                    );
                  }}
                  onSaveAlerts={async (alertsPatch: AlertsPatch, version) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => {
                        const prevAlerts =
                          (s.config?.alerts as Record<string, unknown> | undefined) ?? {};
                        const nextTokenConfigured =
                          alertsPatch.token !== undefined
                            ? alertsPatch.token.length > 0
                            : Boolean(s.alerts?.tokenConfigured ?? prevAlerts.tokenConfigured);
                        return {
                          ...s,
                          configVersion: s.configVersion + 1,
                          config: {
                            ...s.config,
                            alerts: {
                              ...prevAlerts,
                              enabled: alertsPatch.enabled ?? prevAlerts.enabled,
                              provider: alertsPatch.provider ?? prevAlerts.provider,
                              url: alertsPatch.url ?? prevAlerts.url,
                              chatId: alertsPatch.chatId ?? prevAlerts.chatId,
                              events: alertsPatch.events ?? prevAlerts.events,
                              cooldownSec: alertsPatch.cooldownSec ?? prevAlerts.cooldownSec,
                              tokenConfigured: nextTokenConfigured,
                            },
                          },
                          alerts: {
                            enabled: Boolean(alertsPatch.enabled ?? s.alerts?.enabled ?? false),
                            provider: String(alertsPatch.provider ?? s.alerts?.provider ?? "webhook"),
                            urlConfigured: Boolean((alertsPatch.url ?? prevAlerts.url) || alertsPatch.provider === "telegram"),
                            tokenConfigured: nextTokenConfigured,
                            sentCount: s.alerts?.sentCount ?? 0,
                            failedCount: s.alerts?.failedCount ?? 0,
                            lastSentAt: s.alerts?.lastSentAt,
                            lastError: s.alerts?.lastError,
                          },
                        };
                      });
                      ctrl.pushToast("success", t("toast.alertsSaved"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.patchConfig({ alerts: alertsPatch, expectedVersion: version }),
                      "toast.alertsSaved",
                    );
                  }}
                  onTestAlert={async () => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const res = demo.buildDemoAlertTest(snapshot.alerts?.provider);
                      ctrl.pushToast(
                        "success",
                        t("toast.alertTestSuccess", {
                          provider: res.provider || "webhook",
                          status: res.statusCode ?? 200,
                        }),
                      );
                      return res;
                    }
                    const res = (await ctrl.runAction(
                      () => desktopClient.alertsTest(),
                      undefined,
                      true,
                    )) as AlertTestResponse | undefined;
                    if (res?.sent) {
                      ctrl.pushToast(
                        "success",
                        t("toast.alertTestSuccess", {
                          provider: res.provider || "webhook",
                          status: res.statusCode ?? 200,
                        }),
                      );
                    } else if (res) {
                      ctrl.pushToast(
                        "error",
                        t("toast.alertTestFailed", { error: res.error || "failed" }),
                      );
                    }
                    return res;
                  }}
                  onSaveAdvanced={async (submission) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoAdvanced(s, next));
                      ctrl.pushToast("success", t("toast.automationSaved"));
                      return {
                        status: "saved",
                        version: snapshot.configVersion + 1,
                        values: next,
                      };
                    }
                    return saveConfigGroupWithRebase<AdvancedSettingsValues>({
                      submission,
                      extract: extractAdvancedSettings,
                      buildPatch: buildAdvancedPatch,
                      fieldLabels: ADV_FIELD_LABELS,
                      successToastKey: "toast.automationSaved",
                      validateRebased: (merged) => {
                        if (
                          doLoopbackListenAddrsCollide(merged.proxyListen, merged.proxyHttpListen)
                        ) {
                          return "settings.validationProxyListenCollision";
                        }
                        if (
                          merged.dnsAutoConfigureSystemDns &&
                          !isValidSystemDnsListen(merged.dnsServerListen)
                        ) {
                          return "settings.validationDnsSystemPort53";
                        }
                        return null;
                      },
                    });
                  }}
                />
              )}
            </div>
            </Suspense>
          )}
        </main>
      </div>

      <ConfirmDialog
        open={Boolean(pendingCertAction)}
        title={t("proxy.certRequiredTitle")}
        description={t("proxy.certRequiredDesc")}
        confirmLabel={t("proxy.certInstallAndEnable")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        loading={installingCert}
        onClose={() => {
          if (!installingCert) setPendingCertAction(null);
        }}
        onConfirm={handleConfirmCertInstall}
      />

      <ConfirmDialog
        open={Boolean(pendingNavPage)}
        title={t("common.unsavedNavTitle")}
        description={t("common.unsavedNavDesc")}
        confirmLabel={t("common.unsavedNavConfirm")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        onClose={() => setPendingNavPage(null)}
        onConfirm={() => {
          const target = pendingNavPage;
          setPendingNavPage(null);
          markPageDirty(ctrl.activePage, false);
          if (target) startNavigation(() => ctrl.setActivePage(target));
        }}
      />

      <ConfirmDialog
        open={Boolean(ctrl.forceApplyPrompt)}
        title={t("preview.forceApplyTitle")}
        description={ctrl.forceApplyPrompt ?? ""}
        confirmLabel={t("preview.forceApply")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        onClose={() => ctrl.setForceApplyPrompt(null)}
        onConfirm={async () => {
          ctrl.setForceApplyPrompt(null);
          if (!isDesktop) {
            const demo = await getDemo();
            ctrl.updateDemoSnapshot((s) => demo.applyDemoOptimization(s));
            ctrl.pushToast("success", t("toast.appliedSuccess"));
            return;
          }
          const job = await ctrl.runAction(
            () => desktopClient.startApply(true, false, undefined, true),
            undefined,
            false,
          );
          if (job) ctrl.trackStartedJob(job);
        }}
      />

      {importPreview && (
        <ConfirmDialog
          open
          title={t("settings.backupImport")}
          description={t("settings.backupReview", {
            settings: Object.keys(importPreview.data.coreConfigPatch).length,
            rules: importPreview.data.customRules.length,
            subs: importPreview.data.subscriptions.length,
            presets: importPreview.data.customPresets?.length ?? "—",
            skipped: importPreview.data.skipped,
            prefs: importPreview.data.desktopPrefs ? t("settings.backupIncludesPrefs") : "",
          })}
          confirmLabel={t("settings.backupImport")}
          cancelLabel={t("common.cancel")}
          closeLabel={t("common.close")}
          loading={importingBackup}
          onClose={() => { if (!importingBackup) setImportPreview(null); }}
          onConfirm={async () => {
            if (importingBackup) return;
            setImportingBackup(true);
            try {
              await restoreConfigBackup(importPreview.data, importPreview.target);
            } finally {
              setImportingBackup(false);
              setImportPreview(null);
            }
          }}
        />
      )}
      <BackupPreviewModal
        backup={previewBackup}
        onClose={() => setPreviewBackup(null)}
        onSaveFile={saveTextFile}
      />

      {snapshot && (
        <OnboardingModal
          open={onboardingOpen}
          snapshot={snapshot}
          onRecheck={async () => {
            if (isDesktop) {
              await ctrl.refreshSnapshot();
            }
          }}
          onComplete={handleCompleteOnboarding}
          onSkip={handleSkipOnboarding}
          onClose={() => void handleSkipOnboarding()}
        />
      )}

      <UpdateModal
        open={ctrl.updateModalOpen}
        appVersion={APP_VERSION}
        checking={ctrl.updateChecking}
        installing={ctrl.updateInstalling}
        updateInfo={ctrl.updateInfo}
        updateError={ctrl.updateError}
        progress={ctrl.updateProgress}
        lastInstallResult={ctrl.lastInstallResult}
        onCheckNow={() => ctrl.checkForUpdates({ silent: false, currentVersion: APP_VERSION })}
        onDownloadAndInstall={() => ctrl.installUpdate(ctrl.updateInfo?.latestVersion)}
        onCancelDownload={ctrl.cancelUpdateDownload}
        onClose={() => {
          if (!ctrl.updateInstalling) ctrl.setUpdateModalOpen(false);
        }}
      />

      <ToastStack
        items={ctrl.toasts}
        onDismiss={ctrl.dismissToast}
        dismissLabel={t("common.close")}
      />
    </I18nContext.Provider>
  );
}

export default App;
