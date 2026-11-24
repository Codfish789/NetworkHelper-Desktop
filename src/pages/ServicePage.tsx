import React, { useEffect, useState } from "react";
import { ShieldCheck, Play, Square, RotateCw, Download, Trash2, Cpu } from "lucide-react";
import type { EndpointConfig, ServiceBridgeStatus } from "../types/api";
import { desktopApi } from "../lib/bridge";
import { useI18n } from "../i18n";

interface Props {
  serviceStatus: ServiceBridgeStatus | null;
  endpoint: EndpointConfig | null;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const ServicePage: React.FC<Props> = ({ serviceStatus, endpoint, onRefresh, onNotify }) => {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [sidecarCoreBin, setSidecarCoreBin] = useState(serviceStatus?.coreBinaryPath ?? "");
  const [manualUrl, setManualUrl] = useState(endpoint?.httpUrl ?? "http://127.0.0.1:35566");
  const [manualSecret, setManualSecret] = useState(endpoint?.secret ?? "");

  // Keep form fields synchronized when async discovery resolves after initial mount.
  useEffect(() => {
    if (serviceStatus?.coreBinaryPath && !sidecarCoreBin) {
      setSidecarCoreBin(serviceStatus.coreBinaryPath);
    }
  }, [serviceStatus?.coreBinaryPath]);

  useEffect(() => {
    if (endpoint?.httpUrl) {
      setManualUrl(endpoint.httpUrl);
    }
    if (endpoint?.secret !== undefined) {
      setManualSecret(endpoint.secret ?? "");
    }
  }, [endpoint?.httpUrl, endpoint?.secret]);

  async function runAction(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      onNotify(label);
      await onRefresh();
    } catch (err) {
      onNotify(`${label}: ${String(err)}`, true);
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
              <h2 className="text-base font-semibold">{t("service.title")}</h2>
              <p className="text-xs text-[var(--muted)]">{t("service.desc")}</p>
            </div>
          </div>
          <span
            className={`rounded-full px-3 py-1 text-xs font-semibold shrink-0 ${
              serviceStatus?.serviceReachable
                ? "bg-emerald-500/20 text-emerald-300"
                : "bg-amber-500/20 text-amber-300"
            }`}
          >
            {serviceStatus?.serviceReachable ? t("service.active") : t("service.notInstalled")}
          </span>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 text-xs md:grid-cols-4">
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <div className="text-[var(--muted)]">{t("service.platform")}</div>
            <div className="mt-1 font-semibold">
              {serviceStatus ? `${serviceStatus.os}/${serviceStatus.arch}` : "--"}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <div className="text-[var(--muted)]">{t("service.privilegedCore")}</div>
            <div className="mt-1 font-semibold">
              {serviceStatus?.serviceModeActive
                ? `${t("common.running")} (PID ${serviceStatus.serviceInfo?.corePid ?? "?"})`
                : t("common.stopped")}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <div className="text-[var(--muted)]">{t("service.ipcTransport")}</div>
            <div className="mt-1 truncate font-mono text-[11px]">
              {serviceStatus?.serviceInfo?.ipcEndpoint ?? "--"}
            </div>
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] p-3">
            <div className="text-[var(--muted)]">{t("service.pinnedSha")}</div>
            <div className="mt-1 truncate font-mono text-[11px]" title={serviceStatus?.serviceInfo?.coreSha256 ?? ""}>
              {serviceStatus?.serviceInfo?.coreSha256 ? serviceStatus.serviceInfo.coreSha256.slice(0, 16) + "..." : "--"}
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2">
          <button
            disabled={busy}
            onClick={() => runAction(t("service.installBtn"), () => desktopApi.serviceInstall())}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" /> {t("service.installBtn")}
          </button>
          <button
            disabled={busy}
            onClick={() => runAction(t("service.uninstallBtn"), () => desktopApi.serviceUninstall())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3.5 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/25 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" /> {t("service.uninstallBtn")}
          </button>
          <button
            disabled={busy || !serviceStatus?.serviceReachable}
            onClick={() => runAction(t("service.startCoreBtn"), () => desktopApi.serviceStartCore())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold hover:opacity-90 disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5" /> {t("service.startCoreBtn")}
          </button>
          <button
            disabled={busy || !serviceStatus?.serviceModeActive}
            onClick={() => runAction(t("service.restartCoreBtn"), () => desktopApi.serviceRestartCore())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold hover:opacity-90 disabled:opacity-40"
          >
            <RotateCw className="h-3.5 w-3.5" /> {t("service.restartCoreBtn")}
          </button>
          <button
            disabled={busy || !serviceStatus?.serviceModeActive}
            onClick={() => runAction(t("service.stopCoreBtn"), () => desktopApi.serviceStopCore())}
            className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3.5 py-2 text-xs font-semibold text-red-300 disabled:opacity-40"
          >
            <Square className="h-3.5 w-3.5" /> {t("service.stopCoreBtn")}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
          <div className="flex items-center gap-2">
            <Cpu className="h-4 w-4 text-emerald-400" />
            <h3 className="text-sm font-semibold">{t("service.sidecarTitle")}</h3>
          </div>
          <p className="text-xs text-[var(--muted)]">{t("service.sidecarDesc")}</p>
          <input
            value={sidecarCoreBin}
            onChange={(e) => setSidecarCoreBin(e.target.value)}
            placeholder={serviceStatus?.coreBinaryPath ?? "/usr/local/bin/networkhelper-core"}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-xs font-mono"
          />
          <div className="flex gap-2">
            <button
              disabled={busy}
              onClick={() =>
                runAction(t("service.startSidecarBtn"), () =>
                  desktopApi.sidecarStartCore(sidecarCoreBin || undefined)
                )
              }
              className="rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              {t("service.startSidecarBtn")}
            </button>
            <button
              disabled={busy || !serviceStatus?.sidecarRunning}
              onClick={() => runAction(t("service.stopSidecarBtn"), () => desktopApi.sidecarStopCore())}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold disabled:opacity-40"
            >
              {t("service.stopSidecarBtn")}
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5">
          <h3 className="text-sm font-semibold mb-2">{t("service.endpointTitle")}</h3>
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
              placeholder={t("service.secretPlaceholder")}
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-2 text-xs font-mono"
            />
            <button
              disabled={busy}
              onClick={() =>
                runAction(t("service.connectBtn"), () =>
                  desktopApi.setCoreEndpoint(manualUrl, manualSecret || undefined, "external")
                )
              }
              className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3.5 py-2 text-xs font-semibold hover:opacity-90"
            >
              {t("service.connectBtn")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
