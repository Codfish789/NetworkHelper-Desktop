import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, AlertTriangle, Loader2, RefreshCw, WifiOff, X } from "lucide-react";
import { I18nContext, type LocaleCode, type TranslationKey } from "./i18n";
import { useAppController } from "./state/useAppController";
import { desktopClient, type RuleImportOptions } from "./services/client";
import { DEMO_HOSTS_RAW } from "./services/demoData";
import { Sidebar } from "./components/layout/Sidebar";
import { Button, ConfirmDialog, ToastStack } from "./components/ui";
import { UpdateModal } from "./components/modals/UpdateModal";
import { BackupPreviewModal } from "./components/modals/BackupPreviewModal";
import { HomePage } from "./pages/HomePage";
import { RulesPage } from "./pages/RulesPage";
import { ProxyPage } from "./pages/ProxyPage";
import { ActivityPage } from "./pages/ActivityPage";
import { SettingsPage } from "./pages/SettingsPage";
import { classifyWithLocale, notifyApplyOutcome } from "./utils/applyOutcomeToast";
import {
  buildAdvancedPatch,
  buildIpAutoUpdatePatch,
  buildLoggingPatch,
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
  type SchedulerSettingsValues,
  type SpeedTestSettingsValues,
} from "./utils/configDraft";
import { doLoopbackListenAddrsCollide } from "./utils/validation";
import type {
  ApplyOutcome,
  CAStatus,
  CloudflarePoolStatus,
  CoreSnapshot,
  HostsBackupDocument,
  HostsRawDocument,
  IPAutoUpdateStatus,
  JobSnapshot,
  NavPage,
  Rule,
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

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.7.3";

let demoModPromise: Promise<typeof import("./services/demoClient")> | null = null;
function getDemo() {
  return (demoModPromise ??= import("./services/demoClient"));
}

function isJobSnapshot(val: unknown): val is JobSnapshot {
  return Boolean(
    val && typeof val === "object" && typeof (val as JobSnapshot).jobId === "string",
  );
}

type PendingCertAction =
  | { kind: "mode"; hostsOptimize: boolean; sniGuard: boolean }
  | { kind: "proxy"; action: "start" | "restart" }
  | { kind: "optimize" }
  | { kind: "syncSub"; id: string; apply: boolean; force?: boolean };

export function App() {
  const ctrl = useAppController();
  const { t, snapshot, isDesktop } = ctrl;
  const [pendingCertAction, setPendingCertAction] = useState<PendingCertAction | null>(null);
  const [installingCert, setInstallingCert] = useState(false);
  const [previewBackup, setPreviewBackup] = useState<HostsBackupDocument | null>(null);
  const [upgradeBannerDismissed, setUpgradeBannerDismissed] = useState(false);
  const [dirtyPages, setDirtyPages] = useState<Set<NavPage>>(() => new Set());
  const [pendingNavPage, setPendingNavPage] = useState<NavPage | null>(null);
  const [demoHostsRaw, setDemoHostsRaw] = useState<HostsRawDocument>(() => ({
    ...DEMO_HOSTS_RAW,
  }));

  useEffect(() => {
    if (ctrl.trayCertAction) {
      setPendingCertAction({ kind: "optimize" });
      ctrl.clearTrayCertAction();
    }
  }, [ctrl.trayCertAction, ctrl.clearTrayCertAction]);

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

  const handleSettingsDirtyChange = useCallback(
    (dirty: boolean) => markPageDirty("settings", dirty),
    [markPageDirty],
  );

  const handleNavigate = useCallback(
    (next: NavPage) => {
      if (next === ctrl.activePage) return;
      if (dirtyPages.has(ctrl.activePage)) {
        setPendingNavPage(next);
        return;
      }
      ctrl.setActivePage(next);
    },
    [ctrl, dirtyPages],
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
            <div key={ctrl.activePage} className="flex-1 min-h-0 overflow-hidden">
              {ctrl.activePage === "home" && (
                <HomePage
                  snapshot={snapshot}
                  backups={ctrl.backups}
                  activeJob={ctrl.activeJob}
                  hostsCommitSeq={ctrl.hostsCommitSeq}
                  onNavigate={handleNavigate}
                  onDirtyChange={handleHomeDirtyChange}
                  onSetMode={async (hostsOptimize, sniGuard) => {
                    if (sniGuard && !snapshot.ca.systemTrusted) {
                      setPendingCertAction({ kind: "mode", hostsOptimize, sniGuard: true });
                      return;
                    }
                    await applyModeChange(hostsOptimize, sniGuard);
                  }}
                  onOptimize={async () => {
                    if (snapshot.modes.sniGuard && !snapshot.ca.systemTrusted) {
                      setPendingCertAction({ kind: "optimize" });
                      return;
                    }
                    await startOptimization();
                  }}
                  onStop={async () => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        hosts: { ...s.hosts, entryCount: 0, entries: [] },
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
                  }}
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
                    if (enable && !snapshot.ca.systemTrusted) {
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
                  onSaveRule={async (rule: Rule, isEdit: boolean) => {
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) => demo.applyDemoSaveRule(s, rule));
                      ctrl.pushToast("success", t("toast.ruleSaved"));
                      return;
                    }
                    if (isEdit) {
                      const patch: Record<string, unknown> = {
                        name: rule.name,
                        group: rule.group,
                        enabled: rule.enabled,
                        domains: rule.domains,
                        resolveDomains: rule.resolveDomains ?? [],
                        staticIPs: rule.staticIPs ?? [],
                        forceCloudflare: Boolean(rule.forceCloudflare),
                        probeUrl: rule.probeUrl ?? "",
                        note: rule.note ?? "",
                        port: typeof rule.port === "number" ? rule.port : 0,
                      };
                      await ctrl.runAction(
                        () => desktopClient.patchRule(rule.id, patch),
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
                    if (apply && snapshot.modes.sniGuard && !snapshot.ca.systemTrusted) {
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
                  onProxyAction={async (action) => {
                    if (
                      (action === "start" || action === "restart") &&
                      !snapshot.ca.systemTrusted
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
                    await ctrl.runAction(
                      () => patchConfigWithVersion({ proxySniMode: sniMode }),
                      "toast.proxyUpdated",
                    );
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
                    const nextMap: Record<string, string[]> = {};
                    const cfgProbe = snapshot.config?.probe as
                      | { cdnCustomIPs?: Record<string, unknown> }
                      | undefined;
                    if (cfgProbe?.cdnCustomIPs && typeof cfgProbe.cdnCustomIPs === "object") {
                      for (const [key, val] of Object.entries(cfgProbe.cdnCustomIPs)) {
                        if (Array.isArray(val)) {
                          const list = val.filter(
                            (x): x is string => typeof x === "string" && x.trim().length > 0,
                          );
                          if (list.length > 0) nextMap[key] = list;
                        }
                      }
                    }
                    const currentProviders = snapshot.cloudflare.providers ?? [];
                    for (const p of currentProviders) {
                      const list = p.id === providerId ? ips : (p.customIps ?? []);
                      if (list.length > 0) nextMap[p.id] = list;
                      else delete nextMap[p.id];
                    }
                    if (ips.length > 0) {
                      nextMap[providerId] = ips;
                    } else {
                      delete nextMap[providerId];
                    }
                    if (!isDesktop) {
                      const demo = await getDemo();
                      ctrl.updateDemoSnapshot((s) =>
                        demo.applyDemoProviderIps(s, providerId, ips),
                      );
                      ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
                      return;
                    }
                    const patch: Record<string, unknown> = { cdnCustomIPs: nextMap };
                    if (providerId === "cloudflare") {
                      patch.cloudflareCustomIPs = ips;
                    }
                    await ctrl.runAction(
                      () => patchConfigWithVersion(patch),
                      "toast.edgeIpsUpdated",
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
                        hosts: { ...s.hosts, entryCount: 0, entries: [] },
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
                  autoInstallUpdates={ctrl.autoInstallUpdates}
                  onChangeAutoInstallUpdates={ctrl.setAutoInstallUpdates}
                  onCheckUpdates={ctrl.openManualUpdateCheck}
                  onOpenUpdateDownload={ctrl.openUpdateDownload}
                  serviceStatus={ctrl.serviceStatus}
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
                      validateRebased: (merged) =>
                        doLoopbackListenAddrsCollide(merged.proxyListen, merged.proxyHttpListen)
                          ? "settings.validationProxyListenCollision"
                          : null,
                    });
                  }}
                />
              )}
            </div>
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
          if (target) ctrl.setActivePage(target);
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

      <BackupPreviewModal
        backup={previewBackup}
        onClose={() => setPreviewBackup(null)}
        onSaveFile={saveTextFile}
      />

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
