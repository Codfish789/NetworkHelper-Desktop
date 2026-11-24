import React from "react";

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, message: "" };

  static getDerivedStateFromError(error: Error): State {
    return { hasError: true, message: error?.message || String(error) };
  }

  componentDidCatch(error: Error) {
    console.error("NetworkHelper Desktop UI boundary caught error:", error);
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="flex h-screen items-center justify-center bg-[var(--bg)] p-6 text-[var(--text)]">
          <div className="max-w-md rounded-xl border border-red-500/40 bg-[var(--surface)] p-6 text-center space-y-3">
            <h2 className="text-base font-semibold text-red-400">UI Recovery Mode</h2>
            <p className="text-xs text-[var(--muted)] font-mono break-words">{this.state.message}</p>
            <button
              onClick={() => this.setState({ hasError: false, message: "" })}
              className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              Reload View
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
