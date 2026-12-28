import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  Clock,
  Eye,
  Globe,
  History,
  Plus,
  RefreshCw,
  Save,
  Shield,
  Square,
  Undo2,
  Zap,
} from "lucide-react";
import type {
  ApplyOutcome,
  CoreSnapshot,
  HostsBackupInfo,
  HostsRawDocument,
  HostsRawWriteOptions,
  JobSnapshot,
  NavPage,
} from "../types/api";
import { useI18n } from "../i18n";
import { Badge, Button, Card, ConfirmDialog, EmptyState, SegmentedControl, Switch } from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import {
  formatShortTime,
  isValidHostsDomain,
  isValidHostsIP,
  pickEarliestNextTime,
} from "../utils/validation";
import { classifyWithLocale } from "../utils/applyOutcomeToast";
import { useBusySet } from "../state/useBusySet";

type ModeChoice = "hosts" | "sni" | "both";
type BottomTab = "mappings" | "backups" | "editor";

interface HomePageProps {
  snapshot: CoreSnapshot;
  backups: HostsBackupInfo[];
  activeJob: JobSnapshot | null;
  hostsCommitSeq?: number;
  onSetMode: (hostsOptimize: boolean, sniGuard: boolean) => Promise<void>;
  onOptimize: () => Promise<void>;
  onStop: () => Promise<void>;
  onRestoreBackup: (backupId: string) => Promise<void>;
  onPreviewBackup?: (backupId: string) => Promise<void>;
  onLoadHostsRaw: () => Promise<HostsRawDocument>;
  onSaveHostsRaw: (opts: HostsRawWriteOptions) => Promise<ApplyOutcome | undefined>;
  onToggleProxy: (enable: boolean) => Promise<void>;
  onCancelJob: (jobId: string) => Promise<void>;
  onNavigate: (page: NavPage) => void;
  onDirtyChange?: (dirty: boolean) => void;
}

function deriveMode(snapshot: CoreSnapshot): ModeChoice | "off" {
  const { hostsOptimize, sniGuard } = snapshot.modes;
  if (hostsOptimize && sniGuard) return "both";
  if (hostsOptimize) return "hosts";
  if (sniGuard) return "sni";
  return "off";
}

