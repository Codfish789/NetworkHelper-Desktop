import { CheckCircle2, AlertCircle, AlertTriangle, Info, X } from "lucide-react";

export interface ToastItem {
  id: number;
  tone: "success" | "error" | "warn" | "info";
  message: string;
}

export function ToastStack({
  items,
  onDismiss,
  dismissLabel = "Close",
}: {
  items: ToastItem[];
  onDismiss: (id: number) => void;
  dismissLabel?: string;
}) {
  return (
    <div
      aria-live="polite"
      className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-[360px] pointer-events-none"
    >
      {items.map((item) => (
        <div
          key={item.id}
          role={item.tone === "error" ? "alert" : undefined}
          className="pointer-events-auto nh-toast px-3.5 py-2.5 flex items-center gap-2.5 text-[12.5px] text-[var(--text)]"
        >
          {item.tone === "success" && (
            <CheckCircle2 className="w-4 h-4 text-[var(--success)] shrink-0 nh-check-pop" />
          )}
          {item.tone === "error" && (
            <AlertCircle className="w-4 h-4 text-[var(--danger)] shrink-0 nh-check-pop" />
          )}
          {item.tone === "warn" && (
            <AlertTriangle className="w-4 h-4 text-[var(--warn)] shrink-0 nh-check-pop" />
          )}
          {item.tone === "info" && (
            <Info className="w-4 h-4 text-[var(--primary)] shrink-0 nh-check-pop" />
          )}
          <span className="flex-1 leading-snug select-text break-words">{item.message}</span>
          <button
            type="button"
            onClick={() => onDismiss(item.id)}
            aria-label={dismissLabel}
            className="text-[var(--muted)] hover:text-[var(--text)] p-0.5 rounded transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
          <span
            aria-hidden="true"
            className={`nh-toast-bar ${
              item.tone === "success"
                ? "bg-[var(--success)]"
                : item.tone === "error"
                  ? "bg-[var(--danger)]"
                  : item.tone === "warn"
                    ? "bg-[var(--warn)]"
                    : "bg-[var(--primary)]"
            }`}
          />
        </div>
      ))}
    </div>
  );
}
