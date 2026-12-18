import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowDown,
  Download,
  FileDown,
  FolderOpen,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import type {
  DesktopLogsSnapshot,
  LogEntry,
  LoggingStatus,
  LogQueryOptions,
} from "../../types/api";
import { useCoreLogEntries, type CoreLogStore } from "../../state/logStore";
import { useI18n, type TranslationKey } from "../../i18n";
import type {
  ConfigGroupSubmission,
  ConfigSaveResult,
  LoggingSettingsValues,
} from "../../utils/configDraft";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  EmptyState,
  SegmentedControl,
  Switch,
} from "../../components/ui";

export type LogSource = "core" | "desktop";
export type LogLevelSetting = "debug" | "info" | "warn" | "error";
type LevelFilter = "all" | LogLevelSetting;

interface LogsTabProps {
  isDesktop: boolean;
  logs?: LogEntry[];
  logStore?: CoreLogStore;
  logging?: LoggingStatus;
  configVersion?: number;
  loggingConfig?: LoggingSettingsValues;
  desktopLogs: DesktopLogsSnapshot | null;
  onRefreshCore: (opts?: LogQueryOptions) => Promise<void>;
  onResetCoreFilters?: () => Promise<void>;
  onRefreshDesktop: () => Promise<void>;
  onClearCore: () => Promise<void>;
  onUpdateLogging: (
    submission: ConfigGroupSubmission<LoggingSettingsValues>,
  ) => Promise<ConfigSaveResult<LoggingSettingsValues> | void>;
  onOpenLogsFolder: (scope: LogSource) => Promise<void>;
  onExportReport: () => Promise<void>;
  onSaveReportFile?: () => Promise<void>;
  onSaveFilteredLogsFile?: (content: string, source: LogSource) => Promise<void>;
  onDownloadCoreLogFile?: () => Promise<void>;
}

const LOGGING_FIELD_LABELS: Record<keyof LoggingSettingsValues, TranslationKey> = {
  logLevel: "activity.logsVerbosity",
  logFileEnabled: "activity.logsPersist",
};

function normalizeLevel(raw?: string): LogLevelSetting {
  const lv = String(raw ?? "info").toLowerCase();
  if (lv === "debug" || lv === "trace") return "debug";
  if (lv === "warn" || lv === "warning") return "warn";
  if (lv === "error") return "error";
  return "info";
}

function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${safe} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

function formatFieldValue(val: unknown): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function extractFieldEntries(fields: unknown): [string, string][] {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return [];
  const out: [string, string][] = [];
  for (const [key, val] of Object.entries(fields as Record<string, unknown>)) {
    const formatted = formatFieldValue(val);
    if (formatted !== "") out.push([key, formatted]);
  }
  return out;
}

function formatTimestampShort(ts: string): string {
  const tIdx = ts.indexOf("T");
  if (tIdx > 0 && ts.length > tIdx + 8) {
    const timePart = ts.slice(tIdx + 1).replace(/Z$/, "");
    return timePart.slice(0, 12);
  }
  return ts;
}