export function HomePage({
  snapshot,
  backups,
  activeJob,
  hostsCommitSeq = 0,
  onSetMode,
  onOptimize,
  onStop,
  onRestoreBackup,
  onPreviewBackup,
  onLoadHostsRaw,
  onSaveHostsRaw,
  onToggleProxy,
  onCancelJob,
  onNavigate,
  onDirtyChange,
}: HomePageProps) {
  const { t, locale } = useI18n();
  const [bottomTab, setBottomTab] = useState<BottomTab>("mappings");
  const [backupToRestore, setBackupToRestore] = useState<HostsBackupInfo | null>(null);
  const { isBusy, anyBusy, runBusy: handleAction } = useBusySet();

  // Manual Hosts Editor state
  const [hostsDoc, setHostsDoc] = useState<HostsRawDocument | null>(null);
  const [hostsReloadRequired, setHostsReloadRequired] = useState(false);
  const [editorContent, setEditorContent] = useState("");
  const [editorDirty, setEditorDirty] = useState(false);
  const [loadingHosts, setLoadingHosts] = useState(false);
  const [savingHosts, setSavingHosts] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [editorWarning, setEditorWarning] = useState<string | null>(null);
  const [quickIp, setQuickIp] = useState("");
  const [quickDomain, setQuickDomain] = useState("");
  const [quickError, setQuickError] = useState<string | null>(null);
  const loadReqSeqRef = useRef(0);
  const lastCommitSeqRef = useRef(hostsCommitSeq);
  const onLoadHostsRawRef = useRef(onLoadHostsRaw);
  onLoadHostsRawRef.current = onLoadHostsRaw;

  useEffect(() => {
    onDirtyChange?.(editorDirty);
    return () => {
      onDirtyChange?.(false);
    };
  }, [editorDirty, onDirtyChange]);

  const loadHostsRaw = async () => {
    const reqId = ++loadReqSeqRef.current;
    setLoadingHosts(true);
    setEditorError(null);
    setEditorWarning(null);
    setQuickError(null);
    try {
      const doc = await onLoadHostsRawRef.current();
      if (reqId !== loadReqSeqRef.current) return;
      setHostsDoc(doc);
      setHostsReloadRequired(false);
      setEditorContent(doc.content);
      setEditorDirty(false);
    } catch (e) {
      if (reqId !== loadReqSeqRef.current) return;
      setEditorError(e instanceof Error ? e.message : String(e));
    } finally {
      if (reqId === loadReqSeqRef.current) {
        setLoadingHosts(false);
      }
    }
  };

  useEffect(() => {
    if (hostsCommitSeq === lastCommitSeqRef.current) return;
    lastCommitSeqRef.current = hostsCommitSeq;
    if (bottomTab === "editor" && hostsDoc && !editorDirty && !savingHosts) {
      void loadHostsRaw();
    }
  }, [bottomTab, editorDirty, hostsCommitSeq, hostsDoc, savingHosts]);

  const handleSwitchBottomTab = (next: BottomTab) => {
    setBottomTab(next);
    if (next === "editor" && (!hostsDoc || !editorDirty)) {
      void loadHostsRaw();
    }
  };

  // Require a loaded HostsRawDocument before permitting editing, Quick-Add, or Save so
  // a failed initial load can never submit empty textarea content against `snapshot.hosts.digest`
  // and silently truncate the system hosts file.
  const editorLoaded = Boolean(hostsDoc);
  const editorWritable = Boolean(hostsDoc && hostsDoc.writable);
  const hasValidDigest = Boolean(hostsDoc && hostsDoc.digest);
  const canEditHosts = editorWritable && hasValidDigest && !hostsReloadRequired;
  const editorPath = hostsDoc?.path || snapshot.hosts.path;

  const handleQuickAdd = () => {
    if (!canEditHosts || loadingHosts || savingHosts) return;
    const ip = quickIp.trim();
    const domain = quickDomain.trim();
    if (!isValidHostsIP(ip)) {
      setQuickError(t("home.hostsInvalidIp"));
      return;
    }
    if (!isValidHostsDomain(domain)) {
      setQuickError(t("home.hostsInvalidDomain"));
      return;
    }
    setQuickError(null);
    setEditorError(null);
    setEditorWarning(null);
    const line = `${ip} ${domain}`;
    setEditorContent((prev) => {
      if (!prev) return `${line}\n`;
      return prev.endsWith("\n") ? `${prev}${line}\n` : `${prev}\n${line}\n`;
    });
    setEditorDirty(true);
    setQuickIp("");
    setQuickDomain("");
  };

  const handleSaveHostsRaw = async () => {
    if (!editorDirty || !canEditHosts || !hostsDoc?.digest || savingHosts || loadingHosts) return;
    setSavingHosts(true);
    setEditorError(null);
    setEditorWarning(null);
    try {
      const outcome = await onSaveHostsRaw({
        content: editorContent,
        expectedDigest: hostsDoc.digest,
        createBackup: true,
        flushDns: true,
      });
      const classified = classifyWithLocale(outcome, t);
      if (!classified.hostsCommitted) {
        setEditorError(classified.detail || "Save failed");
        return;
      }
      const reqId = ++loadReqSeqRef.current;
      try {
        const refreshed = await onLoadHostsRawRef.current();
        if (reqId === loadReqSeqRef.current) {
          setHostsDoc(refreshed);
          setHostsReloadRequired(false);
          setEditorContent(refreshed.content);
          setEditorDirty(false);
          if (classified.status === "partial") {
            setEditorWarning(
              t("home.hostsSavedPartialBanner", { detail: classified.detail || "partial" }),
            );
          }
        }
      } catch (reloadErr) {
        if (reqId === loadReqSeqRef.current) {
          // Core requires a fresh `expectedDigest` on every raw hosts write.
          // Preserve `editorContent` so the user never loses edits (can copy or Reload),
          // and disable Save until Reload refreshes the digest.
          setHostsReloadRequired(true);
          setHostsDoc((prev) => (prev ? { ...prev, digest: "" } : null));
          const errMsg = reloadErr instanceof Error ? reloadErr.message : String(reloadErr);
          const partialPrefix =
            classified.status === "partial" && classified.detail
              ? `${t("home.hostsSavedPartialBanner", { detail: classified.detail })} · `
              : "";
          setEditorError(`${partialPrefix}${errMsg} — ${t("home.hostsReloadRequired")}`);
        }
      }
    } catch (e) {
      setEditorError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingHosts(false);
    }
  };

  const mode = deriveMode(snapshot);
  const modeDesc =
    mode === "both"
      ? t("home.modeDescBoth")
      : mode === "hosts"
        ? t("home.modeDescHosts")
        : mode === "sni"
          ? t("home.modeDescSni")
          : t("home.modeDescOff");

  const handleModeChange = async (next: ModeChoice) => {
    await handleAction("mode", () =>
      onSetMode(next === "hosts" || next === "both", next === "sni" || next === "both"),
    );
  };

  const autoUpdateActive = Boolean(
    snapshot.scheduler.running ||
      snapshot.ipAutoUpdate?.running ||
      snapshot.speedTestSchedule?.running,
  );
  const nextAutoTimeRaw = pickEarliestNextTime([
    { running: snapshot.scheduler.running, nextAt: snapshot.scheduler.nextRefreshAt },
    { running: snapshot.ipAutoUpdate?.running, nextAt: snapshot.ipAutoUpdate?.nextAttemptAt },
    { running: snapshot.speedTestSchedule?.running, nextAt: snapshot.speedTestSchedule?.nextRunAt },
  ]);
  const nextAutoTime = formatShortTime(nextAutoTimeRaw, locale);
  const hostEntries = Array.isArray(snapshot.hosts?.entries) ? snapshot.hosts.entries : [];
  const rules = Array.isArray(snapshot.rules) ? snapshot.rules : [];
  const safeBackups = Array.isArray(backups) ? backups : [];
  const dynamicCount = snapshot.hosts.dynamicEntryCount ?? 0;
  const mappingCount = snapshot.hosts.entryCount + dynamicCount;
  const isActivated = mappingCount > 0;
  const isWorking = activeJob?.kind === "apply";
  const hasActiveJob = Boolean(activeJob);
  const proxyLockedOn = snapshot.modes.sniGuard && snapshot.proxy.running;
  const cfgProxy = snapshot.config?.proxy as { sniMode?: unknown } | undefined;
  const effectiveSniMode =
    typeof cfgProxy?.sniMode === "string" && cfgProxy.sniMode
      ? cfgProxy.sniMode
      : snapshot.proxy.sniMode;
  const isPassthroughSni = effectiveSniMode === "passthrough";

  return (
    <PageShell title={t("home.title")}>
      {/* Hosts Write Warning Banner */}
      {snapshot.hosts.writeError && (
        <Card
          role="alert"
          className="nh-banner px-4 py-3 flex items-start gap-2.5 bg-[var(--warn-soft)] text-[var(--warn)] text-[12.5px] select-text"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="leading-snug break-words">{snapshot.hosts.writeError}</span>
        </Card>
      )}

      {/* Running Job Progress Banner */}
      {activeJob && (
        <Card className="nh-banner px-4 py-3 flex items-center justify-between gap-4 border border-[var(--primary-soft-hover)]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-2 h-2 rounded-full bg-[var(--primary)] nh-pulse-dot shrink-0" />
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--text)] truncate">
                {activeJob.message || t("home.runningJob", { kind: activeJob.kind })}
              </div>
              {activeJob.total > 0 && (
                <div
                  role="progressbar"
                  aria-label={activeJob.message || t("home.runningJob", { kind: activeJob.kind })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(100, Math.round((activeJob.done / activeJob.total) * 100))}
                  className="mt-1.5 h-1.5 w-48 rounded-full bg-[var(--bg)] overflow-hidden"
                >
                  <div
                    className="h-full bg-[var(--primary)] nh-progress-shimmer transition-all duration-300 ease-out"
                    style={{
                      width: `${Math.min(100, Math.round((activeJob.done / activeJob.total) * 100))}%`,
                    }}
                  />
                </div>
              )}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            icon={<Square className="w-3 h-3" />}
            onClick={() => void onCancelJob(activeJob.jobId).catch(() => {})}
          >
            {t("home.cancelJob")}
          </Button>
        </Card>
      )}

      {/* Primary Hero Control Card */}
      <Card className={`p-6 space-y-5 ${isActivated ? "nh-hero-active" : ""}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2.5">
              <span
                key={isWorking ? "working" : isActivated ? "active" : "idle"}
                className="inline-flex nh-action-pop"
              >
                {isWorking ? (
                  <Badge tone="primary" dot pulse>
                    {t("home.statusStarting")}
                  </Badge>
                ) : isActivated ? (
                  <Badge tone="success" dot pulse>
                    {t("home.statusActivated")}
                  </Badge>
                ) : (
                  <Badge tone="neutral" dot>
                    {t("home.statusInactive")}
                  </Badge>
                )}
              </span>
              <span className="text-[12px] text-[var(--muted)] tabular-nums">
                {snapshot.hosts.writable ? t("home.writable") : t("home.readOnly")}
              </span>
              {isActivated && (
                <span className="text-[12px] text-[var(--success)] font-medium tabular-nums nh-chip-in">
                  · {t("home.entriesCount", { count: snapshot.hosts.entryCount })}
                  {dynamicCount > 0 && <> · {t("home.dynamicCount", { count: dynamicCount })}</>}
                </span>
              )}
            </div>
            <p
              key={mode}
              className="text-[13.5px] text-[var(--text-secondary)] max-w-[520px] nh-tab-panel"
            >
              {modeDesc}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {isActivated ? (
              <>
                <Button
                  variant="secondary"
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                  loading={isBusy("optimize") || isWorking}
                  disabled={mode === "off" || isBusy("stop") || hasActiveJob}
                  onClick={() => void handleAction("optimize", onOptimize)}
                >
                  {t("home.updateNow")}
                </Button>
                <Button
                  variant="danger"
                  icon={<Square className="w-3.5 h-3.5" />}
                  title={t("home.restoreHint")}
                  loading={isBusy("stop")}
                  disabled={isBusy("optimize") || isWorking}
                  onClick={() => void handleAction("stop", onStop)}
                >
                  {t("home.stopNow")}
                </Button>
              </>
            ) : (
              <Button
                variant="primary"
                icon={<Zap className="w-3.5 h-3.5" />}
                loading={isBusy("optimize") || isWorking}
                disabled={hasActiveJob || mode === "off"}
                onClick={() => void handleAction("optimize", onOptimize)}
              >
                {t("home.optimizeNow")}
              </Button>
            )}
          </div>
        </div>

        <SegmentedControl<ModeChoice>
          ariaLabel={t("home.title")}
          fullWidth
          disabled={isBusy("mode")}
          value={mode === "off" ? null : mode}
          onChange={(val) => void handleModeChange(val)}
          options={[
            { value: "hosts", label: t("home.modeHosts") },
            { value: "sni", label: t("home.modeSni") },
            { value: "both", label: t("home.modeBoth") },
          ]}
        />
      </Card>

      {/* Clean 3-Card Metric Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="nh-card-interactive p-4 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between text-[var(--text-secondary)]">
            <span className="text-[12px] font-medium flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5" />
              {t("home.acceleratedHosts")}
            </span>
            <button
              type="button"
              onClick={() => onNavigate("rules")}
              className="inline-flex items-center gap-0.5 text-[11.5px] text-[var(--primary-text)] hover:underline cursor-pointer"
            >
              {t("home.viewAll")}
              <ArrowUpRight className="w-3 h-3" />
            </button>
          </div>
          <div className="flex items-baseline justify-between">
            <span
              key={mappingCount}
              className="text-[26px] font-semibold tracking-[-0.02em] text-[var(--text)] tabular-nums nh-num-pop"
            >
              {mappingCount}
            </span>
            <span className="text-[12px] text-[var(--muted)] tabular-nums">
              {rules.filter((r) => r.enabled).length}/{rules.length}{" "}
              {t("nav.rules").toLowerCase()}
            </span>
          </div>
        </Card>

        <Card className="nh-card-interactive p-4 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between text-[var(--text-secondary)]">
            <span className="text-[12px] font-medium flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5" />
              {t("home.sniProxy")}
            </span>
            <span title={proxyLockedOn ? t("proxy.lockedBySniGuard") : undefined}>
              <Switch
                checked={snapshot.proxy.running}
                disabled={proxyLockedOn || isBusy("proxy")}
                label={t("home.sniProxy")}
                onChange={(checked) => {
                  if (proxyLockedOn && !checked) return;
                  void handleAction("proxy", () => onToggleProxy(checked));
                }}
              />
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[15px] font-semibold text-[var(--text)]">
              {snapshot.proxy.running ? t("common.active") : t("common.off")}
            </span>
            <div className="flex items-center gap-2">
              {isPassthroughSni && !snapshot.ca.systemTrusted ? (
                <Badge tone="primary" dot>
                  {t("home.passthroughBadge")}
                </Badge>
              ) : (
                <Badge tone={snapshot.ca.systemTrusted ? "success" : "warn"} dot>
                  {snapshot.ca.systemTrusted ? t("home.trusted") : t("home.untrusted")}
                </Badge>
              )}
              <button
                type="button"
                onClick={() => onNavigate("proxy")}
                aria-label={t("home.configure")}
                className="text-[var(--primary-text)] hover:opacity-80 cursor-pointer"
              >
                <ArrowUpRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </Card>

        <Card className="nh-card-interactive p-4 flex flex-col justify-between gap-3">
          <div className="flex items-center justify-between text-[var(--text-secondary)]">
            <span className="text-[12px] font-medium flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5" />
              {t("home.autoUpdate")}
            </span>
            <button
              type="button"
              onClick={() => onNavigate("settings")}
              className="inline-flex items-center gap-0.5 text-[11.5px] text-[var(--primary-text)] hover:underline cursor-pointer"
            >
              {t("home.configure")}
              <ArrowUpRight className="w-3 h-3" />
            </button>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[15px] font-semibold text-[var(--text)]">
              {autoUpdateActive ? t("common.active") : t("common.paused")}
            </span>
            <span className="text-[11.5px] text-[var(--muted)] tabular-nums truncate">
              {nextAutoTime !== "—" ? nextAutoTime : t("common.off")}
            </span>
          </div>
        </Card>
      </div>

      {/* Managed Hosts, Backups & Manual Editor Card */}
      <Card className="overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[var(--divider)] flex items-center justify-between gap-3">
          <SegmentedControl<BottomTab>
            ariaLabel={t("home.managedHosts")}
            value={bottomTab}
            onChange={handleSwitchBottomTab}
            options={[
              {
                value: "mappings",
                label: `${t("home.managedHosts")} (${hostEntries.length})`,
              },
              {
                value: "backups",
                label: `${t("home.backups")} (${safeBackups.length})`,
              },
              {
                value: "editor",
                label: t("home.editHosts"),
              },
            ]}
          />
        </div>

        <div key={bottomTab} className="nh-tab-panel">
          {bottomTab === "mappings" ? (
          hostEntries.length === 0 ? (
            <EmptyState icon={<Globe className="w-5 h-5" />} message={dynamicCount > 0 ? t("home.dynamicCount", { count: dynamicCount }) : t("home.noHosts")} />
          ) : (
            <div className="divide-y divide-[var(--divider)] select-text">
              {hostEntries.map((entry) => (
                <div
                  key={`${entry.domain}-${entry.ip}`}
                  className="px-5 py-2.5 flex items-center justify-between gap-4 hover:bg-[var(--surface-hover)] transition-colors"
                >
                  <span className="font-mono text-[12.5px] text-[var(--text)] truncate">
                    {entry.domain}
                  </span>
                  <div className="flex items-center gap-3 shrink-0">
                    {entry.ruleId && (
                      <span className="text-[11.5px] text-[var(--muted)] hidden sm:inline">
                        {entry.ruleId}
                      </span>
                    )}
                    <span className="font-mono text-[12px] text-[var(--text-secondary)] tabular-nums">
                      {entry.ip}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : bottomTab === "backups" ? (
          safeBackups.length === 0 ? (
            <EmptyState icon={<History className="w-5 h-5" />} message={t("home.noBackups")} />
          ) : (
            <div className="divide-y divide-[var(--divider)]">
              {safeBackups.map((b) => (
                <div
                  key={b.id}
                  className="px-5 py-3 flex items-center justify-between gap-4 hover:bg-[var(--surface-hover)] transition-colors"
                >
                  <div className="min-w-0 select-text">
                    <div className="font-mono text-[12.5px] text-[var(--text)] truncate">{b.id}</div>
                    <div className="text-[11.5px] text-[var(--muted)] tabular-nums">
                      {formatShortTime(b.createdAt, locale)} · {t("home.entriesCount", { count: b.entryCount })}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {onPreviewBackup && (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={<Eye className="w-3.5 h-3.5" />}
                        loading={isBusy(`previewBackup:${b.id}`)}
                        onClick={() =>
                          void handleAction(`previewBackup:${b.id}`, () => onPreviewBackup(b.id))
                        }
                      >
                        {t("rules.subPreview")}
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={anyBusy}
                      onClick={() => setBackupToRestore(b)}
                    >
                      {t("home.restoreAction")}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : (
          <div className="p-5 space-y-3.5">
            {/* Hosts file header & actions */}
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  title={editorPath}
                  className="font-mono text-[12px] text-[var(--text-secondary)] truncate max-w-[320px] select-text"
                >
                  {editorPath || "—"}
                </span>
                <Badge tone={editorWritable ? "success" : "warn"} dot>
                  {editorWritable ? t("home.writable") : t("home.readOnly")}
                </Badge>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {editorDirty && (
                  <>
                    <Badge tone="warn" className="nh-chip-in">
                      {t("settings.unsavedChanges")}
                    </Badge>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Undo2 className="w-3.5 h-3.5" />}
                      disabled={savingHosts || loadingHosts || !hostsDoc}
                      onClick={() => {
                        if (!hostsDoc) return;
                        setEditorContent(hostsDoc.content);
                        setEditorDirty(false);
                        setEditorError(null);
                        setEditorWarning(null);
                        setQuickError(null);
                      }}
                    >
                      {t("common.discard")}
                    </Button>
                  </>
                )}
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<RefreshCw className="w-3.5 h-3.5" />}
                  loading={loadingHosts}
                  disabled={savingHosts}
                  onClick={() => void loadHostsRaw()}
                >
                  {t("home.hostsReload")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  icon={<Save className="w-3.5 h-3.5" />}
                  loading={savingHosts}
                  disabled={!editorDirty || !canEditHosts || loadingHosts || savingHosts}
                  onClick={() => void handleSaveHostsRaw()}
                >
                  {t("common.save")}
                </Button>
              </div>
            </div>

            {/* Quick-Add Entry helper bar */}
            <div className="space-y-1.5">
              <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                <input
                  aria-label={t("home.hostsQuickIpPlaceholder")}
                  aria-invalid={Boolean(quickError)}
                  disabled={!canEditHosts || loadingHosts || savingHosts}
                  value={quickIp}
                  onChange={(e) => {
                    setQuickIp(e.target.value);
                    if (quickError) setQuickError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleQuickAdd();
                  }}
                  placeholder={t("home.hostsQuickIpPlaceholder")}
                  className="w-full sm:w-44 px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)] disabled:opacity-50"
                />
                <input
                  aria-label={t("home.hostsQuickDomainPlaceholder")}
                  aria-invalid={Boolean(quickError)}
                  disabled={!canEditHosts || loadingHosts || savingHosts}
                  value={quickDomain}
                  onChange={(e) => {
                    setQuickDomain(e.target.value);
                    if (quickError) setQuickError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleQuickAdd();
                  }}
                  placeholder={t("home.hostsQuickDomainPlaceholder")}
                  className="flex-1 min-w-0 px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)] disabled:opacity-50"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus className="w-3.5 h-3.5" />}
                  disabled={
                    !canEditHosts ||
                    loadingHosts ||
                    savingHosts ||
                    !quickIp.trim() ||
                    !quickDomain.trim()
                  }
                  onClick={handleQuickAdd}
                >
                  {t("home.hostsQuickAdd")}
                </Button>
              </div>
              {quickError && (
                <p role="alert" className="text-[12px] text-[var(--danger)]">
                  {quickError}
                </p>
              )}
            </div>

            {editorWarning && (
              <div
                role="status"
                className="px-3.5 py-2.5 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{editorWarning}</span>
              </div>
            )}

            {editorError && (
              <div
                role="alert"
                className="px-3.5 py-2.5 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2 select-text"
              >
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span className="leading-snug break-words">{editorError}</span>
              </div>
            )}

            <textarea
              aria-label={t("home.editHosts")}
              rows={10}
              spellCheck={false}
              readOnly={!canEditHosts || savingHosts}
              disabled={!editorLoaded || savingHosts}
              value={editorContent}
              onChange={(e) => {
                if (!canEditHosts) return;
                setEditorContent(e.target.value);
                setEditorDirty(true);
                if (editorError) setEditorError(null);
                if (editorWarning) setEditorWarning(null);
              }}
              placeholder={t("home.hostsEditorPlaceholder")}
              className="w-full px-3.5 py-2.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] leading-relaxed text-[var(--text)] placeholder:text-[var(--muted)] resize-y focus:outline-none focus:border-[var(--primary)] disabled:opacity-60"
            />
          </div>
          )}
        </div>
      </Card>

      <ConfirmDialog
        open={Boolean(backupToRestore)}
        title={t("home.restoreBackupTitle")}
        description={t("home.restoreBackupDesc", { id: backupToRestore?.id ?? "" })}
        confirmLabel={t("home.restoreAction")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={isBusy("restoreBackup")}
        onClose={() => setBackupToRestore(null)}
        onConfirm={async () => {
          if (!backupToRestore) return;
          const ok = await handleAction("restoreBackup", () =>
            onRestoreBackup(backupToRestore.id),
          );
          if (ok) setBackupToRestore(null);
        }}
      />
    </PageShell>
  );
}
