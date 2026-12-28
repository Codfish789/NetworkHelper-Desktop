import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_DESKTOP_PREFERENCES,
  type AccentPreset,
  type ApplyOutcome,
  type CoreSnapshot,
  type DesktopLogLevel,
  type DesktopLogsSnapshot,
  type DesktopPreferences,
  type DoctorReport,
  type EngineServiceStatus,
  type HealthReport,
  type HostsBackupInfo,
  type JobSnapshot,
  type LogEntry,
  type LogQueryOptions,
  type NavPage,
  type ResolvedTheme,
  type ResolverNodeResult,
  type RuleProbeResult,
  type ThemePreference,
  type UpdateCheckResult,
  type UpdateInstallResult,
  type UpdateProgressEvent,
} from "../types/api";
import { desktopClient, isTauriRuntime, normalizeHealthReport } from "../services/client";
import {
  DEMO_BACKUPS,
  DEMO_DESKTOP_LOGS,
  DEMO_DOCTOR,
  DEMO_LOGS,
  DEMO_RESOLVERS,
  DEMO_SNAPSHOT,
} from "../services/demoData";
import {
  initialUiLocale,
  loadLocale,
  normalizeLocale,
  translate,
  type LocaleCode,
  type TranslationKey,
} from "../i18n";
import type { ToastItem } from "../components/ui";
import { classifyApplyOutcome, extractApplyOutcomeDetail } from "../utils/applyOutcome";
import { classifyWithLocale } from "../utils/applyOutcomeToast";
import { createCoreLogStore, type CoreLogStore } from "./logStore";

export { classifyApplyOutcome, extractApplyOutcomeDetail };

const REFRESH_EVENT_TYPES = new Set([
  "hosts.applied",
  "hosts.restored",
  "rules.updated",
  "config.updated",
  "proxy.started",
  "proxy.stopped",
  "ca.updated",
  "redirect.updated",
  "scheduler.started",
  "scheduler.stopped",
  "scheduler.event",
  "ip_update.started",
  "ip_update.stopped",
  "ip_update.event",
  "speedtest.event",
  "subscription.synced",
  "subscriptions.updated",
  "cloudflare.updated",
  "dns.updated",
  "dns_server.started",
  "dns_server.stopped",
  "state.reset",
  "resync_required",
]);

const MAX_TERMINAL_JOB_IDS = 128;
const SNAPSHOT_REFRESH_DEBOUNCE_MS = 200;
const PERIODIC_UPDATE_CHECK_MS = 24 * 60 * 60 * 1000;

function isTerminalJobStatus(status?: string): boolean {
  return status === "completed" || status === "failed" || status === "canceled";
}

function readStored<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key) as T | null;
    if (raw && allowed.includes(raw)) return raw;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // ignore storage errors
  }
  return fallback;
}

