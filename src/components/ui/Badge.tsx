import type { ReactNode } from "react";

export type BadgeTone = "neutral" | "primary" | "success" | "warn" | "danger";

const TONE_STYLES: Record<BadgeTone, string> = {
  neutral: "bg-[var(--surface-hover)] text-[var(--text-secondary)]",
  primary: "bg-[var(--primary-soft)] text-[var(--primary-text)]",
  success: "bg-[var(--success-soft)] text-[var(--success)]",
  warn: "bg-[var(--warn-soft)] text-[var(--warn)]",
  danger: "bg-[var(--danger-soft)] text-[var(--danger)]",
};

const DOT_STYLES: Record<BadgeTone, string> = {
  neutral: "bg-[var(--muted)]",
  primary: "bg-[var(--primary)]",
  success: "bg-[var(--success)]",
  warn: "bg-[var(--warn)]",
  danger: "bg-[var(--danger)]",
};

export function Badge({
  tone = "neutral",
  dot = false,
  pulse = false,
  className = "",
  children,
}: {
  tone?: BadgeTone;
  dot?: boolean;
  pulse?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[11px] font-medium whitespace-nowrap transition-colors duration-200 ${TONE_STYLES[tone]} ${className}`}
    >
      {dot && (
        <span
          className={`w-1.5 h-1.5 rounded-full shrink-0 ${DOT_STYLES[tone]} ${pulse ? "nh-pulse-dot" : ""}`}
        />
      )}
      {children}
    </span>
  );
}
