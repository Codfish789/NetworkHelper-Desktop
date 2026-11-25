import React from "react";
import type { CoreSnapshot } from "../types/api";
import { desktopApi } from "../lib/bridge";
import { useI18n } from "../i18n";

interface Props {
  snapshot: CoreSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const ProxyPage: React.FC<Props> = ({ snapshot, onRefresh, onNotify }) => {
  const { t } = useI18n();
  const { proxy, ca, redirect } = snapshot;

  async function run(label: string, fn: () => Promise<unknown>) {
    try {
      await fn();
      await onRefresh();
      onNotify(label);
    } catch (e) {
      onNotify(`${label}: ${String(e)}`, true);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{t("proxy.title")}</h3>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${proxy.running ? "bg-emerald-500/20 text-emerald-300" : "bg-zinc-500/20 text-zinc-300"}`}>
            {proxy.running ? t("common.running") : t("common.stopped")}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs text-[var(--muted)]">
          <div>{t("proxy.httpsListen")}: <code className="text-[var(--text)]">{proxy.listen}</code></div>
          <div>{t("proxy.httpListen")}: <code className="text-[var(--text)]">{proxy.httpListen}</code></div>
          <div>{t("proxy.sniStrategy")}: <strong className="text-[var(--text)]">{proxy.sniMode}</strong></div>
          <div>{t("proxy.allowlist")}: <strong className="text-[var(--text)]">{proxy.allowAll ? "ALL (warn)" : proxy.allowedCount}</strong></div>
          <div>{t("proxy.httpsRequests")}: <strong className="text-[var(--text)]">{proxy.httpsRequests}</strong></div>
          <div>{t("proxy.rawTunneled")}: <strong className="text-[var(--text)]">{proxy.tunneledConns}</strong></div>
          <div>{t("proxy.certLru")}: <strong className="text-[var(--text)]">{proxy.certCacheSize} / 512</strong></div>
          <div>{t("proxy.lastUpstream")}: <code className="text-[var(--text)]">{proxy.lastUpstreamIp || "-"}</code></div>
        </div>
        {proxy.restartRequired && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-300">
            {t("proxy.restartBanner")}
          </div>
        )}
        <div className="flex flex-wrap gap-2 pt-2">
          <button onClick={() => run(t("proxy.startBtn"), () => desktopApi.proxyAction("start"))} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">{t("proxy.startBtn")}</button>
          <button onClick={() => run(t("common.restart"), () => desktopApi.proxyAction("restart"))} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold">{t("common.restart")}</button>
          <button onClick={() => run(t("proxy.stopBtn"), () => desktopApi.proxyAction("stop"))} className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300">{t("proxy.stopBtn")}</button>
        </div>

        <div className="pt-3 border-t border-[var(--border)] flex items-center gap-2 text-xs">
          <span className="text-[var(--muted)]">{t("proxy.sniModeLabel")}</span>
          {(["auto", "real", "random", "empty"] as const).map((m) => (
            <button
              key={m}
              onClick={() => run(`SNI=${m}`, () => desktopApi.patchConfig({ expectedVersion: snapshot.configVersion, proxySniMode: m }))}
              className={`rounded px-2.5 py-1 border ${proxy.sniMode === m ? "border-emerald-500 bg-emerald-500/20 text-emerald-300" : "border-[var(--border)] bg-[var(--surface-alt)]"}`}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
        <h3 className="text-sm font-semibold">{t("ca.title")}</h3>
        <div className="space-y-1 text-xs text-[var(--muted)]">
          <div>{t("ca.exists")}: <strong className="text-[var(--text)]">{String(ca.exists)}</strong> · {t("ca.valid")}: <strong className="text-[var(--text)]">{String(ca.valid)}</strong></div>
          <div>{t("ca.osTrusted")}: <strong className={ca.systemTrusted ? "text-emerald-400" : "text-amber-300"}>{String(ca.systemTrusted)}</strong></div>
          {ca.notAfter && <div>{t("ca.expiresLabel")}: <code className="text-[var(--text)]">{ca.notAfter.slice(0, 10)}</code></div>}
          <div className="truncate font-mono text-[11px]">{ca.certPath}</div>
          <div>{ca.systemTrustDetail || ca.error || ""}</div>
          {ca.nssDetail && <div>NSS: {ca.nssDetail}</div>}
        </div>
        <div className="flex flex-wrap gap-2 pt-2">
          <button onClick={() => run(t("ca.initBtn"), () => desktopApi.caAction("init"))} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold">{t("ca.initBtn")}</button>
          <button onClick={() => run(t("ca.installBtn"), () => desktopApi.caAction("install"))} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">{t("ca.installBtn")}</button>
          <button
            onClick={() => {
              if (!window.confirm(t("ca.confirmRotate"))) return;
              run(t("toast.caRotated"), () => desktopApi.caRotate(true));
            }}
            className="rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-semibold text-amber-300"
          >
            {t("ca.rotateBtn")}
          </button>
          <button
            onClick={() => {
              if (!window.confirm(t("ca.confirmRemove"))) return;
              run(t("ca.removeBtn"), () => desktopApi.caAction("remove"));
            }}
            className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300"
          >
            {t("ca.removeBtn")}
          </button>
        </div>

        <div className="pt-3 border-t border-[var(--border)] text-xs space-y-2">
          <div className="font-semibold">
            {t("redirect.title", { support: redirect.supported ? t("redirect.supported") : t("redirect.unsupported") })}
          </div>
          <div className="text-[var(--muted)]">{redirect.detail}</div>
          {redirect.supported && (
            <div className="flex gap-2">
              <button onClick={() => run(t("redirect.installBtn"), () => desktopApi.redirectAction("install"))} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold">{t("redirect.installBtn")}</button>
              <button onClick={() => run(t("redirect.removeBtn"), () => desktopApi.redirectAction("remove"))} className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300">{t("redirect.removeBtn")}</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
