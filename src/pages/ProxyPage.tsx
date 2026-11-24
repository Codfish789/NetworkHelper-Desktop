import React from "react";
import type { CoreSnapshot } from "../types/api";
import { desktopApi } from "../lib/bridge";

interface Props {
  snapshot: CoreSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

export const ProxyPage: React.FC<Props> = ({ snapshot, onRefresh, onNotify }) => {
  const { proxy, ca, redirect } = snapshot;

  async function run(label: string, fn: () => Promise<unknown>) {
    try {
      await fn();
      await onRefresh();
      onNotify(label + " completed");
    } catch (e) {
      onNotify(`${label} failed: ${String(e)}`, true);
    }
  }

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">Local MITM Reverse Proxy (Fail-Closed)</h3>
          <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${proxy.running ? "bg-emerald-500/20 text-emerald-300" : "bg-zinc-500/20 text-zinc-300"}`}>
            {proxy.running ? "RUNNING" : "STOPPED"}
          </span>
        </div>
        <div className="grid grid-cols-2 gap-2 text-xs text-[var(--muted)]">
          <div>HTTPS Listen: <code className="text-[var(--text)]">{proxy.listen}</code></div>
          <div>HTTP Listen: <code className="text-[var(--text)]">{proxy.httpListen}</code></div>
          <div>SNI Strategy: <strong className="text-[var(--text)]">{proxy.sniMode}</strong></div>
          <div>Allowlist Entries: <strong className="text-[var(--text)]">{proxy.allowAll ? "ALL (warn)" : proxy.allowedCount}</strong></div>
          <div>HTTPS Requests: <strong className="text-[var(--text)]">{proxy.httpsRequests}</strong></div>
          <div>Raw Tunneled: <strong className="text-[var(--text)]">{proxy.tunneledConns}</strong></div>
          <div>Leaf Cert LRU: <strong className="text-[var(--text)]">{proxy.certCacheSize} / 512</strong></div>
          <div>Last Upstream IP: <code className="text-[var(--text)]">{proxy.lastUpstreamIp || "-"}</code></div>
        </div>
        {proxy.restartRequired && (
          <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-2.5 text-xs text-amber-300">
            Proxy configuration changed. Restart proxy to activate staged settings.
          </div>
        )}
        <div className="flex flex-wrap gap-2 pt-2">
          <button onClick={() => run("Start Proxy", () => desktopApi.proxyAction("start"))} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">Start Proxy</button>
          <button onClick={() => run("Restart Proxy", () => desktopApi.proxyAction("restart"))} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold">Restart</button>
          <button onClick={() => run("Stop Proxy", () => desktopApi.proxyAction("stop"))} className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300">Stop Proxy</button>
        </div>

        <div className="pt-3 border-t border-[var(--border)] flex items-center gap-2 text-xs">
          <span className="text-[var(--muted)]">SNI Evasion Mode:</span>
          {(["auto", "real", "random", "empty"] as const).map((m) => (
            <button
              key={m}
              onClick={() => run(`Set SNI=${m}`, () => desktopApi.patchConfig({ expectedVersion: snapshot.configVersion, proxySniMode: m }))}
              className={`rounded px-2.5 py-1 border ${proxy.sniMode === m ? "border-emerald-500 bg-emerald-500/20 text-emerald-300" : "border-[var(--border)] bg-[var(--surface-alt)]"}`}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-5 space-y-3">
        <h3 className="text-sm font-semibold">Local Root CA &amp; OS / NSS Trust Store</h3>
        <div className="space-y-1 text-xs text-[var(--muted)]">
          <div>CA Exists: <strong className="text-[var(--text)]">{String(ca.exists)}</strong> · Valid: <strong className="text-[var(--text)]">{String(ca.valid)}</strong></div>
          <div>OS Trusted: <strong className={ca.systemTrusted ? "text-emerald-400" : "text-amber-300"}>{String(ca.systemTrusted)}</strong></div>
          <div className="truncate font-mono text-[11px]">{ca.certPath}</div>
          <div>{ca.systemTrustDetail || ca.error || ""}</div>
          {ca.nssDetail && <div>NSS: {ca.nssDetail}</div>}
        </div>
        <div className="flex flex-wrap gap-2 pt-2">
          <button onClick={() => run("Init Root CA", () => desktopApi.caAction("init"))} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold">Init CA</button>
          <button onClick={() => run("Install OS CA Trust", () => desktopApi.caAction("install"))} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white">Install OS Trust</button>
          <button onClick={() => run("Remove OS CA Trust", () => desktopApi.caAction("remove"))} className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300">Remove OS Trust</button>
        </div>

        <div className="pt-3 border-t border-[var(--border)] text-xs space-y-2">
          <div className="font-semibold">Loopback 443 Redirect ({redirect.supported ? "Linux iptables" : "Not needed / unsupported"})</div>
          <div className="text-[var(--muted)]">{redirect.detail}</div>
          {redirect.supported && (
            <div className="flex gap-2">
              <button onClick={() => run("Install Redirect", () => desktopApi.redirectAction("install"))} className="rounded-lg border border-[var(--border)] bg-[var(--surface-alt)] px-3 py-1.5 text-xs font-semibold">Install Redirect</button>
              <button onClick={() => run("Remove Redirect", () => desktopApi.redirectAction("remove"))} className="rounded-lg border border-red-500/40 bg-red-500/15 px-3 py-1.5 text-xs font-semibold text-red-300">Remove Redirect</button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
