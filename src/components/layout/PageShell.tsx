import type { ReactNode } from "react";

interface PageShellProps {
  title: string;
  action?: ReactNode;
  maxWidthClass?: string;
  children: ReactNode;
}

export function PageShell({
  title,
  action,
  maxWidthClass = "max-w-[920px]",
  children,
}: PageShellProps) {
  return (
    <div className="h-full overflow-y-auto">
      <div className={`nh-page nh-stagger mx-auto w-full ${maxWidthClass} px-7 pt-6 pb-10 space-y-5`}>
        <header className="flex items-center justify-between gap-4 min-h-[36px]">
          <h1 className="text-[21px] font-semibold tracking-[-0.02em] text-[var(--text)] truncate">
            {title}
          </h1>
          {action && <div className="flex items-center gap-2 shrink-0">{action}</div>}
        </header>
        {children}
      </div>
    </div>
  );
}
