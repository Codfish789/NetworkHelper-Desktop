import {
  AlertTriangle,
  ArrowDownToLine,
  CheckCircle2,
  RefreshCw,
  Shield,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  UpdateCheckResult,
  UpdateInstallResult,
  UpdateProgressEvent,
} from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, CopyButton, Dialog, Switch } from "../ui";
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
  autoInstallUpdates: boolean;
  onChangeAutoInstall: (enabled: boolean) => void;
  onCheckNow: () => Promise<void>;
  onDownloadAndInstall: () => Promise<void>;
  onCancelDownload?: () => Promise<void>;
  onClose: () => void;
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
  autoInstallUpdates,
  onChangeAutoInstall,
  onCheckNow,
  onDownloadAndInstall,
  onCancelDownload,
  onClose,
}: UpdateModalProps) {
  const { t, locale } = useI18n();

  const updateAvailable = Boolean(updateInfo?.updateAvailable);
  const canDownload = Boolean(
    updateAvailable && (updateInfo?.canDownload ?? updateInfo?.canAutoInstall),
  );
  const canAutoInstall = Boolean(canDownload && updateInfo?.canAutoInstall);
  const noReleaseYet = Boolean(updateInfo?.noReleaseYet && !updateAvailable);
  const publishedStr = formatShortTime(updateInfo?.publishedAt, locale);

  const installMatchesLatest = Boolean(
    lastInstallResult &&
      updateInfo &&
      lastInstallResult.version === updateInfo.latestVersion,
  );
  const checksumVerified = Boolean(
    updateInfo?.checksumVerified || (installMatchesLatest && lastInstallResult?.checksumVerified),
  );
  const checksumProvided = Boolean(
    updateInfo?.checksumProvided || (updateInfo?.sha256 && !checksumVerified),
  );
  const signatureVerified = Boolean(
    updateInfo?.signatureVerified || (installMatchesLatest && lastInstallResult?.signatureVerified),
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
      maxWidthClass="max-w-[520px]"
      footer={
        <>
          <Button variant="ghost" size="sm" disabled={installing} onClick={onClose}>
            {t("common.close")}
          </Button>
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
          <Button
            variant={canDownload ? "secondary" : "primary"}
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={checking}
            disabled={installing}
            onClick={() => void onCheckNow()}
          >
            {t("update.checkForUpdates")}
          </Button>
          {canDownload && (
            <Button
              variant="danger"
              size="sm"
              className="!bg-[var(--danger)] !text-white hover:brightness-110 shadow-[0_2px_8px_rgba(220,38,38,0.28)]"
              icon={<ArrowDownToLine className="w-3.5 h-3.5" />}
              loading={installing}
              disabled={checking || installing}
              onClick={() => void onDownloadAndInstall()}
            >
              {canAutoInstall ? t("update.downloadAndInstall") : t("update.downloadAndOpen")}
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
              <Badge tone="danger" dot pulse>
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

          {updateInfo &&
            (publishedStr !== "—" ||
              updateInfo.assetName ||
              updateInfo.sha256 ||
              checksumProvided ||
              signatureVerified) && (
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
                {checksumVerified ? (
                  <Badge tone="success" className="font-mono">
                    <ShieldCheck className="w-3 h-3 shrink-0" />
                    <span title={updateInfo.sha256}>
                      {t("update.sha256Verified")}
                      {updateInfo.sha256 ? ` (${updateInfo.sha256.slice(0, 12)}…)` : ""}
                    </span>
                  </Badge>
                ) : checksumProvided ? (
                  <Badge tone="primary" className="font-mono">
                    <Shield className="w-3 h-3 shrink-0" />
                    <span title={updateInfo.sha256}>
                      {t("update.sha256Provided")}
                      {updateInfo.sha256 ? ` (${updateInfo.sha256.slice(0, 12)}…)` : ""}
                    </span>
                  </Badge>
                ) : null}
                {signatureVerified && (
                  <Badge tone="success">
                    <ShieldCheck className="w-3 h-3 shrink-0" />
                    {t("update.signatureVerified")}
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
            className="px-3.5 py-2.5 rounded-lg bg-[var(--success-soft)] text-[var(--success)] text-[12px] flex items-center gap-2 select-text"
          >
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{t("update.reusedCached")}</span>
          </div>
        )}

        {/* Inline Error Alert */}
        {updateError && (
          <div
            role="alert"
            className="px-3.5 py-2.5 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2 select-text"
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
            <div className="max-h-48 overflow-y-auto p-3 rounded-lg bg-[var(--bg)] border border-[var(--divider)] text-[12px] leading-relaxed text-[var(--text-secondary)] whitespace-pre-wrap break-words select-text">
              {updateInfo.releaseNotes}
            </div>
          </div>
        )}

        {/* Manual Release URL Hint when download or automatic install is unavailable */}
        {updateAvailable && !canDownload && updateInfo?.releaseUrl && (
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

        {updateAvailable && canDownload && !canAutoInstall && (
          <div className="px-3.5 py-2.5 rounded-lg bg-[var(--surface-subtle)] border border-[var(--divider)] text-[12px] text-[var(--text-secondary)]">
            {t("update.manualOpenHint")}
          </div>
        )}

        {/* Automatic Update Preference */}
        <div className="rounded-xl border border-[var(--divider)] overflow-hidden">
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
