import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";

export function Card({
  className = "",
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={`nh-card ${className}`} {...rest}>
      {children}
    </div>
  );
}

export function SettingRow({
  title,
  description,
  children,
  className = "",
}: {
  title: string;
  description?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 py-3.5 px-5 border-b border-[var(--divider)] last:border-b-0 ${className}`}
    >
      <div className="min-w-0">
        <div className="text-[13px] font-medium text-[var(--text)]">{title}</div>
        {description && (
          <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">{description}</div>
        )}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 max-w-full">{children}</div>
    </div>
  );
}

export function EmptyState({
  icon,
  message,
  action,
}: {
  icon?: ReactNode;
  message: string;
  action?: ReactNode;
}) {
  return (
    <div className="py-10 px-6 text-center flex flex-col items-center gap-2.5 text-[var(--text-secondary)]">
      {icon && <div className="text-[var(--muted)]">{icon}</div>}
      <p className="text-[13px] max-w-[360px]">{message}</p>
      {action && <div className="mt-1">{action}</div>}
    </div>
  );
}

export function CopyButton({
  text,
  label,
  copiedLabel,
}: {
  text: string;
  label: string;
  copiedLabel: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    if (!text) return;
    try {
      if (!navigator.clipboard?.writeText) return;
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  return (
    <button
      type="button"
      disabled={!text}
      onClick={() => void handleCopy()}
      aria-label={copied ? copiedLabel : label}
      className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent"
    >
      {copied ? (
        <>
          <Check className="w-3.5 h-3.5 text-[var(--success)]" />
          <span>{copiedLabel}</span>
        </>
      ) : (
        <>
          <Copy className="w-3.5 h-3.5" />
          <span>{label}</span>
        </>
      )}
    </button>
  );
}
