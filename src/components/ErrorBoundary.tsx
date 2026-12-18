import React from "react";
import { AlertTriangle, RotateCw } from "lucide-react";
import { detectInitialLocale, translate } from "../i18n";

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || "" };
  }

  render() {
    if (this.state.hasError) {
      const locale = detectInitialLocale();
      const message = this.state.message || translate(locale, "error.unexpected");
      return (
        <div className="grid h-screen place-items-center bg-[var(--bg)] p-6 text-[var(--text)]">
          <div className="nh-card max-w-md p-6 text-center space-y-4">
            <div className="mx-auto grid h-11 w-11 place-items-center rounded-xl bg-[var(--danger-soft)] text-[var(--danger)]">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-[15px] font-semibold">
                {translate(locale, "error.renderTitle")}
              </h2>
              <p className="mt-1.5 text-[12px] text-[var(--muted)] font-mono break-words select-text">
                {message}
              </p>
            </div>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center gap-1.5 rounded-[8px] bg-[var(--primary)] px-4 py-2 text-[12.5px] font-medium text-[var(--primary-fg)] hover:bg-[var(--primary-hover)] transition-colors cursor-pointer"
            >
              <RotateCw className="h-3.5 w-3.5" /> {translate(locale, "error.reload")}
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