function getSystemTheme(): ResolvedTheme {
  if (typeof window !== "undefined" && window.matchMedia) {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

function extractDropProtectionWarning(outcome: ApplyOutcome | null): string | null {
  if (!outcome || !Array.isArray(outcome.warnings)) return null;
  for (const raw of outcome.warnings) {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (text && /force=true|>50%|drop/i.test(text)) {
      return text;
    }
  }
  return null;
}

function extractApplyOutcome(report: unknown): ApplyOutcome | null {
  if (!report || typeof report !== "object") return null;
  const obj = report as Record<string, unknown>;
  if (
    typeof obj.action === "string" ||
    typeof obj.success === "boolean" ||
    typeof obj.hostsCommitted === "boolean"
  ) {
    return obj as unknown as ApplyOutcome;
  }
  if (obj.outcome && typeof obj.outcome === "object") {
    const nested = obj.outcome as Record<string, unknown>;
    if (
      typeof nested.action === "string" ||
      typeof nested.success === "boolean" ||
      typeof nested.hostsCommitted === "boolean"
    ) {
      return nested as unknown as ApplyOutcome;
    }
  }
  return null;
}

function extractResolverNodes(report: unknown): ResolverNodeResult[] | null {
  if (Array.isArray(report)) {
    return report as ResolverNodeResult[];
  }
  if (report && typeof report === "object") {
    const obj = report as { nodes?: unknown };
    if (Array.isArray(obj.nodes)) {
      return obj.nodes as ResolverNodeResult[];
    }
  }
  return null;
}

export function useAppController() {
  const isDesktop = isTauriRuntime();

  const [activePage, setActivePage] = useState<NavPage>("home");
  const [locale, setLocaleState] = useState<LocaleCode>(initialUiLocale);
  const localeRequest = useRef(0);
  const [themePref, setThemePref] = useState<ThemePreference>(() =>
    readStored("nh.theme", ["auto", "light", "dark"] as const, "auto"),
  );
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemTheme);
  const [accent, setAccent] = useState<AccentPreset>(() =>
    readStored("nh.accent", ["blue", "indigo", "emerald", "slate"] as const, "blue"),
  );

  const [snapshot, setSnapshot] = useState<CoreSnapshot | null>(
    isDesktop ? null : DEMO_SNAPSHOT,
  );
  const [connected, setConnected] = useState<boolean>(!isDesktop);
  const [booting, setBooting] = useState<boolean>(isDesktop);
  const [bootError, setBootError] = useState<string | null>(null);
  const [serviceUpgradeNeeded, setServiceUpgradeNeeded] = useState<boolean>(false);
  const [serviceStatus, setServiceStatus] = useState<EngineServiceStatus | null>(null);
  const [engineReadyAttempted, setEngineReadyAttempted] = useState<boolean>(!isDesktop);
  const [prefsLoaded, setPrefsLoaded] = useState<boolean>(!isDesktop);
  const [desktopPrefs, setDesktopPrefs] = useState<DesktopPreferences>(
    DEFAULT_DESKTOP_PREFERENCES,
  );
  const [activeJob, setActiveJob] = useState<JobSnapshot | null>(null);
  const [forceApplyPrompt, setForceApplyPrompt] = useState<string | null>(null);

  const [backups, setBackups] = useState<HostsBackupInfo[]>(isDesktop ? [] : DEMO_BACKUPS);
  const [doctor, setDoctor] = useState<DoctorReport | null>(isDesktop ? null : DEMO_DOCTOR);
  const [health, setHealth] = useState<HealthReport | null>(null);
  const [resolvers, setResolvers] = useState<ResolverNodeResult[]>(
    isDesktop ? [] : DEMO_RESOLVERS,
  );
  const logStoreRef = useRef<CoreLogStore | null>(null);
  if (!logStoreRef.current) {
    logStoreRef.current = createCoreLogStore(isDesktop ? [] : DEMO_LOGS);
  }
  const logStore = logStoreRef.current;
  const [desktopLogs, setDesktopLogs] = useState<DesktopLogsSnapshot | null>(
    isDesktop ? null : DEMO_DESKTOP_LOGS,
  );

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [trayCertAction, setTrayCertAction] = useState<string | null>(null);
  const [hostsCommitSeq, setHostsCommitSeq] = useState(0);
  const bumpHostsCommitSeq = useCallback(() => {
    setHostsCommitSeq((n) => n + 1);
  }, []);

  // Software update state & persistent preferences
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [updateProgress, setUpdateProgress] = useState<UpdateProgressEvent | null>(null);
  const [lastInstallResult, setLastInstallResult] = useState<UpdateInstallResult | null>(null);
  const [autoInstallUpdates, setAutoInstallUpdatesState] = useState<boolean>(() =>
    readStoredBool("nh.autoInstallUpdates", false),
  );

  const toastSeqRef = useRef(1);
  const toastTimersRef = useRef<Map<number, number>>(new Map());
  const localeRef = useRef(locale);
  localeRef.current = locale;
  const desktopPrefsRef = useRef<DesktopPreferences>(desktopPrefs);
  desktopPrefsRef.current = desktopPrefs;
  const snapshotRef = useRef<CoreSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const activePageRef = useRef<NavPage>(activePage);
  activePageRef.current = activePage;
  const snapshotReqSeqRef = useRef(0);
  const refreshTimerRef = useRef<number | null>(null);
  const logsReqSeqRef = useRef(0);
  const logsHydratedRef = useRef(false);
  const logFilterOptsRef = useRef<LogQueryOptions>({});
  const lastInstanceIdRef = useRef<string | null>(null);
  const terminalJobIdsRef = useRef<Set<string>>(new Set());
  const updateCheckingRef = useRef(false);
  const updateInstallingRef = useRef(false);
  const updateInfoRef = useRef<UpdateCheckResult | null>(null);
  updateInfoRef.current = updateInfo;
  const autoInstallUpdatesRef = useRef(autoInstallUpdates);
  autoInstallUpdatesRef.current = autoInstallUpdates;
  const notifiedUpdateVerRef = useRef<string | null>(null);
  const autoInstalledVerRef = useRef<string | null>(null);
  const startupUpdateCheckedRef = useRef(false);
  const checkForUpdatesRef = useRef<
    (opts?: { silent?: boolean; currentVersion?: string }) => Promise<void>
  >(async () => {});
  const openManualUpdateCheckRef = useRef<() => void>(() => {});
  const lastTrayStatusKeyRef = useRef<string>("");

  const markJobTerminal = useCallback((jobId?: string) => {
    if (!jobId) return;
    const set = terminalJobIdsRef.current;
    if (!set.has(jobId)) {
      if (set.size >= MAX_TERMINAL_JOB_IDS) {
        const oldest = set.values().next().value;
        if (oldest !== undefined) set.delete(oldest);
      }
      set.add(jobId);
    }
  }, []);

  const trackStartedJob = useCallback(
    (job: JobSnapshot | null | undefined) => {
      if (!job || !job.jobId) return;
      if (isTerminalJobStatus(job.status)) {
        markJobTerminal(job.jobId);
        return;
      }
      if (terminalJobIdsRef.current.has(job.jobId)) {
        return;
      }
      setActiveJob(job);
    },
    [markJobTerminal],
  );

  const clearTrayCertAction = useCallback(() => setTrayCertAction(null), []);

  const resolvedTheme: ResolvedTheme = themePref === "auto" ? systemTheme : themePref;

  const t = useCallback(
    (key: TranslationKey, vars?: Record<string, string | number>) =>
      translate(locale, key, vars),
    [locale],
  );

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback((tone: ToastItem["tone"], message: string) => {
    const id = toastSeqRef.current++;
    setToasts((prev) => [...prev.slice(-3), { id, tone, message }]);
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 3600);
    toastTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  // Sync HTML lang attribute with active locale
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  // Sync OS prefers-color-scheme when theme is Auto
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (ev: MediaQueryListEvent) => {
      setSystemTheme(ev.matches ? "dark" : "light");
    };
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, []);

  // Apply theme & accent tokens to root element
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", resolvedTheme);
    document.documentElement.setAttribute("data-accent", accent);
    try {
      localStorage.setItem("nh.theme", themePref);
      localStorage.setItem("nh.accent", accent);
    } catch {
      // ignore
    }
  }, [resolvedTheme, themePref, accent]);

  const cycleTheme = useCallback(() => {
    setThemePref((prev) => (prev === "light" ? "dark" : prev === "dark" ? "auto" : "light"));
  }, []);

  const refreshBackups = useCallback(async () => {
    if (!isDesktop) return;
    try {
      const list = await desktopClient.hostsBackups();
      setBackups(Array.isArray(list) ? list : []);
    } catch {
      // non-fatal
    }
  }, [isDesktop]);

  const refreshServiceStatus = useCallback(async () => {
    if (!isDesktop) return;
    try {
      const status = await desktopClient.engineServiceStatus();
      setServiceStatus(status);
    } catch {
      // non-fatal
    }
  }, [isDesktop]);

  const refreshLogs = useCallback(
    async (opts?: LogQueryOptions) => {
      if (!isDesktop) return;
      const isIncremental = typeof opts?.sinceSeq === "number" && opts.sinceSeq > 0;
      if (!isIncremental && opts !== undefined) {
        const nextFilter: LogQueryOptions = {};
        if (opts.level) nextFilter.level = opts.level;
        if (opts.minLevel) nextFilter.minLevel = opts.minLevel;
        if (opts.component) nextFilter.component = opts.component;
        if (opts.query) nextFilter.query = opts.query;
        if (typeof opts.limit === "number") nextFilter.limit = opts.limit;
        logFilterOptsRef.current = nextFilter;
      }
      const effectiveOpts: LogQueryOptions = isIncremental
        ? { ...logFilterOptsRef.current, limit: 500, ...opts }
        : { limit: 500, ...logFilterOptsRef.current, ...(opts ?? {}) };
      const reqSeq = ++logsReqSeqRef.current;
      try {
        const list = await desktopClient.logs(effectiveOpts);
        if (reqSeq !== logsReqSeqRef.current || !Array.isArray(list)) return;
        logsHydratedRef.current = true;
        if (isIncremental) {
          logStore.mergeIncremental(list);
        } else {
          // Non-incremental fetch replaces logs cleanly so cleared/prior-instance entries never linger.
          logStore.setEntries(list);
        }
      } catch {
        // non-fatal
      }
    },
    [isDesktop, logStore],
  );

  const resetCoreLogFilters = useCallback(async () => {
    const cur = logFilterOptsRef.current;
    const hadFilter = Boolean(cur.level || cur.minLevel || cur.component || cur.query);
    logFilterOptsRef.current = {};
    if (hadFilter && isDesktop) {
      await refreshLogs({ limit: 500 });
    }
  }, [isDesktop, refreshLogs]);

  const refreshDesktopLogs = useCallback(async () => {
    if (!isDesktop) {
      setDesktopLogs(DEMO_DESKTOP_LOGS);
      return;
    }
    try {
      const snap = await desktopClient.desktopLogs();
      setDesktopLogs(snap);
    } catch {
      // non-fatal
    }
  }, [isDesktop]);

  const refreshDoctor = useCallback(async () => {
    if (!isDesktop) {
      setDoctor(DEMO_DOCTOR);
      return;
    }
    try {
      const rep = await desktopClient.doctor();
      setDoctor(rep);
    } catch (e) {
      pushToast(
        "error",
        translate(localeRef.current, "toast.actionFailed", {
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  }, [isDesktop, pushToast]);

  const fetchLatestSnapshot = useCallback(async (): Promise<CoreSnapshot | null> => {
    if (!isDesktop) return snapshotRef.current;
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = null;
    }
    const reqSeq = ++snapshotReqSeqRef.current;
    try {
      const snap = await desktopClient.snapshot();
      if (reqSeq < snapshotReqSeqRef.current) {
        const current = snapshotRef.current;
        if (current && current.configVersion >= snap.configVersion) {
          return current;
        }
        return snap;
      }
      const nextInstanceId = snap.info?.instanceId ?? null;
      const instanceChanged = Boolean(
        nextInstanceId &&
          lastInstanceIdRef.current &&
          lastInstanceIdRef.current !== nextInstanceId,
      );
      if (instanceChanged) {
        lastInstanceIdRef.current = nextInstanceId;
        logsReqSeqRef.current += 1;
        logsHydratedRef.current = false;
        logStore.clear();
        void refreshLogs();
      } else if (nextInstanceId) {
        lastInstanceIdRef.current = nextInstanceId;
      }
      snapshotRef.current = snap;
      setSnapshot(snap);
      setConnected(true);
      setBooting(false);
      setBootError(null);
      const nextActive = snap.activeJob ?? null;
      if (
        nextActive &&
        (isTerminalJobStatus(nextActive.status) || terminalJobIdsRef.current.has(nextActive.jobId))
      ) {
        markJobTerminal(nextActive.jobId);
        setActiveJob(null);
      } else {
        setActiveJob(nextActive);
      }
      return snap;
    } catch {
      if (reqSeq < snapshotReqSeqRef.current) {
        return null;
      }
      setConnected(false);
      return null;
    }
  }, [isDesktop, logStore, markJobTerminal, refreshLogs]);

  const refreshSnapshot = useCallback(async () => {
    if (!isDesktop) return true;
    const snap = await fetchLatestSnapshot();
    return snap !== null;
  }, [fetchLatestSnapshot, isDesktop]);

  const scheduleSnapshotRefresh = useCallback(() => {
    if (!isDesktop) return;
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void fetchLatestSnapshot();
    }, SNAPSHOT_REFRESH_DEBOUNCE_MS);
  }, [fetchLatestSnapshot, isDesktop]);

  const updateDesktopPrefs = useCallback(
    async (next: DesktopPreferences, opts?: { silent?: boolean }) => {
      if (!isDesktop) {
        setDesktopPrefs(next);
        if (!opts?.silent) {
          pushToast("success", translate(localeRef.current, "toast.prefsSaved"));
        }
        return;
      }
      try {
        const saved = await desktopClient.setPreferences(next);
        setDesktopPrefs(saved);
        if (saved.persistCore !== desktopPrefs.persistCore) {
          scheduleSnapshotRefresh();
        }
        if (!opts?.silent) {
          pushToast("success", translate(localeRef.current, "toast.prefsSaved"));
        }
      } catch (e) {
        pushToast(
          "error",
          translate(localeRef.current, "toast.actionFailed", {
            error: e instanceof Error ? e.message : String(e),
          }),
        );
        throw e;
      }
    },
    [desktopPrefs.persistCore, isDesktop, pushToast, scheduleSnapshotRefresh],
  );

  const setDesktopLogLevel = useCallback(
    async (level: DesktopLogLevel) => {
      if (!isDesktop) {
        setDesktopPrefs((prev) => ({ ...prev, logLevel: level }));
        pushToast("success", translate(localeRef.current, "toast.prefsSaved"));
        return;
      }
      try {
        const normalized = await desktopClient.setDesktopLogLevel(level);
        const nextLevel =
          typeof normalized === "string" && normalized ? (normalized as DesktopLogLevel) : level;
        setDesktopPrefs((prev) => ({ ...prev, logLevel: nextLevel }));
        pushToast("success", translate(localeRef.current, "toast.prefsSaved"));
      } catch (e) {
        pushToast(
          "error",
          translate(localeRef.current, "toast.actionFailed", {
            error: e instanceof Error ? e.message : String(e),
          }),
        );
        throw e;
      }
    },
    [isDesktop, pushToast],
  );

  const setAutoInstallUpdates = useCallback((enabled: boolean) => {
    setAutoInstallUpdatesState(enabled);
    try {
      localStorage.setItem("nh.autoInstallUpdates", String(enabled));
    } catch {
      // ignore
    }
  }, []);

  const installUpdate = useCallback(
    async (expectedVersion?: string) => {
      if (updateInstallingRef.current) return;
      const targetVersion = expectedVersion || updateInfoRef.current?.latestVersion;
      if (!isDesktop) {
        return;
      }
      updateInstallingRef.current = true;
      setUpdateInstalling(true);
      setUpdateError(null);
      setLastInstallResult(null);
      setUpdateProgress({ stage: "downloading", downloadedBytes: 0 });
      let exiting = false;
      try {
        const res = await desktopClient.downloadAndInstallUpdate(targetVersion, false);
        exiting = Boolean(res.shouldExit);
        setLastInstallResult(res);
        setUpdateInfo((prev) =>
          prev
            ? {
                ...prev,
                checksumVerified: Boolean(prev.checksumVerified || res.checksumVerified),
                signatureVerified: Boolean(prev.signatureVerified || res.signatureVerified),
              }
            : prev,
        );
        pushToast(
          "success",
          res.shouldExit
            ? translate(localeRef.current, "update.installerLaunchedClosing")
            : translate(localeRef.current, "update.installerReady", { asset: res.assetName }),
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (/cancel/i.test(msg)) {
          pushToast("info", translate(localeRef.current, "update.canceledToast"));
        } else {
          setUpdateError(msg);
          pushToast(
            "error",
            translate(localeRef.current, "toast.actionFailed", { error: msg }),
          );
        }
      } finally {
        if (!exiting) {
          updateInstallingRef.current = false;
          setUpdateInstalling(false);
          setUpdateProgress(null);
        }
      }
    },
    [isDesktop, pushToast],
  );

  const cancelUpdateDownload = useCallback(async () => {
    if (!isDesktop || !updateInstallingRef.current) return;
    try {
      await desktopClient.cancelUpdateDownload();
    } catch (e) {
      pushToast(
        "error",
        translate(localeRef.current, "toast.actionFailed", {
          error: e instanceof Error ? e.message : String(e),
        }),
      );
    }
  }, [isDesktop, pushToast]);

  const checkForUpdates = useCallback(
    async (opts?: { silent?: boolean; currentVersion?: string }) => {
      if (updateCheckingRef.current || updateInstallingRef.current) return;
      const silent = Boolean(opts?.silent);
      updateCheckingRef.current = true;
      setUpdateChecking(true);
      if (!silent) {
        setUpdateError(null);
      }
      setLastInstallResult(null);
      try {
        if (!isDesktop) {
          const cur = opts?.currentVersion || (typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.11.1");
          setUpdateInfo({
            currentVersion: cur,
            latestVersion: cur,
            updateAvailable: false,
            checksumProvided: false,
            checksumVerified: false,
            signatureVerified: false,
            canDownload: false,
            canAutoInstall: false,
            checkedAt: new Date().toISOString(),
            noReleaseYet: false,
          });
          return;
        }
        const res = await desktopClient.checkDesktopUpdate();
        setUpdateInfo(res);
        setUpdateError(null);

        if (silent && res.updateAvailable) {
          let alreadyAutoAttempted = autoInstalledVerRef.current === res.latestVersion;
          try {
            if (sessionStorage.getItem("nh.autoInstallAttemptedVersion") === res.latestVersion) {
              alreadyAutoAttempted = true;
            }
          } catch {
            // ignore
          }
          if (
            autoInstallUpdatesRef.current &&
            res.canDownload &&
            res.canAutoInstall &&
            !alreadyAutoAttempted
          ) {
            autoInstalledVerRef.current = res.latestVersion;
            try {
              sessionStorage.setItem("nh.autoInstallAttemptedVersion", res.latestVersion);
            } catch {
              // ignore
            }
            pushToast(
              "info",
              translate(localeRef.current, "update.autoInstallingToast", {
                version: res.latestVersion,
              }),
            );
            // Release checking lock before kicking off installation.
            updateCheckingRef.current = false;
            setUpdateChecking(false);
            await installUpdate(res.latestVersion);
            return;
          }
          if (notifiedUpdateVerRef.current !== res.latestVersion) {
            notifiedUpdateVerRef.current = res.latestVersion;
            const toastText = translate(localeRef.current, "update.availableToast", {
              version: res.latestVersion,
            });
            pushToast("info", toastText);
            if (desktopPrefsRef.current.desktopNotifications && document.hidden) {
              void desktopClient
                .desktopNotify("NetworkHelper Desktop", toastText)
                .catch(() => {});
            }
          }
        }
      } catch (e) {
        if (!silent) {
          setUpdateError(e instanceof Error ? e.message : String(e));
        }
      } finally {
        updateCheckingRef.current = false;
        setUpdateChecking(false);
      }
    },
    [installUpdate, isDesktop, pushToast],
  );

  checkForUpdatesRef.current = checkForUpdates;

  const openUpdateModal = useCallback(
    (opts?: { recheck?: boolean }) => {
      const shouldRecheck = opts?.recheck ?? !updateInfoRef.current?.updateAvailable;
      setUpdateModalOpen(true);
      if (shouldRecheck && !updateCheckingRef.current && !updateInstallingRef.current) {
        void checkForUpdates({ silent: false });
      }
    },
    [checkForUpdates],
  );

  const openUpdateDownload = useCallback(() => {
    openUpdateModal({ recheck: !updateInfoRef.current?.updateAvailable });
  }, [openUpdateModal]);

  const openManualUpdateCheck = useCallback(() => {
    openUpdateModal({ recheck: true });
  }, [openUpdateModal]);
  openManualUpdateCheckRef.current = openManualUpdateCheck;

  const reconnect = useCallback(async () => {
    if (!isDesktop) return;
    setBootError(null);
    const res = await desktopClient.ensureReady();
    setServiceUpgradeNeeded(Boolean(res.serviceUpgradeNeeded));
    if (!res.ready) {
      if (res.actionTaken === "service_access_denied") {
        setBootError(translate(localeRef.current, "common.serviceAccessDenied"));
        setConnected(false);
        return;
      }
      if (res.detail) {
        setBootError(res.detail);
      }
    }
    const ok = await refreshSnapshot();
    if (ok) {
      void refreshBackups();
      if (activePage === "activity") {
        void refreshLogs();
      }
    }
  }, [activePage, isDesktop, refreshBackups, refreshLogs, refreshSnapshot]);

  // Initial automatic boot & event subscription
  useEffect(() => {
    if (!isDesktop) return;
    let disposed = false;

    const boot = async () => {
      await desktopClient.setUiLocale(localeRef.current).catch(() => {});
      const readyRes = await desktopClient.ensureReady();
      if (disposed) return;
      setServiceUpgradeNeeded(Boolean(readyRes.serviceUpgradeNeeded));
      const prefs = await desktopClient
        .getPreferences()
        .catch(() => DEFAULT_DESKTOP_PREFERENCES);
      if (disposed) return;
      setDesktopPrefs(prefs);
      setPrefsLoaded(true);
      setEngineReadyAttempted(true);
      if (prefs.autoCheckUpdates && !startupUpdateCheckedRef.current) {
        startupUpdateCheckedRef.current = true;
        void checkForUpdatesRef.current({ silent: true });
      }
      if (!readyRes.ready) {
        if (readyRes.actionTaken === "service_access_denied") {
          setBootError(translate(localeRef.current, "common.serviceAccessDenied"));
          setBooting(false);
          return;
        }
        if (readyRes.detail) {
          setBootError(readyRes.detail);
        }
      }
      for (let attempt = 0; attempt < 8 && !disposed; attempt++) {
        const ok = await refreshSnapshot();
        if (ok) {
          void refreshBackups();
          void refreshLogs({ limit: 500 });
          return;
        }
        await new Promise((r) => window.setTimeout(r, 450));
      }
      if (!disposed) setBooting(false);
    };

    void boot();

    let unlistenEvent: (() => void) | null = null;
    let unlistenConn: (() => void) | null = null;
    let unlistenTray: (() => void) | null = null;
    let unlistenTrayCert: (() => void) | null = null;
    let unlistenTrayCheckUpdates: (() => void) | null = null;
    let unlistenUpdateProgress: (() => void) | null = null;

    void desktopClient
      .onCoreEvent((ev) => {
        if (disposed) return;
        const type = String(ev.type || "");
        const payload = ev.payload as Record<string, unknown> | undefined;
        const evInstanceId =
          typeof ev.instanceId === "string" && ev.instanceId ? ev.instanceId : null;
        let instanceRestarted = false;
        if (evInstanceId) {
          if (lastInstanceIdRef.current && lastInstanceIdRef.current !== evInstanceId) {
            instanceRestarted = true;
            lastInstanceIdRef.current = evInstanceId;
            logsReqSeqRef.current += 1;
            logsHydratedRef.current = false;
            logStore.clear();
            void refreshLogs();
          } else if (!lastInstanceIdRef.current) {
            lastInstanceIdRef.current = evInstanceId;
          }
        }

        if (type === "logs.cleared") {
          logsReqSeqRef.current += 1;
          logStore.clear();
          scheduleSnapshotRefresh();
          return;
        }

        if (type === "log.entry" && payload) {
          const entry = payload as unknown as LogEntry;
          logStore.appendEntry(entry, instanceRestarted);
          return;
        }

        if (type === "rule.probed" && payload) {
          const result = payload as unknown as RuleProbeResult;
          if (typeof result.ruleId === "string" && result.ruleId) {
            const normalizedResult: RuleProbeResult = {
              ...result,
              selections: Array.isArray(result.selections) ? result.selections : [],
              cdnProviders: Array.isArray(result.cdnProviders) ? result.cdnProviders : [],
            };
            setSnapshot((prev) => {
              if (!prev) return prev;
              const existing = Array.isArray(prev.lastResults) ? prev.lastResults : [];
              const idx = existing.findIndex((r) => r.ruleId === normalizedResult.ruleId);
              const nextResults =
                idx >= 0
                  ? existing.map((r, i) => (i === idx ? normalizedResult : r))
                  : [...existing, normalizedResult];
              const nextSnap = { ...prev, lastResults: nextResults };
              snapshotRef.current = nextSnap;
              return nextSnap;
            });
          }
          return;
        }

        if (
          (type === "job.started" || type === "job.progress" || type === "job.canceling") &&
          payload
        ) {
          const job = payload as unknown as JobSnapshot;
          if (!terminalJobIdsRef.current.has(job.jobId)) {
            setActiveJob(job);
          }
          return;
        }

        if (type === "job.completed" && payload) {
          const job = payload as unknown as JobSnapshot;
          const isDesktopSource = !job.source || job.source === "desktop";
          markJobTerminal(job.jobId);
          setActiveJob((cur) => (!cur || cur.jobId === job.jobId ? null : cur));
          if (job.kind === "apply") {
            const outcome = extractApplyOutcome(job.report);
            const tLoc = (key: TranslationKey, vars?: Record<string, string | number>) =>
              translate(localeRef.current, key, vars);
            const classified = classifyWithLocale(outcome, tLoc);
            const isInteractiveSource =
              !job.source || job.source === "desktop" || job.source === "desktop-tray";
            if (classified.status === "failed") {
              pushToast(
                "error",
                translate(localeRef.current, "toast.actionFailed", {
                  error: classified.detail || "Apply failed",
                }),
              );
            } else if (classified.status === "partial") {
              bumpHostsCommitSeq();
              pushToast(
                "warn",
                translate(localeRef.current, "toast.appliedPartial", {
                  detail: classified.detail || "partial",
                }),
              );
              if (isInteractiveSource) {
                const dropWarn = extractDropProtectionWarning(outcome);
                if (dropWarn) setForceApplyPrompt(dropWarn);
              }
            } else {
              bumpHostsCommitSeq();
              if (isInteractiveSource) {
                if (outcome && outcome.entryCount === 0 && !outcome.dynamicEntryCount) {
                  pushToast("info", translate(localeRef.current, "preview.noCandidates"));
                } else {
                  pushToast("success", translate(localeRef.current, "toast.appliedSuccess"));
                }
              }
            }
          } else if (job.kind === "health" && job.report) {
            const rep = normalizeHealthReport(job.report);
            if (rep) {
              if (isDesktopSource) {
                setHealth(rep);
              }
              if (
                rep.unhealthy > 0 &&
                desktopPrefsRef.current.desktopNotifications &&
                document.hidden
              ) {
                void desktopClient
                  .desktopNotify(
                    "NetworkHelper Desktop",
                    translate(localeRef.current, "activity.healthOkCount", {
                      healthy: rep.healthy,
                      total: rep.total,
                    }),
                  )
                  .catch(() => {});
              }
            }
          } else if (job.kind === "resolvers") {
            const nodes = extractResolverNodes(job.report);
            if (nodes) setResolvers(nodes);
          }
          void refreshSnapshot();
          void refreshBackups();
          return;
        }

        if (type === "job.failed" || type === "job.canceled") {
          const failedJob = payload as unknown as JobSnapshot | undefined;
          markJobTerminal(failedJob?.jobId);
          setActiveJob((cur) =>
            !cur || !failedJob?.jobId || cur.jobId === failedJob.jobId ? null : cur,
          );
          if (type === "job.failed" && failedJob?.error?.message) {
            pushToast(
              "error",
              translate(localeRef.current, "toast.actionFailed", {
                error: failedJob.error.message,
              }),
            );
          }
          void refreshSnapshot();
          return;
        }

        if (REFRESH_EVENT_TYPES.has(type)) {
          if (
            type === "scheduler.event" &&
            payload &&
            String(payload.kind || "").toLowerCase() === "unhealthy" &&
            desktopPrefsRef.current.desktopNotifications &&
            document.hidden
          ) {
            const detail =
              typeof payload.message === "string" && payload.message.trim()
                ? payload.message.trim()
                : translate(localeRef.current, "settings.alertsEventHealthFail");
            void desktopClient.desktopNotify("NetworkHelper Desktop", detail).catch(() => {});
          }
          scheduleSnapshotRefresh();
          if (type === "hosts.applied" || type === "hosts.restored") {
            bumpHostsCommitSeq();
          }
          if (
            type === "hosts.applied" ||
            type === "hosts.restored" ||
            type === "resync_required"
          ) {
            void refreshBackups();
          }
          if (type === "resync_required") {
            void refreshLogs();
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenEvent = fn;
      });

    void desktopClient
      .onCoreConnection((isOnline) => {
        if (disposed) return;
        setConnected(isOnline);
        if (isOnline) {
          setBooting(false);
          setBootError(null);
          void refreshSnapshot();
          void refreshBackups();
          if (activePageRef.current === "activity") {
            void refreshLogs();
          }
        }
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenConn = fn;
      });

    void desktopClient
      .onTrayError((ev) => {
        if (disposed || ev.hidden) return;
        pushToast(
          "error",
          translate(localeRef.current, "toast.actionFailed", { error: ev.message }),
        );
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenTray = fn;
      });

    void desktopClient
      .onTrayCertRequired((action) => {
        if (disposed) return;
        setTrayCertAction(action || "optimize");
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenTrayCert = fn;
      });

    void desktopClient
      .onTrayCheckUpdates(() => {
        if (disposed) return;
        openManualUpdateCheckRef.current();
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenTrayCheckUpdates = fn;
      });

    void desktopClient
      .onUpdateProgress((progress) => {
        if (disposed) return;
        setUpdateProgress(progress);
      })
      .then((fn) => {
        if (disposed) fn();
        else unlistenUpdateProgress = fn;
      });

    return () => {
      disposed = true;
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      unlistenEvent?.();
      unlistenConn?.();
      unlistenTray?.();
      unlistenTrayCert?.();
      unlistenTrayCheckUpdates?.();
      unlistenUpdateProgress?.();
    };
  }, [
    bumpHostsCommitSeq,
    isDesktop,
    logStore,
    markJobTerminal,
    pushToast,
    refreshBackups,
    refreshLogs,
    refreshSnapshot,
    scheduleSnapshotRefresh,
  ]);

  // Periodically re-check for updates every 24h when enabled and startup boot has settled.
  useEffect(() => {
    if (!isDesktop || !engineReadyAttempted || !desktopPrefs.autoCheckUpdates) return;
    const timer = window.setInterval(() => {
      void checkForUpdatesRef.current({ silent: true });
    }, PERIODIC_UPDATE_CHECK_MS);
    return () => window.clearInterval(timer);
  }, [desktopPrefs.autoCheckUpdates, engineReadyAttempted, isDesktop]);

  // Keep system tray status indicator, badge dot, and active mode radio items synced with latest snapshot.
  useEffect(() => {
    if (!isDesktop || !snapshot) return;
    const entryCount = (snapshot.hosts?.entryCount ?? 0) + (snapshot.hosts?.dynamicEntryCount ?? 0);
    const active = entryCount > 0;
    const effectiveMode = snapshot.modes?.effectiveMode || "off";
    const warning = Boolean(
      snapshot.proxy?.lastError ||
        snapshot.hosts?.writeError ||
        (health && health.unhealthy > 0),
    );
    const key = `${active}|${entryCount}|${effectiveMode}|${warning}`;
    if (lastTrayStatusKeyRef.current === key) return;
    lastTrayStatusKeyRef.current = key;
    void desktopClient.updateTrayStatus(active, entryCount, effectiveMode, warning).catch(() => {
      if (lastTrayStatusKeyRef.current === key) lastTrayStatusKeyRef.current = "";
    });
  }, [health, isDesktop, snapshot]);

  // Refresh contextual data on page transitions
  useEffect(() => {
    if (!isDesktop || !connected) return;
    if (activePage === "home") {
      void refreshBackups();
    } else if (activePage === "activity") {
      const lastSeq = logStore.getLastSeq();
      if (logsHydratedRef.current && lastSeq > 0) {
        void refreshLogs({ sinceSeq: lastSeq });
      } else {
        void refreshLogs();
      }
    } else if (activePage === "settings") {
      void refreshServiceStatus();
    }
  }, [activePage, connected, isDesktop, logStore, refreshBackups, refreshLogs, refreshServiceStatus]);

  // Executes an action, shows success/error toast, and rethrows errors so modals/forms preserve state on failure.
  const runAction = useCallback(
    async <T,>(
      fn: () => Promise<T>,
      successKey?: TranslationKey,
      afterRefresh = true,
    ): Promise<T> => {
      try {
        const res = await fn();
        if (afterRefresh && isDesktop) {
          await refreshSnapshot();
        }
        if (successKey) {
          pushToast("success", translate(localeRef.current, successKey));
        }
        return res;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (isDesktop && msg.includes("VERSION_CONFLICT")) {
          void refreshSnapshot();
        }
        pushToast(
          "error",
          translate(localeRef.current, "toast.actionFailed", {
            error: msg,
          }),
        );
        throw e;
      }
    },
    [isDesktop, pushToast, refreshSnapshot],
  );

  const setLocale = useCallback(
    async (next: LocaleCode) => {
      const normalized = normalizeLocale(next);
      const request = ++localeRequest.current;
      try {
        await loadLocale(normalized);
      } catch (error) {
        if (request === localeRequest.current) {
          pushToast("error", translate(localeRef.current, "toast.actionFailed", { error: String(error) }));
        }
        return;
      }
      if (request !== localeRequest.current) return;
      setLocaleState(normalized);
      try {
        localStorage.setItem("nh.locale", normalized);
      } catch {
        // ignore
      }
      if (!isDesktop) {
        pushToast("success", translate(normalized, "toast.langUpdated"));
        return;
      }
      try {
        await desktopClient.setUiLocale(normalized);
        if (connected) {
          const ver = snapshotRef.current?.configVersion;
          const patch: Record<string, unknown> = { language: normalized };
          if (typeof ver === "number") patch.expectedVersion = ver;
          await desktopClient.patchConfig(patch);
          await refreshSnapshot();
        }
        pushToast("success", translate(normalized, "toast.langUpdated"));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (msg.includes("VERSION_CONFLICT")) {
          void refreshSnapshot();
        }
        pushToast(
          "error",
          translate(normalized, "toast.actionFailed", {
            error: msg,
          }),
        );
      }
    },
    [connected, isDesktop, pushToast, refreshSnapshot],
  );

  const clearLogs = useCallback(async (): Promise<boolean> => {
    logsReqSeqRef.current += 1;
    if (!isDesktop) {
      logStore.clear();
      setSnapshot((prev) =>
        prev?.logging ? { ...prev, logging: { ...prev.logging, ringCount: 0 } } : prev,
      );
      return true;
    }
    try {
      await desktopClient.clearLogs();
      logsReqSeqRef.current += 1;
      logStore.clear();
      void refreshSnapshot();
      return true;
    } catch (e) {
      pushToast(
        "error",
        translate(localeRef.current, "toast.actionFailed", {
          error: e instanceof Error ? e.message : String(e),
        }),
      );
      return false;
    }
  }, [isDesktop, logStore, pushToast, refreshSnapshot]);

  const updateDemoSnapshot = useCallback(
    (updater: (prev: CoreSnapshot) => CoreSnapshot) => {
      if (!isDesktop) {
        setSnapshot((prev) => (prev ? updater(prev) : prev));
      }
    },
    [isDesktop],
  );

  return {
    isDesktop,
    activePage,
    setActivePage,
    locale,
    setLocale,
    t,
    themePref,
    setThemePref,
    resolvedTheme,
    cycleTheme,
    accent,
    setAccent,
    snapshot,
    snapshotRef,
    updateDemoSnapshot,
    connected,
    booting,
    bootError,
    serviceUpgradeNeeded,
    serviceStatus,
    setServiceStatus,
    refreshServiceStatus,
    prefsLoaded,
    desktopPrefs,
    updateDesktopPrefs,
    setDesktopLogLevel,
    reconnect,
    activeJob,
    setActiveJob,
    trackStartedJob,
    trayCertAction,
    clearTrayCertAction,
    forceApplyPrompt,
    setForceApplyPrompt,
    backups,
    refreshBackups,
    doctor,
    refreshDoctor,
    health,
    setHealth,
    resolvers,
    logStore,
    refreshLogs,
    resetCoreLogFilters,
    clearLogs,
    desktopLogs,
    refreshDesktopLogs,
    updateModalOpen,
    setUpdateModalOpen,
    openUpdateModal,
    openUpdateDownload,
    openManualUpdateCheck,
    updateChecking,
    updateInstalling,
    updateInfo,
    updateError,
    updateProgress,
    lastInstallResult,
    autoInstallUpdates,
    setAutoInstallUpdates,
    checkForUpdates,
    installUpdate,
    cancelUpdateDownload,
    toasts,
    pushToast,
    dismissToast,
    runAction,
    refreshSnapshot,
    fetchLatestSnapshot,
    hostsCommitSeq,
    bumpHostsCommitSeq,
  };
}
