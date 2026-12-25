import { useEffect, useId, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import type {
  UpdateCheckResult,
  UpdateInstallResult,
  UpdateProgressEvent,
} from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, CopyButton, Dialog } from "../ui";
import { formatByteSize, formatShortTime } from "../../utils/validation";

interface UpdateModalProps {
  open: boolean;
  appVersion: string;
  checking: boolean;
  installing: boolean;
  updateInfo: UpdateCheckResult | null;
  updateError: string | null;
  progress: UpdateProgressEvent | null;
  lastInstallResult?: UpdateInstallResult | null;
  onCheckNow: () => Promise<void>;
  onDownloadAndInstall: () => Promise<void>;
  onCancelDownload?: () => Promise<void>;
  onClose: () => void;
}

/**
 * Strips HTML comments (such as GitHub auto-generated release note markers) and collapses
 * excessive vertical whitespace while keeping all content strictly escaped as text.
 */
function sanitizeReleaseNotes(raw: string): string {
  return raw
    .replace(/\r\n?/g, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Renders inline Markdown tokens (**bold**, `code`, [label](url), and GitHub compare URLs)
 * strictly as React nodes (zero dangerouslySetInnerHTML; raw HTML tags remain safely escaped).
 */
function renderInlineMarkdown(text: string): ReactNode[] {
  const tokenRe = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s)]+)/g;
  const parts: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      parts.push(
        <strong key={key++} className="font-semibold text-[var(--text)]">
          {token.slice(2, -2)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      parts.push(
        <code
          key={key++}
          className="px-1.5 py-0.5 rounded bg-[var(--surface-hover)] border border-[var(--divider)] font-mono text-[11px] text-[var(--text)]"
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
      if (linkMatch) {
        parts.push(
          <span
            key={key++}
            title={linkMatch[2]}
            className="font-medium text-[var(--primary-text)] underline decoration-[var(--primary)]/40 underline-offset-2"
          >
            {linkMatch[1]}
          </span>,
        );
      } else {
        parts.push(token);
      }
    } else {
      const compareMatch = token.match(/\/compare\/([^\s/]+)$/);
      parts.push(
        <span
          key={key++}
          title={token}
          className="font-mono text-[11px] text-[var(--primary-text)] bg-[var(--primary-soft)]/60 px-1.5 py-0.5 rounded break-all"
        >
          {compareMatch ? compareMatch[1] : token}
        </span>,
      );
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

function renderReleaseNotesBlocks(cleaned: string): ReactNode[] {
  const lines = cleaned.split("\n");
  const nodes: ReactNode[] = [];
  let listItems: string[] = [];
  let key = 0;

  const flushList = () => {
    if (listItems.length === 0) return;
    const items = listItems;
    listItems = [];
    nodes.push(
      <ul key={key++} className="space-y-1.5">
        {items.map((item, idx) => (
          <li key={idx} className="flex items-start gap-2 text-[12px] leading-relaxed text-[var(--text-secondary)]">
            <span
              aria-hidden="true"
              className="mt-[7px] w-1.5 h-1.5 rounded-full bg-[var(--primary)]/70 shrink-0"
            />
            <span className="min-w-0 break-words">{renderInlineMarkdown(item)}</span>
          </li>
        ))}
      </ul>,
    );
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flushList();
      continue;
    }
    const bulletMatch = line.match(/^[-*]\s+(.*)$/);
    if (bulletMatch) {
      listItems.push(bulletMatch[1]);
      continue;
    }
    flushList();
    const headingMatch = line.match(/^#{1,4}\s+(.*)$/);
    if (headingMatch) {
      nodes.push(
        <div
          key={key++}
          className="text-[12px] font-semibold text-[var(--text)] pt-1.5 first:pt-0 tracking-[-0.01em]"
        >
          {renderInlineMarkdown(headingMatch[1])}
        </div>,
      );
      continue;
    }
    nodes.push(
      <p key={key++} className="text-[12px] leading-relaxed text-[var(--text-secondary)] break-words">
        {renderInlineMarkdown(line)}
      </p>,
    );
  }
  flushList();
  return nodes;
}

export function UpdateModal({
  open,
  appVersion,
  checking,
  installing,
  updateInfo,
  updateError,
  progress,
  lastInstallResult,
  onCheckNow,
  onDownloadAndInstall,
  onCancelDownload,
  onClose,
}: UpdateModalProps) {
  const { t, locale } = useI18n();
  const notesPanelId = useId();
  const [notesOpen, setNotesOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      setNotesOpen(false);
    }
  }, [open]);

  const updateAvailable = Boolean(updateInfo?.updateAvailable);
  const canDownload = Boolean(
    updateAvailable && (updateInfo?.canDownload ?? updateInfo?.canAutoInstall),
  );
  const canAutoInstall = Boolean(canDownload && updateInfo?.canAutoInstall);
  const noReleaseYet = Boolean(updateInfo?.noReleaseYet && !updateAvailable);
  const publishedStr = formatShortTime(updateInfo?.publishedAt, locale);
  const cleanedNotes = updateInfo?.releaseNotes ? sanitizeReleaseNotes(updateInfo.releaseNotes) : "";

  const installMatchesLatest = Boolean(
    lastInstallResult &&
      updateInfo &&
      lastInstallResult.version === updateInfo.latestVersion,
  );
  const reusedCached = Boolean(installMatchesLatest && lastInstallResult?.reusedCached);

  const stageLabel =
    progress?.stage === "verifying"
      ? t("update.stageVerifying")
      : progress?.stage === "installing"
        ? t("update.stageInstalling")
        : progress?.stage === "canceled"
          ? t("update.stageCanceled")
          : t("update.stageDownloading");

  const canCancel = Boolean(
    installing &&
      onCancelDownload &&
      (!progress?.stage || progress.stage === "downloading"),
  );

  const progressPct =
    progress?.stage === "verifying" || progress?.stage === "installing"
      ? 100
      : typeof progress?.percent === "number"
        ? Math.min(100, Math.max(0, progress.percent))
        : undefined;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={t("update.title")}
      closeLabel={t("common.close")}
      disableClose={installing}
      initialFocus="container"
      maxWidthClass="max-w-[460px]"
      footer={
        <div
          className={`w-full flex flex-wrap items-center gap-2 ${
            canDownload ? "justify-between" : "justify-end"
          }`}
        >
          <Button
            variant={canDownload ? "ghost" : "primary"}
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={checking}
            disabled={installing}
            onClick={() => void onCheckNow()}
          >
            {t("update.checkForUpdates")}
          </Button>
          {(canCancel || canDownload) && (
            <div className="flex items-center gap-2">
              {canCancel && (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<X className="w-3.5 h-3.5" />}
                  onClick={() => void onCancelDownload?.()}
                >
                  {t("update.cancelDownload")}
                </Button>
              )}
              {canDownload && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={<ArrowDownToLine className="w-3.5 h-3.5" />}
                  loading={installing}
                  disabled={checking || installing}
                  onClick={() => void onDownloadAndInstall()}
                >
                  {canAutoInstall ? t("update.downloadAndInstall") : t("update.downloadAndOpen")}
                </Button>
              )}
            </div>
          )}
        </div>
      }
    >
      <div className="space-y-3.5">
        {/* Clean Version Summary */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div
              aria-hidden="true"
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 border ${
                checking || updateAvailable
                  ? "bg-[var(--primary-soft)] text-[var(--primary)] border-[var(--primary-soft-hover)]"
                  : noReleaseYet
                    ? "bg-[var(--surface-hover)] text-[var(--muted)] border-[var(--divider)]"
                    : "bg-[var(--success-soft)] text-[var(--success)] border-[var(--success-soft)]"
              }`}
            >
              {checking ? (
                <RefreshCw className="w-4 h-4 animate-spin" />
              ) : updateAvailable ? (
                <Sparkles className="w-4 h-4" />
              ) : (
                <CheckCircle2 className="w-4 h-4" />
              )}
            </div>

            <div className="min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="font-mono text-[13px] font-medium text-[var(--text-secondary)] tabular-nums">
                  v{updateInfo?.currentVersion || appVersion}
                </span>
                {updateInfo &&
                  !noReleaseYet &&
                  updateInfo.latestVersion !== (updateInfo.currentVersion || appVersion) && (
                    <>
                      <ArrowRight className="w-3.5 h-3.5 text-[var(--muted)] shrink-0" />
                      <span className="font-mono text-[15px] font-semibold text-[var(--text)] tabular-nums">
                        v{updateInfo.latestVersion}
                      </span>
                    </>
                  )}
              </div>
              <div className="text-[11.5px] text-[var(--muted)] mt-0.5 truncate">
                {publishedStr !== "—"
                  ? publishedStr
                  : `${t("update.currentVersion")} v${updateInfo?.currentVersion || appVersion}`}
                {updateInfo?.assetSize ? ` · ${formatByteSize(updateInfo.assetSize)}` : ""}
              </div>
            </div>
          </div>

          <div className="shrink-0">
            {checking ? (
              <Badge tone="primary" dot pulse>
                {t("update.checking")}
              </Badge>
            ) : updateAvailable && updateInfo ? (
              <Badge tone="primary" dot pulse>
                {t("update.availableBadge", { version: updateInfo.latestVersion })}
              </Badge>
            ) : noReleaseYet ? (
              <Badge tone="neutral">{t("update.noReleaseYet")}</Badge>
            ) : updateInfo ? (
              <Badge tone="success">
                <CheckCircle2 className="w-3 h-3" />
                {t("update.upToDate")}
              </Badge>
            ) : null}
          </div>
        </div>

        {/* Live Download / Verify / Install Progress */}
        {installing && (
          <div className="p-3 rounded-xl bg-[var(--primary-soft)]/45 border border-[var(--primary-soft-hover)] space-y-2">
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="font-medium text-[var(--text)]">{stageLabel}</span>
              <span className="font-mono text-[11.5px] text-[var(--text-secondary)] tabular-nums">
                {progress?.downloadedBytes
                  ? `${formatByteSize(progress.downloadedBytes)}${
                      progress.totalBytes ? ` / ${formatByteSize(progress.totalBytes)}` : ""
                    }`
                  : ""}
                {typeof progressPct === "number" ? ` · ${progressPct}%` : ""}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={stageLabel}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={progressPct ?? 0}
              className="h-2 w-full rounded-full bg-[var(--bg)] overflow-hidden"
            >
              <div
                className="h-full bg-[var(--primary)] nh-progress-shimmer transition-all duration-200 ease-out"
                style={{ width: `${progressPct ?? 35}%` }}
              />
            </div>
          </div>
        )}

        {/* Reused Cached Installer Notice */}
        {reusedCached && !installing && (
          <div
            role="status"
            className="px-3 py-2 rounded-xl bg-[var(--success-soft)] text-[var(--success)] text-[12px] flex items-center gap-2 select-text"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{t("update.reusedCached")}</span>
          </div>
        )}

        {installMatchesLatest && lastInstallResult?.guidance && !installing && (
          <div
            role="status"
            className="px-3 py-2 rounded-xl bg-[var(--surface-subtle)] border border-[var(--divider)] text-[var(--text-secondary)] text-[12px] select-text break-words"
          >
            {lastInstallResult.guidance}
          </div>
        )}

        {/* Inline Error Alert */}
        {updateError && (
          <div
            role="alert"
            className="px-3 py-2 rounded-xl bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2 select-text"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="leading-snug break-words">{updateError}</span>
          </div>
        )}

        {/* Collapsible Release Notes (Collapsed by Default with Smooth Accordion Animation) */}
        {cleanedNotes && (
          <div className="rounded-xl border border-[var(--divider)] bg-[var(--surface-subtle)] overflow-hidden">
            <button
              type="button"
              aria-expanded={notesOpen}
              aria-controls={notesPanelId}
              onClick={() => setNotesOpen((v) => !v)}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
            >
              <span>{t("update.releaseNotes")}</span>
              <ChevronDown
                className={`w-3.5 h-3.5 text-[var(--muted)] transition-transform duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] ${
                  notesOpen ? "rotate-180" : ""
                }`}
              />
            </button>
            <div
              id={notesPanelId}
              data-open={notesOpen ? "true" : "false"}
              aria-hidden={!notesOpen}
              className="nh-collapse"
            >
              <div className="nh-collapse-inner">
                <div className="nh-collapse-content max-h-60 overflow-y-auto border-t border-[var(--divider)] px-3.5 py-3 space-y-2.5 select-text">
                  {renderReleaseNotesBlocks(cleanedNotes)}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Manual Release URL Hint when download or automatic install is unavailable */}
        {updateAvailable && !canDownload && updateInfo?.releaseUrl && (
          <div className="p-3 rounded-xl bg-[var(--surface-subtle)] border border-[var(--divider)] space-y-2 text-[12px] text-[var(--text-secondary)]">
            <p>{t("update.manualDownloadHint")}</p>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-[11px] text-[var(--text)] truncate select-all">
                {updateInfo.releaseUrl}
              </span>
              <CopyButton
                text={updateInfo.releaseUrl}
                label={t("common.copy")}
                copiedLabel={t("common.copied")}
              />
            </div>
          </div>
        )}

        {updateAvailable && canDownload && !canAutoInstall && (
          <div className="px-3 py-2 rounded-xl bg-[var(--surface-subtle)] border border-[var(--divider)] text-[12px] text-[var(--text-secondary)]">
            {t("update.manualOpenHint")}
          </div>
        )}
      </div>
    </Dialog>
  );
}
