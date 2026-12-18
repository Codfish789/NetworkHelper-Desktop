import { Download } from "lucide-react";
import type { HostsBackupDocument } from "../../types/api";
import { useI18n } from "../../i18n";
import { Button, CopyButton, Dialog } from "../ui";
import { formatByteSize, formatShortTime } from "../../utils/validation";

interface BackupPreviewModalProps {
  backup: HostsBackupDocument | null;
  onClose: () => void;
  onSaveFile?: (suggestedName: string, content: string) => Promise<void>;
}

export function BackupPreviewModal({
  backup,
  onClose,
  onSaveFile,
}: BackupPreviewModalProps) {
  const { t, locale } = useI18n();

  return (
    <Dialog
      open={Boolean(backup)}
      onClose={onClose}
      closeLabel={t("common.close")}
      title={t("home.backupPreviewTitle")}
      description={
        backup
          ? `${backup.id} · ${formatShortTime(backup.createdAt, locale)} · ${formatByteSize(backup.sizeBytes)}`
          : undefined
      }
      maxWidthClass="max-w-[640px]"
      footer={
        <>
          {backup && (
            <CopyButton
              text={backup.content}
              label={t("common.copy")}
              copiedLabel={t("common.copied")}
            />
          )}
          {backup && onSaveFile && (
            <Button
              variant="secondary"
              size="sm"
              icon={<Download className="w-3.5 h-3.5" />}
              onClick={() =>
                void onSaveFile(
                  `${backup.id.replace(/[^a-zA-Z0-9._-]/g, "_")}.hosts`,
                  backup.content,
                )
              }
            >
              {t("common.saveFile")}
            </Button>
          )}
          <Button variant="primary" size="sm" onClick={onClose}>
            {t("common.close")}
          </Button>
        </>
      }
    >
      {backup && (
        <pre className="p-3.5 rounded-lg bg-[var(--bg)] border border-[var(--divider)] font-mono text-[11.5px] leading-relaxed text-[var(--text)] whitespace-pre-wrap break-all max-h-[380px] overflow-y-auto select-text">
          {backup.content}
        </pre>
      )}
    </Dialog>
  );
}
