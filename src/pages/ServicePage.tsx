import React, { useState } from "react";
import { ShieldCheck, Play, Square, RotateCw, Download, Trash2, Cpu } from "lucide-react";
import type { EndpointConfig, ServiceBridgeStatus } from "../types/api";
import { desktopApi } from "../lib/bridge";

interface Props {
  serviceStatus: ServiceBridgeStatus | null;
  endpoint: EndpointConfig | null;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const ServicePage: React.FC<Props> = ({ serviceStatus, endpoint, onRefresh, onNotify }) => {
  const [busy, setBusy] = useState(false);
  const [customCoreBin, setCustomCoreBin] = useState(serviceStatus?.coreBinaryPath ?? "");
  const [manualUrl, setManualUrl] = useState(endpoint?.httpUrl ?? "http://127.0.0.1:35566");
  const [manualSecret, setManualSecret] = useState(endpoint?.secret ?? "");

  async function runAction(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      onNotify(label + " succeeded");
      await onRefresh();
    } catch (err) {
      onNotify(`${label} failed: ${String(err)}`, true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="rounded-lg bg-emerald-500/15 p-2.5 text-emerald-400">
              <ShieldCheck className="h-6 w-6" />
            </div>
            <div>
              <h2 className="text-base font-semibold">SYSTEM-Level Service Mode</h2>
              <p className="text-xs text-[var(--muted)]">
                Installs <code>networkhelper-service</code> as a native SYSTEM/root daemon (Windows SCM / Linux systemd / macOS launchd) so hosts updates, DNS flush, CA trust, and port 443 run with zero repeated UAC/sudo prompts.
              </p>
            </div>
          </div>
          <span
            className={`rounded-full px-3 py-1 text-xs font-semibold ${
              serviceStatus?.serviceReachable
                ? "bg-emerald-500/20 text-emerald-300"
                : "bg-amber-500/20 text-amber-300"
            }`}
          >
            {serviceStatus?.serviceReachable ? "Service Active" : "Service Not Installed"}
          </span>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 text-xs md:grid-cols-3">
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <div className="text-[var(--muted)]">Platform</div>
            <div className="mt-1 font-semibold">
              {serviceStatus ? `${serviceStatus.os}/${serviceStatus.arch}` : "Unknown"}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <div className="text-[var(--muted)]">Privileged Core via Service</div>
            <div className="mt-1 font-semibold">
              {serviceStatus?.serviceModeActive
                ? `Running (PID ${serviceStatus.serviceInfo?.corePid ?? "?"})`
                : "Stopped"}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <div className="text-[var(--muted)]">Service Binary</div>
            <div className="mt-1 truncate font-mono text-[11px]">
              {serviceStatus?.serviceBinaryPath ?? "Not detected beside app"}
            </div>
          </div>
        </div>

        <div className="mt-4">
          <label className="block text-xs text-[var(--muted)] mb-1">NetworkHelper-Core Binary Path</label>
          <input
            value={customCoreBin}
            onChange={(e) => setCustomCoreBin(e.target.value)}
            placeholder={serviceStatus?.coreBinaryPath ?? "/usr/local/bin/networkhelper-core"}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-xs font-mono"
          />
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            disabled={busy}
            onClick={() => runAction("Install SYSTEM Service", () => desktopApi.serviceInstall())}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" /> Install SYSTEM Service
          </button>
          <button
            disabled={busy}
            onClick={() => runAction("Uninstall SYSTEM Service", () => desktopApi.serviceUninstall())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3.5 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/25 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" /> Uninstall Service
          </button>
          <button
            disabled={busy || !serviceStatus?.serviceReachable}
            onClick={() =>
              runAction("Start Core via Service", () =>
                desktopApi.serviceStartCore(customCoreBin || undefined)
              )
            }
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold hover:opacity-90 disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5" /> Start Privileged Core
          </button>
          <button
            disabled={busy || !serviceStatus?.serviceModeActive}
            onClick={() => runAction("Restart Core via Service", () => desktopApi.serviceRestartCore())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold hover:opacity-90 disabled:opacity-40"
          >
            <RotateCw className="h-3.5 w-3.5" /> Restart Core
          </button>
          <button
            disabled={busy || !serviceStatus?.serviceModeActive}
            onClick={() => runAction("Stop Core via Service", () => desktopApi.serviceStopCore())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3.5 py-2 text-xs font-semibold text-red-300 disabled:opacity-40"
          >
            <Square className="h-3.5 w-3.5" /> Stop Core
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <div className="flex items-center gap-2 mb-2">
            <Cpu className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold">User Sidecar Mode (Fallback)</h3>
          </div>
          <p className="text-xs text-[var(--muted)] mb-4">
            Run <code>networkhelper-core</code> directly under your current desktop user without installing the SYSTEM service (read-only probing &amp; diagnostics work immediately).
          </p>
          <div className="flex gap-2">
            <button
              disabled={busy}
              onClick={() =>
                runAction("Start User Sidecar", () =>
                  desktopApi.sidecarStartCore(customCoreBin || undefined)
                )
              }
              className="rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              Start User Sidecar
            </button>
            <button
              disabled={busy || !serviceStatus?.sidecarRunning}
              onClick={() => runAction("Stop User Sidecar", () => desktopApi.sidecarStopCore())}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold disabled:opacity-40"
            >
              Stop Sidecar
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h3 className="text-sm font-semibold mb-2">External Core Control API v1 Endpoint</h3>
          <div className="space-y-2">
            <input
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              placeholder="http://127.0.0.1:35566"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-xs font-mono"
            />
            <input
              type="password"
              value={manualSecret}
              onChange={(e) => setManualSecret(e.target.value)}
              placeholder="Bearer secret token (optional if auto-discovered)"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-xs font-mono"
            />
            <button
              disabled={busy}
              onClick={() =>
                runAction("Connect Endpoint", () =>
                  desktopApi.setCoreEndpoint(manualUrl, manualSecret || undefined, "external")
                )
              }
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold hover:opacity-90"
            >
              Apply &amp; Reconnect
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
