import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";

interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  ariaDescribedBy?: string;
  closeLabel?: string;
  disableClose?: boolean;
  initialFocus?: "body" | "container";
  children: ReactNode;
  footer?: ReactNode;
  maxWidthClass?: string;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const openDialogStack: symbol[] = [];

export function Dialog({
  open,
  onClose,
  title,
  description,
  ariaDescribedBy,
  closeLabel = "Close",
  disableClose = false,
  initialFocus = "body",
  children,
  footer,
  maxWidthClass = "max-w-[520px]",
}: DialogProps) {
  const titleId = useId();
  const descId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const disableCloseRef = useRef(disableClose);
  disableCloseRef.current = disableClose;

  useEffect(() => {
    if (!open) return;
    const dialogToken = Symbol("dialog");
    openDialogStack.push(dialogToken);
    previousFocusRef.current = document.activeElement as HTMLElement | null;

    const container = dialogRef.current;
    if (initialFocus === "container") {
      container?.focus();
    } else {
      // Prefer focusing the first interactive control in the dialog body rather than the header Close button.
      const bodyFocusables = bodyRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
      if (bodyFocusables && bodyFocusables.length > 0) {
        bodyFocusables[0].focus();
      } else {
        container?.focus();
      }
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (openDialogStack[openDialogStack.length - 1] !== dialogToken) {
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        if (!disableCloseRef.current) onCloseRef.current();
        return;
      }
      if (e.key === "Tab" && container) {
        const list = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
        if (list.length === 0) {
          e.preventDefault();
          container.focus();
          return;
        }
        const first = list[0];
        const last = list[list.length - 1];
        const active = document.activeElement as HTMLElement | null;
        if (!active || !container.contains(active) || active === container) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
          return;
        }
        if (e.shiftKey && active === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const idx = openDialogStack.lastIndexOf(dialogToken);
      if (idx !== -1) openDialogStack.splice(idx, 1);
      const hasOtherDialog =
        openDialogStack.length > 0 ||
        Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"]')).some(
          (el) => el !== container,
        );
      if (!hasOtherDialog) {
        previousFocusRef.current?.focus();
      }
    };
  }, [initialFocus, open]);

  if (!open) return null;

  return (
    <div
      className="nh-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/45 backdrop-blur-[2px] p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !disableCloseRef.current) onCloseRef.current();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={ariaDescribedBy ?? (description ? descId : undefined)}
        tabIndex={-1}
        className={`nh-modal w-full ${maxWidthClass} max-h-[86vh] flex flex-col overflow-hidden`}
      >
        <div className="flex items-start justify-between gap-4 px-5 pt-5 pb-3 border-b border-[var(--divider)]">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[15px] font-semibold text-[var(--text)] truncate">
              {title}
            </h2>
            {description && (
              <p id={descId} className="mt-0.5 text-[12px] text-[var(--text-secondary)]">
                {description}
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={disableClose}
            onClick={() => {
              if (!disableCloseRef.current) onCloseRef.current();
            }}
            aria-label={closeLabel}
            className="p-1 rounded-md text-[var(--muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div ref={bodyRef} className="px-5 py-4 overflow-y-auto flex-1">
          {children}
        </div>

        {footer && (
          <div className="px-5 py-3.5 border-t border-[var(--divider)] bg-[var(--surface-subtle)] flex items-center justify-end gap-2">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
}
