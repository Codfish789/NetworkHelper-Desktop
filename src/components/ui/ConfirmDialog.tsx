import { useId, type ReactNode } from "react";
import { Dialog } from "./Dialog";
import { Button } from "./Button";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  closeLabel?: string;
  danger?: boolean;
  loading?: boolean;
  children?: ReactNode;
  onConfirm: () => void | Promise<void>;
  onClose: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  closeLabel,
  danger = false,
  loading = false,
  children,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const descId = useId();

  return (
    <Dialog
      open={open}
      onClose={loading ? () => {} : onClose}
      disableClose={loading}
      closeLabel={closeLabel ?? cancelLabel}
      title={title}
      ariaDescribedBy={descId}
      maxWidthClass="max-w-[400px]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            loading={loading}
            onClick={() => void onConfirm()}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <p id={descId} className="text-[13px] text-[var(--text-secondary)] leading-relaxed">
          {description}
        </p>
        {children}
      </div>
    </Dialog>
  );
}