export function LogsTab({
  isDesktop,
  logs: logsProp,
  logStore,
  logging,
  configVersion,
  loggingConfig,
  desktopLogs,
  onRefreshCore,
  onResetCoreFilters,
  onRefreshDesktop,
  onClearCore,
  onUpdateLogging,
  onOpenLogsFolder,
  onExportReport,
  onSaveReportFile,
  onSaveFilteredLogsFile,
  onDownloadCoreLogFile,
}: LogsTabProps) {
  const { t } = useI18n();
  const storeLogs = useCoreLogEntries(logStore);
  const logs = logStore ? storeLogs : (logsProp ?? []);
  const [source, setSource] = useState<LogSource>("core");
  const [level, setLevel] = useState<LevelFilter>("all");
  const [component, setComponent] = useState("");
  const [query, setQuery] = useState("");
  const [autoScroll, setAutoScroll] = useState(true);
  const [scrollPaused, setScrollPaused] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);
  const [updatingConfig, setUpdatingConfig] = useState(false);
  const resolvedLoggingValues: LoggingSettingsValues = useMemo(
    () =>
      loggingConfig ?? {
        logLevel: normalizeLevel(logging?.level),
        logFileEnabled: Boolean(logging?.fileEnabled ?? true),
      },
    [logging?.fileEnabled, logging?.level, loggingConfig],
  );
  const [logBaseVersion, setLogBaseVersion] = useState<number>(configVersion ?? 0);
  const [logBaseValues, setLogBaseValues] = useState<LoggingSettingsValues>(resolvedLoggingValues);
  const [logConflictFields, setLogConflictFields] = useState<(keyof LoggingSettingsValues)[]>([]);
  const consoleRef = useRef<HTMLDivElement>(null);
  const programmaticScrollRef = useRef(false);

  useEffect(() => {
    if (!updatingConfig) {
      if (typeof configVersion === "number") {
        setLogBaseVersion(configVersion);
      }
      setLogBaseValues(resolvedLoggingValues);
    }
  }, [configVersion, resolvedLoggingValues, updatingConfig]);
  const filterChangedRef = useRef(false);
  const onRefreshCoreRef = useRef(onRefreshCore);
  onRefreshCoreRef.current = onRefreshCore;
  const onResetCoreFiltersRef = useRef(onResetCoreFilters);
  onResetCoreFiltersRef.current = onResetCoreFilters;

  // When LogsTab mounts (e.g. returning from Diagnostics), ensure any prior server-side
  // filter state in the controller is reset back to match the freshly mounted "All" controls.
  useEffect(() => {
    if (!isDesktop) return;
    void onResetCoreFiltersRef.current?.();
  }, [isDesktop]);

  const activeLogs = useMemo(
    () => (source === "core" ? logs : (desktopLogs?.entries ?? [])),
    [desktopLogs, logs, source],
  );

  const availableComponents = useMemo(() => {
    const set = new Set<string>();
    if (source === "core") {
      for (const comp of logging?.components ?? []) {
        const clean = String(comp ?? "").trim();
        if (clean) set.add(clean);
      }
    }
    for (const entry of activeLogs) {
      const comp = String(entry?.component ?? "").trim();
      if (comp) set.add(comp);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [activeLogs, logging?.components, source]);

  const activeComponent = availableComponents.includes(component) ? component : "";

  // Keep component & search server-side across Core's full ring buffer while applying level
  // filtering strictly client-side over the fetched window so sibling level pill counters stay live.
  const buildCoreQueryOpts = (comp: string, q: string): LogQueryOptions => {
    const opts: LogQueryOptions = { limit: 500 };
    if (comp.trim()) opts.component = comp.trim();
    if (q.trim()) opts.query = q.trim();
    return opts;
  };

  useEffect(() => {
    if (!isDesktop || source !== "core" || !filterChangedRef.current) return;
    const opts = buildCoreQueryOpts(activeComponent, query);
    const delay = query.trim() ? 220 : 0;
    const timer = window.setTimeout(() => {
      void onRefreshCoreRef.current(opts);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [activeComponent, isDesktop, query, source]);

  const matchedBaseLogs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return activeLogs.filter((entry) => {
      const comp = String(entry?.component ?? "").trim();
      if (activeComponent && comp !== activeComponent) return false;
      if (!q) return true;
      if (
        String(entry?.message ?? "").toLowerCase().includes(q) ||
        comp.toLowerCase().includes(q)
      ) {
        return true;
      }
      const fieldEntries = extractFieldEntries(entry?.fields);
      return fieldEntries.some(
        ([k, v]) =>
          k.toLowerCase().includes(q) ||
          v.toLowerCase().includes(q) ||
          `${k}=${v}`.toLowerCase().includes(q),
      );
    });
  }, [activeComponent, activeLogs, query]);

  const levelCounts = useMemo(() => {
    const counts: Record<LevelFilter, number> = {
      all: 0,
      debug: 0,
      info: 0,
      warn: 0,
      error: 0,
    };
    for (const entry of matchedBaseLogs) {
      const lv = normalizeLevel(entry?.level);
      counts.all += 1;
      counts[lv] += 1;
    }
    return counts;
  }, [matchedBaseLogs]);

  const filtered = useMemo(() => {
    if (level === "all") return matchedBaseLogs;
    return matchedBaseLogs.filter((entry) => normalizeLevel(entry?.level) === level);
  }, [level, matchedBaseLogs]);

  const lastFilteredSeq =
    filtered.length > 0 ? (filtered[filtered.length - 1]?.seq ?? 0) : 0;

  useEffect(() => {
    if (!autoScroll) return;
    const el = consoleRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    setScrollPaused(false);
    programmaticScrollRef.current = false;
  }, [autoScroll, filtered.length, lastFilteredSeq]);

  const handleConsoleScroll = () => {
    if (programmaticScrollRef.current) return;
    const el = consoleRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 24) {
      if (autoScroll) setAutoScroll(false);
      setScrollPaused(true);
    } else if (scrollPaused) {
      setScrollPaused(false);
      setAutoScroll(true);
    }
  };

  const handleResumeAutoScroll = () => {
    setAutoScroll(true);
    setScrollPaused(false);
    const el = consoleRef.current;
    if (el) {
      programmaticScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      programmaticScrollRef.current = false;
    }
  };

  const plainText = useMemo(
    () =>
      filtered
        .map((e) => {
          const base = `${String(e?.timestamp ?? "")} [${normalizeLevel(e?.level).toUpperCase()}] ${String(e?.component ?? "")}: ${String(e?.message ?? "")}`;
          const fieldEntries = extractFieldEntries(e?.fields);
          if (fieldEntries.length === 0) return base;
          const suffix = fieldEntries.map(([k, v]) => `${k}=${v}`).join(" ");
          return `${base} ${suffix}`;
        })
        .join("\n"),
    [filtered],
  );

  const handleSourceChange = (next: LogSource) => {
    setSource(next);
    setComponent("");
    if (next === "desktop") {
      void onRefreshDesktop();
    }
  };

  const handleUpdateLogging = async (patch: {
    logLevel?: LogLevelSetting;
    logFileEnabled?: boolean;
  }) => {
    const draftValues: LoggingSettingsValues = {
      ...logBaseValues,
      ...(patch.logLevel !== undefined ? { logLevel: patch.logLevel } : {}),
      ...(patch.logFileEnabled !== undefined ? { logFileEnabled: patch.logFileEnabled } : {}),
    };
    setUpdatingConfig(true);
    try {
      const result = await onUpdateLogging({
        baseVersion: logBaseVersion,
        baseValues: logBaseValues,
        draftValues,
      });
      if (result?.status === "conflict") {
        setLogBaseVersion(result.baseVersion);
        setLogBaseValues(result.baseValues);
        setLogConflictFields(result.conflictingFields);
      } else if (result?.status === "partial" || result?.status === "saved") {
        setLogBaseVersion(result.version);
        setLogBaseValues(result.values);
        setLogConflictFields([]);
      } else {
        setLogConflictFields([]);
      }
    } catch {
      // toast already handled by parent
    } finally {
      setUpdatingConfig(false);
    }
  };

  const levelOptions: { id: LevelFilter; label: string }[] = [
    { id: "all", label: t("activity.levelAll") },
    { id: "debug", label: t("activity.levelDebug") },
    { id: "info", label: t("activity.levelInfo") },
    { id: "warn", label: t("activity.levelWarn") },
    { id: "error", label: t("activity.levelError") },
  ];

  const verbosityOptions: { value: LogLevelSetting; label: string }[] = [
    { value: "debug", label: t("activity.levelDebug") },
    { value: "info", label: t("activity.levelInfo") },
    { value: "warn", label: t("activity.levelWarn") },
    { value: "error", label: t("activity.levelError") },
  ];

  const currentCoreLevel = normalizeLevel(logging?.level);
  const metaFilePath = source === "core" ? logging?.filePath : desktopLogs?.filePath;
  const metaFileSize = source === "core" ? (logging?.fileSize ?? 0) : (desktopLogs?.fileSize ?? 0);
  const metaRingCount =
    source === "core" ? (logging?.ringCount ?? logs.length) : (desktopLogs?.ringCount ?? 0);
  const metaRingCap = source === "core" ? (logging?.ringCap ?? 0) : (desktopLogs?.ringCap ?? 0);
  const metaLastError = source === "core" ? logging?.lastError : desktopLogs?.lastError;

  return (
    <div className="space-y-3.5">
      {/* Compact Logging Controls & File Metadata Card */}
      <Card className="p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3.5">
            <SegmentedControl<LogSource>
              ariaLabel={t("activity.logsSource")}
              value={source}
              onChange={handleSourceChange}
              options={[
                { value: "core", label: t("activity.logsSourceCore") },
                { value: "desktop", label: t("activity.logsSourceDesktop") },
              ]}
            />

            {source === "core" && (
              <>
                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                    {t("activity.logsVerbosity")}
                  </span>
                  <SegmentedControl<LogLevelSetting>
                    ariaLabel={t("activity.logsVerbosity")}
                    value={currentCoreLevel}
                    disabled={updatingConfig}
                    onChange={(nextLevel) => void handleUpdateLogging({ logLevel: nextLevel })}
                    options={verbosityOptions}
                  />
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                    {t("activity.logsPersist")}
                  </span>
                  <Switch
                    checked={Boolean(logging?.fileEnabled)}
                    disabled={updatingConfig}
                    label={t("activity.logsPersist")}
                    onChange={(checked) =>
                      void handleUpdateLogging({ logFileEnabled: checked })
                    }
                  />
                </div>
              </>
            )}
          </div>

          {isDesktop && (
            <div className="flex flex-wrap items-center gap-2">
              {source === "core" && onDownloadCoreLogFile && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon={<FileDown className="w-3.5 h-3.5" />}
                  onClick={() => void onDownloadCoreLogFile()}
                >
                  {t("activity.logsDownloadFile")}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                icon={<FolderOpen className="w-3.5 h-3.5" />}
                onClick={() => void onOpenLogsFolder(source)}
              >
                {t("activity.logsOpenFolder")}
              </Button>
            </div>
          )}
        </div>

        {source === "core" && logConflictFields.length > 0 && (
          <div
            role="alert"
            className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
          >
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="leading-snug break-words">
              {t("settings.conflictLoggingWarning", {
                fields: logConflictFields.map((f) => t(LOGGING_FIELD_LABELS[f])).join(", "),
              })}
            </span>
          </div>
        )}

        {/* Live File & Buffer Status Strip */}
        {(metaFilePath || metaRingCap > 0 || metaLastError || (source === "core" && logging)) && (
          <div className="pt-2.5 border-t border-[var(--divider)] flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
            {source === "core" && logging && !logging.fileEnabled ? (
              <Badge tone="neutral">{t("activity.logsFileOff")}</Badge>
            ) : metaFilePath ? (
              <>
                <span
                  title={metaFilePath}
                  className="font-mono text-[11px] text-[var(--text-secondary)] bg-[var(--bg)] px-2 py-0.5 rounded border border-[var(--divider)] truncate max-w-[380px]"
                >
                  {metaFilePath}
                </span>
                <Badge tone="neutral" className="tabular-nums">
                  {formatBytes(metaFileSize)}
                </Badge>
              </>
            ) : null}

            {metaRingCap > 0 && (
              <Badge tone="neutral" className="tabular-nums">
                {t("activity.logsBufferStats", { count: metaRingCount, cap: metaRingCap })}
              </Badge>
            )}

            {source === "core" && typeof logging?.totalLogged === "number" && (
              <Badge tone="neutral" className="tabular-nums">
                {t("activity.logsTotalLogged", { total: logging.totalLogged })}
              </Badge>
            )}

            {source === "desktop" && (desktopLogs?.droppedCount ?? 0) > 0 && (
              <Badge tone="warn" className="tabular-nums">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                {t("activity.logsDroppedCount", { count: desktopLogs?.droppedCount ?? 0 })}
              </Badge>
            )}

            {metaLastError && (
              <Badge tone="warn" className="max-w-full select-text">
                <AlertTriangle className="w-3 h-3 shrink-0" />
                <span role="alert" className="truncate">
                  {metaLastError}
                </span>
              </Badge>
            )}
          </div>
        )}
      </Card>

      {/* Filter & Action Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {levelOptions.map((opt) => {
              const active = level === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setLevel(opt.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[12px] font-medium transition-colors cursor-pointer ${
                    active
                      ? "bg-[var(--primary-soft)] text-[var(--primary-text)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]"
                  }`}
                >
                  <span>{opt.label}</span>
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10.5px] tabular-nums ${
                      active
                        ? "bg-[var(--primary)]/15 text-[var(--primary-text)]"
                        : "bg-[var(--surface-hover)] text-[var(--muted)]"
                    }`}
                  >
                    {levelCounts[opt.id]}
                  </span>
                </button>
              );
            })}
          </div>

          <select
            aria-label={t("activity.logsComponentFilter")}
            value={activeComponent}
            onChange={(e) => {
              filterChangedRef.current = true;
              setComponent(e.target.value);
            }}
            className="h-7 px-2.5 rounded-lg bg-[var(--surface)] border border-[var(--border)] text-[12px] text-[var(--text)] cursor-pointer"
          >
            <option value="">{t("activity.logsAllComponents")}</option>
            {availableComponents.map((comp) => (
              <option key={comp} value={comp}>
                {comp}
              </option>
            ))}
          </select>

          <div className="relative w-52">
            <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              aria-label={t("common.search")}
              value={query}
              onChange={(e) => {
                filterChangedRef.current = true;
                setQuery(e.target.value);
              }}
              placeholder={t("common.search")}
              className="w-full pl-8 pr-2.5 py-1 rounded-lg bg-[var(--surface)] border border-[var(--border)] text-[12.5px] text-[var(--text)] placeholder:text-[var(--muted)]"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)] mr-1">
            <span>{t("activity.logsAutoScroll")}</span>
            <Switch
              checked={autoScroll}
              onChange={(checked) => {
                setAutoScroll(checked);
                setScrollPaused(!checked);
                if (checked) {
                  const el = consoleRef.current;
                  if (el) el.scrollTop = el.scrollHeight;
                }
              }}
              label={t("activity.logsAutoScroll")}
            />
          </div>
          <CopyButton
            text={plainText}
            label={t("common.copy")}
            copiedLabel={t("common.copied")}
          />
          {onSaveFilteredLogsFile && (
            <Button
              variant="ghost"
              size="sm"
              icon={<FileDown className="w-3.5 h-3.5" />}
              disabled={filtered.length === 0}
              onClick={() => void onSaveFilteredLogsFile(plainText, source)}
            >
              {t("activity.logsSaveFiltered")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={refreshing}
            onClick={async () => {
              setRefreshing(true);
              try {
                if (source === "core") {
                  await onRefreshCore(buildCoreQueryOpts(activeComponent, query));
                } else {
                  await onRefreshDesktop();
                }
              } finally {
                setRefreshing(false);
              }
            }}
          >
            {t("common.refresh")}
          </Button>
          {source === "core" && (
            <Button
              variant="ghost"
              size="sm"
              icon={<Trash2 className="w-3.5 h-3.5" />}
              loading={clearing}
              onClick={() => setConfirmClearOpen(true)}
            >
              {t("activity.logsClear")}
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            icon={<Download className="w-3.5 h-3.5" />}
            onClick={() => void onExportReport()}
          >
            {t("activity.exportReport")}
          </Button>
          {onSaveReportFile && (
            <Button
              variant="ghost"
              size="sm"
              icon={<FileDown className="w-3.5 h-3.5" />}
              onClick={() => void onSaveReportFile()}
            >
              {t("activity.saveReportFile")}
            </Button>
          )}
        </div>
      </div>

      {/* Console */}
      <Card className="overflow-hidden relative">
        {filtered.length === 0 ? (
          <EmptyState message={t("activity.logsEmpty")} />
        ) : (
          <div
            ref={consoleRef}
            data-testid="logs-console"
            onScroll={handleConsoleScroll}
            className="bg-[var(--console-bg)] text-slate-200 font-mono text-[12px] leading-relaxed p-4 max-h-[460px] overflow-y-auto space-y-1.5 select-text"
          >
            {filtered.map((entry, idx) => {
              const lv = normalizeLevel(entry?.level);
              const ts = String(entry?.timestamp ?? "");
              const comp = String(entry?.component ?? "");
              const msg = String(entry?.message ?? "");
              const fieldEntries = extractFieldEntries(entry?.fields);
              const color =
                lv === "error"
                  ? "text-red-400"
                  : lv === "warn"
                    ? "text-amber-400"
                    : lv === "debug"
                      ? "text-purple-400"
                      : "text-sky-400";
              return (
                <div
                  key={`${source}-${entry?.seq ?? idx}-${ts}`}
                  className="flex items-start gap-2.5"
                >
                  <span className="text-slate-500 shrink-0 tabular-nums" title={ts}>
                    {formatTimestampShort(ts)}
                  </span>
                  <span className={`uppercase w-11 shrink-0 font-semibold ${color}`}>{lv}</span>
                  <span className="text-slate-400 shrink-0">{comp}</span>
                  <div className="min-w-0 flex-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="text-slate-200 break-words">{msg}</span>
                    {fieldEntries.length > 0 && (
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {fieldEntries.map(([k, v]) => (
                          <span
                            key={k}
                            title={`${k}=${v}`}
                            className="inline-flex items-center px-1.5 py-0.5 rounded bg-slate-800/90 border border-slate-700/70 text-[11px] leading-tight text-slate-300 max-w-[260px] truncate"
                          >
                            <span className="text-slate-400">{k}=</span>
                            <span className="text-slate-100 truncate">{v}</span>
                          </span>
                        ))}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {scrollPaused && filtered.length > 0 && (
          <div className="absolute bottom-3 right-4">
            <Button
              variant="primary"
              size="sm"
              icon={<ArrowDown className="w-3.5 h-3.5" />}
              onClick={handleResumeAutoScroll}
            >
              {t("activity.logsResumeAutoScroll")}
            </Button>
          </div>
        )}
      </Card>

      <ConfirmDialog
        open={confirmClearOpen}
        title={t("activity.logsClearTitle")}
        description={t("activity.logsClearDesc")}
        confirmLabel={t("activity.logsClear")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={clearing}
        onClose={() => setConfirmClearOpen(false)}
        onConfirm={async () => {
          setClearing(true);
          try {
            await onClearCore();
            setConfirmClearOpen(false);
          } finally {
            setClearing(false);
          }
        }}
      />
    </div>
  );
}
