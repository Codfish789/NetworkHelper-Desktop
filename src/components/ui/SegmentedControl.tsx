import { useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";

export interface SegmentOption<T extends string> {
  value: T;
  label: string;
  disabled?: boolean;
  title?: string;
}

interface SegmentedControlProps<T extends string> {
  options: SegmentOption<T>[];
  value: T | null;
  onChange: (value: T) => void;
  ariaLabel: string;
  disabled?: boolean;
  fullWidth?: boolean;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  disabled = false,
  fullWidth = false,
}: SegmentedControlProps<T>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [pill, setPill] = useState<{ left: number; width: number; ready: boolean }>({
    left: 0,
    width: 0,
    ready: false,
  });

  const activeIdx = options.findIndex((o) => o.value === value);

  const measurePill = useCallback(() => {
    const el = activeIdx >= 0 ? tabRefs.current[activeIdx] : null;
    if (!el || el.offsetWidth === 0) {
      setPill((prev) => (prev.ready ? { left: 0, width: 0, ready: false } : prev));
      return;
    }
    const left = el.offsetLeft;
    const width = el.offsetWidth;
    setPill((prev) =>
      prev.left === left && prev.width === width && prev.ready
        ? prev
        : { left, width, ready: true },
    );
  }, [activeIdx]);

  useLayoutEffect(() => {
    measurePill();
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measurePill());
    observer.observe(container);
    return () => observer.disconnect();
  }, [measurePill, options.length, options.map((o) => o.label).join("|")]);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (disabled || options.length === 0) return;
    const enabledIndices = options
      .map((o, idx) => (o.disabled ? -1 : idx))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) return;

    const currentIdx = options.findIndex((o) => o.value === value);
    const posInEnabled = Math.max(0, enabledIndices.indexOf(currentIdx));
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") {
      nextIdx = enabledIndices[(posInEnabled + 1) % enabledIndices.length];
    } else if (e.key === "ArrowLeft") {
      nextIdx = enabledIndices[(posInEnabled - 1 + enabledIndices.length) % enabledIndices.length];
    } else if (e.key === "Home") {
      nextIdx = enabledIndices[0];
    } else if (e.key === "End") {
      nextIdx = enabledIndices[enabledIndices.length - 1];
    }
    if (nextIdx !== null) {
      e.preventDefault();
      onChange(options[nextIdx].value);
      tabRefs.current[nextIdx]?.focus();
    }
  };

  const hasSelection = options.some((o) => o.value === value && !o.disabled);
  const firstEnabledIdx = options.findIndex((o) => !o.disabled);

  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={handleKeyDown}
      className={`relative inline-flex items-center p-1 rounded-lg bg-[var(--bg)] border border-[var(--divider)] gap-0.5 ${
        fullWidth ? "w-full" : ""
      }`}
    >
      {/* Spring-animated sliding selection pill */}
      {pill.ready && (
        <span
          aria-hidden="true"
          style={{
            width: `${pill.width}px`,
            transform: `translate3d(${pill.left - 4}px, 0, 0)`,
          }}
          className="pointer-events-none absolute top-1 bottom-1 left-1 rounded-md bg-[var(--surface)] shadow-[0_1px_3px_rgba(0,0,0,0.12)] transition-[transform,width] duration-[280ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
        />
      )}

      {options.map((opt, idx) => {
        const active = opt.value === value;
        const optDisabled = disabled || Boolean(opt.disabled);
        const focusable = !optDisabled && (active || (!hasSelection && idx === firstEnabledIdx));
        return (
          <button
            key={opt.value}
            ref={(el) => {
              tabRefs.current[idx] = el;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={focusable ? 0 : -1}
            disabled={optDisabled}
            title={opt.title}
            onClick={() => {
              if (!optDisabled) onChange(opt.value);
            }}
            className={`relative z-10 px-3 py-1.5 rounded-md text-[12px] font-medium transition-colors duration-200 active:scale-[0.98] whitespace-nowrap cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100 ${
              fullWidth ? "flex-1 text-center" : ""
            } ${
              active
                ? pill.ready
                  ? "text-[var(--text)]"
                  : "bg-[var(--surface)] text-[var(--text)] shadow-[0_1px_2px_rgba(0,0,0,0.08)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text)]"
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
