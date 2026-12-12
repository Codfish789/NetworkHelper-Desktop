import { useEffect, useState } from "react";
import { AlertCircle, Loader2, RefreshCw, WifiOff } from "lucide-react";
import { I18nContext, type TranslationKey } from "./i18n";
import {
  classifyApplyOutcome,
  useAppController,
} from "./state/useAppController";
import { desktopClient, type RuleImportOptions } from "./services/client";
import { DEMO_HOST_ENTRIES, DEMO_HOSTS_RAW } from "./services/demoData";
import { Sidebar } from "./components/layout/Sidebar";
import { Button, ConfirmDialog, ToastStack } from "./components/ui";
import { PreviewApplyModal } from "./components/modals/PreviewApplyModal";
import { UpdateModal } from "./components/modals/UpdateModal";
import { HomePage } from "./pages/HomePage";
import { RulesPage } from "./pages/RulesPage";
import { ProxyPage } from "./pages/ProxyPage";
import { ActivityPage } from "./pages/ActivityPage";
import { SettingsPage } from "./pages/SettingsPage";
import {
  buildIpAutoUpdatePatch,
  buildLoggingPatch,
  buildSchedulerPatch,
  buildSpeedTestPatch,
  diffFields,
  extractIpAutoUpdateSettings,
  extractLoggingSettings,
  extractSchedulerSettings,
  extractSpeedTestSettings,
  hasDiff,
  isVersionConflictError,
  reconcileConfigConflict,
  type ConfigGroupSubmission,
  type ConfigSaveResult,
  type IpAutoUpdateSettingsValues,
  type LoggingSettingsValues,
  type SchedulerSettingsValues,
  type SpeedTestSettingsValues,
} from "./utils/configDraft";
import type {
  ApplyOutcome,
  CAStatus,
  CloudflarePoolStatus,
  CoreSnapshot,
  HostsRawDocument,
  IPAutoUpdateStatus,
  Rule,
  Subscription,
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

const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.5.7";

type PendingCertAction =
  | { kind: "mode"; hostsOptimize: boolean; sniGuard: boolean }
  | { kind: "proxy"; action: "start" | "restart" }
  | { kind: "optimize" }
  | { kind: "syncSub"; id: string; apply: boolean };

export function App() {
  const ctrl = useAppController();
  const { t, snapshot, isDesktop } = ctrl;
  const [pendingCertAction, setPendingCertAction] = useState<PendingCertAction | null>(null);
  const [installingCert, setInstallingCert] = useState(false);
  const [demoHostsRaw, setDemoHostsRaw] = useState<HostsRawDocument>(() => ({
    ...DEMO_HOSTS_RAW,
  }));

  useEffect(() => {
    if (ctrl.trayCertAction) {
      setPendingCertAction({ kind: "optimize" });
      ctrl.clearTrayCertAction();
    }
  }, [ctrl.trayCertAction, ctrl.clearTrayCertAction]);

  const patchConfigWithVersion = (patch: Record<string, unknown>) => {
    const ver = ctrl.snapshotRef.current?.configVersion ?? snapshot?.configVersion;
    const payload = typeof ver === "number" ? { expectedVersion: ver, ...patch } : patch;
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
    let curBaseVersion = opts.submission.baseVersion;
    let curBase = opts.submission.baseValues;
    let curDraft = opts.submission.draftValues;

    for (let attempt = 0; attempt <= MAX_CONFIG_CONFLICT_REBASES; attempt++) {
      const diff = diffFields(curBase, curDraft);
      if (!hasDiff(diff)) {
        const latest = (await ctrl.fetchLatestSnapshot()) ?? ctrl.snapshotRef.current;
        return {
          status: "saved",
          version: latest?.configVersion ?? curBaseVersion,
          values: latest ? opts.extract(latest) : curDraft,
        };
      }

      const patchBody = opts.buildPatch(diff);
      const payload: Record<string, unknown> = {
        expectedVersion: curBaseVersion,
        ...patchBody,
      };

      try {
        await desktopClient.patchConfig(payload);
        const latest = (await ctrl.fetchLatestSnapshot()) ?? ctrl.snapshotRef.current;
        if (opts.afterPatch && latest) {
          await opts.afterPatch({
            diff,
            appliedValues: curDraft,
            latestSnapshot: latest,
          });
          await ctrl.fetchLatestSnapshot();
        }
        const finalSnap = ctrl.snapshotRef.current ?? latest;
        ctrl.pushToast("success", t(opts.successToastKey));
        return {
          status: "saved",
          version: finalSnap?.configVersion ?? curBaseVersion + 1,
          values: finalSnap ? opts.extract(finalSnap) : curDraft,
        };
      } catch (err) {
        if (!isVersionConflictError(err)) {
          const msg = err instanceof Error ? err.message : String(err);
          ctrl.pushToast("error", t("toast.actionFailed", { error: msg }));
          throw err;
        }

        const freshSnap = await ctrl.fetchLatestSnapshot();
        if (!freshSnap) {
          const msg = err instanceof Error ? err.message : String(err);
          ctrl.pushToast("error", t("toast.actionFailed", { error: msg }));
          throw err;
        }

        const remoteVersion = freshSnap.configVersion;
        const remoteValues = opts.extract(freshSnap);
        const reconciled = reconcileConfigConflict(curBase, curDraft, remoteValues);

        if (reconciled.kind === "conflict") {
          const fieldsText = reconciled.conflictingFields
            .map((f) => t(opts.fieldLabels[f]))
            .join(", ");
          ctrl.pushToast("warn", t("toast.settingsConflict", { fields: fieldsText }));
          return {
            status: "conflict",
            baseVersion: remoteVersion,
            baseValues: remoteValues,
            mergedDraft: reconciled.mergedDraft,
            conflictingFields: reconciled.conflictingFields,
          };
        }

        if (reconciled.kind === "noop") {
          ctrl.pushToast("success", t(opts.successToastKey));
          return {
            status: "saved",
            version: remoteVersion,
            values: remoteValues,
          };
        }

        if (opts.validateRebased) {
          const invalidKey = opts.validateRebased(reconciled.mergedDraft);
          if (invalidKey) {
            ctrl.pushToast("error", t(invalidKey));
            return {
              status: "conflict",
              baseVersion: remoteVersion,
              baseValues: remoteValues,
              mergedDraft: reconciled.mergedDraft,
              conflictingFields: Object.keys(reconciled.retryDiff) as (keyof T)[],
            };
          }
        }

        if (remoteVersion === curBaseVersion || attempt === MAX_CONFIG_CONFLICT_REBASES) {
          const msg = err instanceof Error ? err.message : String(err);
          ctrl.pushToast("error", t("toast.actionFailed", { error: msg }));
          throw err;
        }

        curBaseVersion = remoteVersion;
        curBase = remoteValues;
        curDraft = reconciled.mergedDraft;
      }
    }

    throw new Error("Configuration conflict retry limit exceeded");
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

  const applyModeChange = async (hostsOptimize: boolean, sniGuard: boolean) => {
    if (!isDesktop) {
      ctrl.updateDemoSnapshot((s) => ({
        ...s,
        modes: {
          hostsOptimize,
          sniGuard,
          effectiveMode:
            hostsOptimize && sniGuard
              ? "combined"
              : hostsOptimize
                ? "hosts_optimize"
                : sniGuard
                  ? "sni_guard"
                  : "disabled",
        },
        proxy: sniGuard ? { ...s.proxy, running: true } : s.proxy,
      }));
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
      ctrl.updateDemoSnapshot((s) => ({
        ...s,
        hosts: {
          ...s.hosts,
          entryCount: DEMO_HOST_ENTRIES.length,
          entries: DEMO_HOST_ENTRIES,
        },
      }));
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

  const executeSyncSub = async (id: string, apply: boolean) => {
    if (!isDesktop) {
      ctrl.pushToast("success", t("toast.subSynced"));
      return;
    }
    const res = (await ctrl.runAction(
      () => desktopClient.syncSubscription(id, true, apply),
      undefined,
      true,
    )) as SubscriptionSyncResult | undefined;
    if (res?.error) {
      ctrl.pushToast("error", t("toast.actionFailed", { error: res.error }));
      return;
    }
    if (res?.applyOutcome) {
      const classified = classifyApplyOutcome(res.applyOutcome);
      if (classified.status === "failed") {
        ctrl.pushToast("error", t("toast.actionFailed", { error: classified.detail || "Apply failed" }));
        return;
      }
      ctrl.bumpHostsCommitSeq();
      if (classified.status === "partial") {
        ctrl.pushToast("warn", t("toast.appliedPartial", { detail: classified.detail || "partial" }));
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
        await executeSyncSub(action.id, action.apply);
      }
    } catch {
      // error toast already surfaced by controller; keep modal open for retry or cancel
    } finally {
      setInstallingCert(false);
    }
  };

  return (
    <I18nContext.Provider
      value={{
        locale: ctrl.locale,
        setLocale: (loc) => void ctrl.setLocale(loc),
        t: ctrl.t,
      }}
    >
      <div className="h-screen w-screen flex bg-[var(--bg)] text-[var(--text)] overflow-hidden">
        <Sidebar
          activePage={ctrl.activePage}
          onNavigate={ctrl.setActivePage}
          resolvedTheme={ctrl.resolvedTheme}
          themePref={ctrl.themePref}
          onCycleTheme={ctrl.cycleTheme}
          appVersion={APP_VERSION}
          updateAvailable={Boolean(ctrl.updateInfo?.updateAvailable)}
          updateLatestVersion={ctrl.updateInfo?.latestVersion}
          updateInstalling={ctrl.updateInstalling}
          onOpenUpdateDownload={ctrl.openUpdateDownload}
        />

        <main className="flex-1 min-w-0 flex flex-col overflow-hidden">
          {/* Mid-session disconnect strip */}
          {isDesktop && !ctrl.connected && snapshot && (
            <div className="nh-banner px-6 py-2 bg-[var(--warn-soft)] text-[var(--warn)] text-[12.5px] flex items-center justify-between gap-3 border-b border-[var(--divider)] shrink-0">
              <span className="inline-flex items-center gap-2 font-medium">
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

          {/* Startup / Unavailable State (zero service/core installation clutter) */}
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
                <p className="text-[13px] text-[var(--text-secondary)] break-words">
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
                  onNavigate={ctrl.setActivePage}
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
                    const classified = classifyApplyOutcome(outcome);
                    if (classified.status === "failed") {
                      const detail = classified.detail || "Restore failed";
                      ctrl.pushToast("error", t("toast.actionFailed", { error: detail }));
                      throw new Error(detail);
                    }
                    ctrl.bumpHostsCommitSeq();
                    if (classified.status === "partial") {
                      ctrl.pushToast(
                        "warn",
                        t("toast.appliedPartial", { detail: classified.detail || "partial" }),
                      );
                      return;
                    }
                    ctrl.pushToast("success", t("toast.optimizationStopped"));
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
                    const classified = classifyApplyOutcome(outcome);
                    if (classified.status === "failed") {
                      const detail = classified.detail || "Restore failed";
                      ctrl.pushToast("error", t("toast.actionFailed", { error: detail }));
                      throw new Error(detail);
                    }
                    ctrl.bumpHostsCommitSeq();
                    if (classified.status === "partial") {
                      ctrl.pushToast(
                        "warn",
                        t("toast.appliedPartial", { detail: classified.detail || "partial" }),
                      );
                      return;
                    }
                    ctrl.pushToast("success", t("toast.backupRestored"));
                  }}
                  onLoadHostsRaw={async () => {
                    if (!isDesktop) {
                      return demoHostsRaw;
                    }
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
                    const classified = classifyApplyOutcome(outcome);
                    if (classified.status === "failed") {
                      const detail = classified.detail || "Save failed";
                      ctrl.pushToast("error", t("toast.actionFailed", { error: detail }));
                      throw new Error(detail);
                    }
                    if (classified.status === "partial") {
                      ctrl.pushToast(
                        "warn",
                        t("toast.hostsSavedPartial", { detail: classified.detail || "partial" }),
                      );
                      return outcome;
                    }
                    ctrl.pushToast("success", t("toast.hostsSaved"));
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
                  onProbe={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("info", t("common.probe"));
                      return;
                    }
                    const job = await ctrl.runAction(
                      () => desktopClient.startProbe(false, false),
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
                      ctrl.updateDemoSnapshot((s) => {
                        const exists = s.rules.some((r) => r.id === rule.id);
                        const rules = exists
                          ? s.rules.map((r) => (r.id === rule.id ? rule : r))
                          : [...s.rules, rule];
                        return { ...s, rules };
                      });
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
                      ctrl.pushToast("success", t("toast.rulesImported"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.importRules(opts),
                      "toast.rulesImported",
                    );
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
                  onUpsertSub={async (sub: Subscription) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        subscriptions: [...(s.subscriptions ?? []), sub],
                      }));
                      ctrl.pushToast("success", t("toast.subSaved"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.upsertSubscription(sub),
                      "toast.subSaved",
                    );
                  }}
                  onToggleSub={async (id, enabled) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        subscriptions: (s.subscriptions ?? []).map((x) =>
                          x.id === id ? { ...x, enabled } : x,
                        ),
                      }));
                      return;
                    }
                    await ctrl
                      .runAction(() => desktopClient.patchSubscription(id, { enabled }))
                      .catch(() => {});
                  }}
                  onDeleteSub={async (id) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        subscriptions: (s.subscriptions ?? []).filter((x) => x.id !== id),
                      }));
                      ctrl.pushToast("success", t("toast.subDeleted"));
                      return;
                    }
                    await ctrl.runAction(
                      () => desktopClient.deleteSubscription(id, true),
                      "toast.subDeleted",
                    );
                  }}
                  onPreviewSub={async (id) => {
                    if (!isDesktop) {
                      return {
                        subscriptionId: id,
                        sha256: "e3b0c44298fc1c149afbf4c8996fb924",
                        incomingRules: 12,
                        addedIds: ["edge-sample"],
                        updatedIds: [],
                        removedIds: [],
                        checkedAt: new Date().toISOString(),
                      };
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
                  onSyncSub={async (id, apply) => {
                    if (apply && snapshot.modes.sniGuard && !snapshot.ca.systemTrusted) {
                      setPendingCertAction({ kind: "syncSub", id, apply: true });
                      return;
                    }
                    await executeSyncSub(id, apply);
                  }}
                  onSyncAll={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.subSynced"));
                      return;
                    }
                    try {
                      const results = (await ctrl.runAction(
                        () => desktopClient.syncAllSubscriptions(false, false),
                        undefined,
                        true,
                      )) as SubscriptionSyncResult[] | undefined;
                      const errs = (results ?? [])
                        .map((r) => {
                          if (r.error) return r.error;
                          if (r.applyOutcome) {
                            const c = classifyApplyOutcome(r.applyOutcome);
                            if (c.status === "failed") return c.detail || "Apply failed";
                          }
                          return "";
                        })
                        .filter(Boolean);
                      if (errs.length > 0) {
                        ctrl.pushToast("error", t("toast.actionFailed", { error: errs.join("; ") }));
                        return;
                      }
                      const warns = (results ?? [])
                        .map((r) => {
                          if (r.applyOutcome) {
                            const c = classifyApplyOutcome(r.applyOutcome);
                            if (c.status === "partial") return c.detail || "partial";
                          }
                          return "";
                        })
                        .filter(Boolean);
                      if (warns.length > 0) {
                        ctrl.pushToast("warn", t("toast.appliedPartial", { detail: warns.join("; ") }));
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
                    if ((action === "start" || action === "restart") && !snapshot.ca.systemTrusted) {
                      setPendingCertAction({ kind: "proxy", action });
                      return;
                    }
                    await applyProxyAction(action);
                  }}
                  onChangeStrategy={async (sniMode) => {
                    if (!isDesktop) {
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        config: {
                          ...s.config,
                          proxy: {
                            ...((s.config?.proxy as Record<string, unknown> | undefined) ?? {}),
                            sniMode,
                          },
                        },
                        proxy: { ...s.proxy, sniMode, restartRequired: s.proxy.running },
                      }));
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
                          systemTrusted: action === "install",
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
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        cloudflare: {
                          ...s.cloudflare,
                          customIps:
                            providerId === "cloudflare" ? ips : s.cloudflare.customIps,
                          providers: (s.cloudflare.providers ?? []).map((p) =>
                            p.id === providerId
                              ? {
                                  ...p,
                                  customIps: ips,
                                }
                              : p,
                          ),
                        },
                      }));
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
                      const nowIso = new Date().toISOString();
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        cloudflare: {
                          ...s.cloudflare,
                          updatedAt: nowIso,
                          providers: (s.cloudflare.providers ?? []).map((p) =>
                            (!provider || p.id === provider) && p.source
                              ? { ...p, origin: "remote", updatedAt: nowIso, lastError: undefined }
                              : p,
                          ),
                        },
                      }));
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
                  doctor={ctrl.doctor}
                  health={ctrl.health}
                  resolvers={ctrl.resolvers}
                  logs={ctrl.logs}
                  desktopLogs={ctrl.desktopLogs}
                  jobRunning={Boolean(ctrl.activeJob)}
                  onRunProbe={async (fresh, withSpeed) => {
                    if (!isDesktop) {
                      ctrl.pushToast("info", t("common.probe"));
                      return;
                    }
                    const job = await ctrl
                      .runAction(() => desktopClient.startProbe(fresh, withSpeed), undefined, false)
                      .catch(() => undefined);
                    if (job) ctrl.trackStartedJob(job);
                  }}
                  onRunHealth={async () => {
                    if (!isDesktop) {
                      ctrl.setHealth({
                        checkedAt: new Date().toISOString(),
                        total: 6,
                        healthy: 6,
                        unhealthy: 0,
                        items: [],
                      });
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
                  onRefreshLogs={(opts) => ctrl.refreshLogs({ limit: 500, ...opts })}
                  onResetLogFilters={ctrl.resetCoreLogFilters}
                  onRefreshDesktopLogs={() => ctrl.refreshDesktopLogs()}
                  onClearLogs={async () => {
                    const ok = await ctrl.clearLogs();
                    if (ok) ctrl.pushToast("success", t("toast.logsCleared"));
                  }}
                  onUpdateLogging={async (submission) => {
                    if (!isDesktop) {
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        configVersion: s.configVersion + 1,
                        config: {
                          ...s.config,
                          logging: {
                            ...((s.config?.logging as Record<string, unknown> | undefined) ?? {}),
                            level: next.logLevel,
                            fileEnabled: next.logFileEnabled,
                          },
                        },
                        logging: s.logging
                          ? {
                              ...s.logging,
                              level: next.logLevel,
                              fileEnabled: next.logFileEnabled,
                            }
                          : undefined,
                      }));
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
                        JSON.stringify({ snapshot, logs: ctrl.logs }, null, 2),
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
                  appVersion={APP_VERSION}
                  updateChecking={ctrl.updateChecking}
                  updateInstalling={ctrl.updateInstalling}
                  updateInfo={ctrl.updateInfo}
                  autoInstallUpdates={ctrl.autoInstallUpdates}
                  onChangeAutoInstallUpdates={ctrl.setAutoInstallUpdates}
                  onCheckUpdates={ctrl.openManualUpdateCheck}
                  onOpenUpdateDownload={ctrl.openUpdateDownload}
                  onSaveScheduler={async (submission) => {
                    if (!isDesktop) {
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        configVersion: s.configVersion + 1,
                        config: {
                          ...s.config,
                          scheduler: {
                            ...((s.config?.scheduler as Record<string, unknown> | undefined) ?? {}),
                            autoStart: next.autoStart,
                            refreshIntervalSec: next.refreshIntervalSec,
                            healthCheckSec: next.healthCheckSec,
                          },
                        },
                        scheduler: {
                          ...s.scheduler,
                          running:
                            s.scheduler.running &&
                            (next.refreshIntervalSec > 0 || next.healthCheckSec > 0),
                          refreshIntervalSec: next.refreshIntervalSec,
                          healthCheckSec: next.healthCheckSec,
                        },
                      }));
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
                        if (
                          diff.refreshIntervalSec !== undefined ||
                          diff.healthCheckSec !== undefined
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
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        configVersion: s.configVersion + 1,
                        config: {
                          ...s.config,
                          speedTestSchedule: {
                            ...((s.config?.speedTestSchedule as Record<string, unknown> | undefined) ?? {}),
                            enabled: next.enabled,
                            intervalSec: next.intervalSec,
                            applyOnSuccess: next.applyOnSuccess,
                          },
                        },
                        speedTestSchedule: {
                          running: next.enabled,
                          enabled: next.enabled,
                          intervalSec: next.intervalSec,
                          applyOnSuccess: next.applyOnSuccess,
                          runCount: s.speedTestSchedule?.runCount ?? 0,
                          lastRunAt: s.speedTestSchedule?.lastRunAt,
                          nextRunAt: next.enabled
                            ? new Date(Date.now() + next.intervalSec * 1000).toISOString()
                            : undefined,
                          lastAvgKBps: s.speedTestSchedule?.lastAvgKBps,
                          lastMaxKBps: s.speedTestSchedule?.lastMaxKBps,
                          lastError: s.speedTestSchedule?.lastError,
                          recentEvents: s.speedTestSchedule?.recentEvents ?? [],
                        },
                      }));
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
                      afterPatch: async ({ diff }) => {
                        if (diff.enabled !== undefined) {
                          await desktopClient.speedTestAction(diff.enabled ? "start" : "stop");
                        }
                      },
                    });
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
                    if (job) ctrl.trackStartedJob(job);
                  }}
                  onSaveIpUpdate={async (submission) => {
                    if (!isDesktop) {
                      const next = submission.draftValues;
                      ctrl.updateDemoSnapshot((s) => ({
                        ...s,
                        configVersion: s.configVersion + 1,
                        config: {
                          ...s.config,
                          ipAutoUpdate: {
                            ...((s.config?.ipAutoUpdate as Record<string, unknown> | undefined) ?? {}),
                            enabled: next.enabled,
                            intervalSec: next.intervalSec,
                            attemptsPerInterval: next.attemptsPerInterval,
                            retryBackoffSec: next.retryBackoffSec,
                            probeOnUpdate: next.probeOnUpdate,
                            applyOnUpdate: next.applyOnUpdate,
                          },
                        },
                        ipAutoUpdate: s.ipAutoUpdate
                          ? {
                              ...s.ipAutoUpdate,
                              enabled: next.enabled,
                              running: next.enabled,
                              intervalSec: next.intervalSec,
                              attemptsPerInterval: next.attemptsPerInterval,
                              retryBackoffSec: next.retryBackoffSec,
                              probeOnUpdate: next.probeOnUpdate,
                              applyOnUpdate: next.applyOnUpdate,
                            }
                          : undefined,
                      }));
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
                      afterPatch: async ({ diff }) => {
                        if (diff.enabled !== undefined) {
                          await desktopClient.ipUpdateAction(diff.enabled ? "start" : "stop");
                        }
                      },
                    });
                  }}
                  onRunIpUpdateNow={async () => {
                    if (!isDesktop) {
                      ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
                      return;
                    }
                    const res = (await ctrl.runAction(
                      () => desktopClient.ipUpdateAction("run"),
                      undefined,
                      true,
                    )) as IPAutoUpdateStatus | undefined;
                    if (res?.lastError) {
                      ctrl.pushToast("error", t("toast.actionFailed", { error: res.lastError }));
                      return;
                    }
                    ctrl.pushToast("success", t("toast.edgeIpsUpdated"));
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

      <PreviewApplyModal
        plan={ctrl.previewPlan}
        onClose={() => ctrl.setPreviewPlan(null)}
        onCommit={async (planId) => {
          const outcome = (await ctrl.runAction(
            () => desktopClient.commitPreview(planId),
            undefined,
            true,
          )) as ApplyOutcome | undefined;
          void ctrl.refreshBackups();
          const classified = classifyApplyOutcome(outcome);
          if (classified.status === "failed") {
            const detail = classified.detail || "Apply failed";
            ctrl.pushToast("error", t("toast.actionFailed", { error: detail }));
            throw new Error(detail);
          }
          ctrl.bumpHostsCommitSeq();
          if (classified.status === "partial") {
            ctrl.pushToast(
              "warn",
              t("toast.appliedPartial", { detail: classified.detail || "partial" }),
            );
            return;
          }
          ctrl.pushToast("success", t("toast.appliedSuccess"));
        }}
      />

      <UpdateModal
        open={ctrl.updateModalOpen}
        appVersion={APP_VERSION}
        checking={ctrl.updateChecking}
        installing={ctrl.updateInstalling}
        updateInfo={ctrl.updateInfo}
        updateError={ctrl.updateError}
        progress={ctrl.updateProgress}
        autoInstallUpdates={ctrl.autoInstallUpdates}
        onChangeAutoInstall={ctrl.setAutoInstallUpdates}
        onCheckNow={() => ctrl.checkForUpdates({ silent: false, currentVersion: APP_VERSION })}
        onDownloadAndInstall={() => ctrl.installUpdate(ctrl.updateInfo?.latestVersion)}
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
