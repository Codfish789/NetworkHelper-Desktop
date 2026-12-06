import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import type { UpdateCheckResult, UpdateProgressEvent } from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, CopyButton, Dialog, Switch } from "../ui";
import { formatShortTime } from "../../utils/validation";

interface UpdateModalProps {
  open: boolean;
  appVersion: string;
  checking: boolean;
  installing: boolean;
  updateInfo: UpdateCheckResult | null;
  updateError: string | null;
  progress: UpdateProgressEvent | null;
  autoCheckUpdates: boolean;
  autoInstallUpdates: boolean;
  onChangeAutoCheck: (enabled: boolean) => void;
  onChangeAutoInstall: (enabled: boolean) => void;
  onCheckNow: () => Promise<void>;
  onDownloadAndInstall: () => Promise<void>;
  onClose: () => void;
}

function formatByteSize(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function UpdateModal({
  open,
  appVersion,
  checking,
  installing,
  updateInfo,
  updateError,
  progress,
  autoCheckUpdates,
  autoInstallUpdates,
  onChangeAutoCheck,
  onChangeAutoInstall,
  onCheckNow,
  onDownloadAndInstall,
  onClose,
}: UpdateModalProps) {
  const { t } = useI18n();

  const updateAvailable = Boolean(updateInfo?.updateAvailable);
  const canAutoInstall = Boolean(updateAvailable && updateInfo?.canAutoInstall);
  const noReleaseYet = Boolean(updateInfo?.noReleaseYet && !updateAvailable);
  const publishedStr = formatShortTime(updateInfo?.publishedAt);

  const stageLabel =
    progress?.stage === "verifying"
      ? t("update.stageVerifying")
      : progress?.stage === "installing"
        ? t("update.stageInstalling")
        : t("update.stageDownloading");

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
      maxWidthClass="max-w-[520px]"
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={installing} onClick={onClose}>
            {t("common.close")}
          </Button>
          <Button
            variant={canAutoInstall ? "secondary" : "primary"}
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={checking}
            disabled={installing}
            onClick={() => void onCheckNow()}
          >
            {t("update.checkForUpdates")}
          </Button>
          {canAutoInstall && (
            <Button
              variant="primary"
              size="sm"
              icon={<ArrowDownToLine className="w-3.5 h-3.5" />}
              loading={installing}
              disabled={checking || installing}
              onClick={() => void onDownloadAndInstall()}
            >
              {t("update.downloadAndInstall")}
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {/* Version Comparison Header */}
        <div className="p-3.5 rounded-xl bg-[var(--surface-subtle)] border border-[var(--divider)] space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-3 text-[12.5px]">
              <div>
                <div className="text-[11px] text-[var(--muted)]">{t("update.currentVersion")}</div>
                <div className="font-mono font-semibold text-[var(--text)] tabular-nums">
                  v{updateInfo?.currentVersion || appVersion}
                </div>
              </div>
              {updateInfo && !noReleaseYet && (
                <>
                  <span className="text-[var(--muted)]">→</span>
                  <div>
                    <div className="text-[11px] text-[var(--muted)]">{t("update.latestVersion")}</div>
                    <div className="font-mono font-semibold text-[var(--text)] tabular-nums">
                      v{updateInfo.latestVersion}
                    </div>
                  </div>
                </>
              )}
            </div>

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

          {updateInfo && (publishedStr !== "—" || updateInfo.assetName || updateInfo.sha256) && (
            <div className="pt-2 border-t border-[var(--divider)] flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-secondary)]">
              {publishedStr !== "—" && (
                <span>{t("update.publishedAt", { date: publishedStr })}</span>
              )}
              {updateInfo.assetName && (
                <span className="font-mono text-[11px] bg-[var(--bg)] px-2 py-0.5 rounded border border-[var(--divider)] truncate max-w-[260px]">
                  {updateInfo.assetName}
                  {updateInfo.assetSize ? ` (${formatByteSize(updateInfo.assetSize)})` : ""}
                </span>
              )}
              {updateInfo.sha256 && (
                <Badge tone="success" className="font-mono">
                  <ShieldCheck className="w-3 h-3 shrink-0" />
                  <span title={updateInfo.sha256}>
                    {t("update.sha256Verified")} ({updateInfo.sha256.slice(0, 12)}…)
                  </span>
                </Badge>
              )}
            </div>
          )}
        </div>

        {/* Live Download / Verify / Install Progress */}
        {installing && (
          <div className="p-3.5 rounded-xl bg-[var(--primary-soft)]/50 border border-[var(--primary-soft-hover)] space-y-2">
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
            <div className="h-2 w-full rounded-full bg-[var(--bg)] overflow-hidden">
              <div
                className="h-full bg-[var(--primary)] nh-progress-shimmer transition-all duration-200 ease-out"
                style={{ width: `${progressPct ?? 35}%` }}
              />
            </div>
          </div>
        )}

        {/* Inline Error Alert */}
        {updateError && (
          <div
            role="alert"
            className="px-3.5 py-2.5 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
          >
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="leading-snug break-words">{updateError}</span>
          </div>
        )}

        {/* Release Notes (Plain Text Only — Zero dangerouslySetInnerHTML) */}
        {updateInfo?.releaseNotes && (
          <div className="space-y-1.5">
            <div className="text-[11.5px] font-semibold uppercase tracking-wider text-[var(--muted)]">
              {t("update.releaseNotes")}
            </div>
            <div className="max-h-48 overflow-y-auto p-3 rounded-lg bg-[var(--bg)] border border-[var(--divider)] text-[12px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words">
              {updateInfo.releaseNotes}
            </div>
          </div>
        )}

        {/* Manual Release URL Hint when automatic install unavailable */}
        {updateAvailable && !canAutoInstall && updateInfo?.releaseUrl && (
          <div className="p-3 rounded-lg bg-[var(--surface-subtle)] border border-[var(--divider)] space-y-2 text-[12px] text-[var(--text-secondary)]">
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

        {/* Automatic Update Toggles */}
        <div className="rounded-xl border border-[var(--divider)] divide-y divide-[var(--divider)] overflow-hidden">
          <div className="px-3.5 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--text)]">
                {t("update.autoCheckTitle")}
              </div>
              <div className="text-[11.5px] text-[var(--text-secondary)] mt-0.5">
                {t("update.autoCheckDesc")}
              </div>
            </div>
            <Switch
              checked={autoCheckUpdates}
              label={t("update.autoCheckTitle")}
              onChange={onChangeAutoCheck}
            />
          </div>

          <div className="px-3.5 py-3 flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--text)]">
                {t("update.autoInstallTitle")}
              </div>
              <div className="text-[11.5px] text-[var(--text-secondary)] mt-0.5">
                {t("update.autoInstallDesc")}
              </div>
            </div>
            <Switch
              checked={autoInstallUpdates}
              label={t("update.autoInstallTitle")}
              onChange={onChangeAutoInstall}
            />
          </div>
        </div>
      </div>
    </Dialog>
  );
}
