import { Check, Minus } from "lucide-react";

interface CheckboxProps {
  checked: boolean;
  indeterminate?: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}

export function Checkbox({
  checked,
  indeterminate = false,
  onChange,
  disabled = false,
  label,
}: CheckboxProps) {
  const active = checked || indeterminate;
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={indeterminate ? "mixed" : checked}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={`w-[18px] h-[18px] shrink-0 rounded-[5px] inline-flex items-center justify-center transition-all duration-150 active:scale-90 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed disabled:active:scale-100 ${
        active
          ? "bg-[var(--primary)] text-[var(--primary-fg)] border border-[var(--primary)]"
          : "bg-[var(--surface)] border border-[var(--border-strong)] hover:border-[var(--primary)]"
      }`}
    >
      {indeterminate ? (
        <Minus className="w-3 h-3 nh-check-pop" strokeWidth={2.75} />
      ) : checked ? (
        <Check className="w-3 h-3 nh-check-pop" strokeWidth={2.75} />
      ) : null}
    </button>
  );
}
