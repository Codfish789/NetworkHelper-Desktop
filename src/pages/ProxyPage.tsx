import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Download,
  KeyRound,
  Plus,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  X,
} from "lucide-react";
import type { CDNProviderStatus, CoreSnapshot, ProxySniMode } from "../types/api";
import { useI18n } from "../i18n";
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  CopyButton,
  SegmentedControl,
  SettingRow,
  Switch,
} from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import { formatShortTime, isRoutablePublicIP } from "../utils/validation";
import { useBusySet } from "../state/useBusySet";

export type SniStrategy = ProxySniMode;

export function isWindowsCaRuntime(caPath: string, coreOs?: string): boolean {
  const os = coreOs?.trim().toLowerCase();
  if (os === "windows") return true;
  if (caPath.includes("\\")) return true;
  if (os === "linux" || os === "darwin" || os === "macos") return false;
  return typeof navigator !== "undefined" && /windows/i.test(navigator.userAgent || "");
}

export function buildCaRuntimeHints(
  caCertPath: string,
  isWindows: boolean,
): { label: string; cmd: string }[] {
  if (isWindows) {
    return [
      { label: "Python (requests / pip)", cmd: `$env:REQUESTS_CA_BUNDLE = "${caCertPath}"` },
      { label: "Node.js", cmd: `$env:NODE_EXTRA_CA_CERTS = "${caCertPath}"` },
      { label: "OpenSSL / Cargo / Curl", cmd: `$env:SSL_CERT_FILE = "${caCertPath}"` },
      { label: "Git", cmd: `git config --global http.sslCAInfo "${caCertPath}"` },
      {
        label: "Firefox (policies.json)",
        cmd: '{"policies":{"Certificates":{"ImportEnterpriseRoots":true}}}',
      },
    ];
  }
  return [
    { label: "Python (requests / pip)", cmd: `export REQUESTS_CA_BUNDLE="${caCertPath}"` },
    { label: "Node.js", cmd: `export NODE_EXTRA_CA_CERTS="${caCertPath}"` },
    { label: "OpenSSL / Cargo / Curl", cmd: `export SSL_CERT_FILE="${caCertPath}"` },
    { label: "Git", cmd: `git config --global http.sslCAInfo "${caCertPath}"` },
    {
      label: "Firefox (policies.json)",
      cmd: '{"policies":{"Certificates":{"ImportEnterpriseRoots":true}}}',
    },
  ];
}

interface ProxyPageProps {
  snapshot: CoreSnapshot;
  onProxyAction: (action: "start" | "stop" | "restart") => Promise<void>;
  onChangeStrategy: (mode: SniStrategy) => Promise<void>;
  onCaAction: (action: "init" | "install" | "remove") => Promise<void>;
  onCaRotate: () => Promise<void>;
  onDownloadCaCert?: () => Promise<void>;
  onRedirectAction: (action: "install" | "remove") => Promise<void>;
  onUpdateProviderIps: (providerId: string, ips: string[]) => Promise<void>;
  onRefreshPool: (provider?: string) => Promise<void>;
}

const DEFAULT_CDN_PROVIDERS: {
  id: string;
  name: string;
  sample: string;
  defaultSource?: string;
}[] = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    sample: "104.16.132.229",
    defaultSource: "https://www.cloudflare.com/ips-v4",
  },
  {
    id: "fastly",
    name: "Fastly",
    sample: "151.101.1.69",
    defaultSource: "https://api.fastly.com/public-ip-list",
  },
  {
    id: "cloudfront",
    name: "AWS CloudFront",
    sample: "13.32.121.1",
    defaultSource: "https://d7uri8nf7uskq.cloudfront.net/tools/list-cloudfront-ips",
  },
  { id: "akamai", name: "Akamai", sample: "23.32.240.1" },
  {
    id: "gcore",
    name: "Gcore",
    sample: "92.223.64.1",
    defaultSource: "https://api.gcore.com/cdn/public-ip-list",
  },
  {
    id: "bunny",
    name: "Bunny CDN",
    sample: "185.152.64.1",
    defaultSource: "https://api.bunny.net/system/edgeserverlist",
  },
];

const PROVIDER_SAMPLE_IP: Record<string, string> = Object.fromEntries(
  DEFAULT_CDN_PROVIDERS.map((p) => [p.id, p.sample]),
);

function buildProviderList(snapshot: CoreSnapshot): CDNProviderStatus[] {
  const fromCore = snapshot.cloudflare.providers ?? [];
  if (fromCore.length > 0) {
    return fromCore.map((p) => ({
      ...p,
      source: typeof p.source === "string" ? p.source : undefined,
      origin: typeof p.origin === "string" ? p.origin : undefined,
      updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : undefined,
      lastError: typeof p.lastError === "string" ? p.lastError : undefined,
      customIps: Array.isArray(p.customIps) ? p.customIps : [],
      sampleIps: Array.isArray(p.sampleIps) ? p.sampleIps : [],
    }));
  }
  const cfCustom = snapshot.cloudflare.customIps ?? [];
  return DEFAULT_CDN_PROVIDERS.map((meta) =>
    meta.id === "cloudflare"
      ? {
          id: meta.id,
          name: meta.name,
          source: snapshot.cloudflare.source || meta.defaultSource,
          origin: snapshot.cloudflare.origin || "builtin",
          poolSize: snapshot.cloudflare.poolSize,
          customIps: cfCustom,
          sampleIps: snapshot.cloudflare.sampleIps ?? [],
          updatedAt: snapshot.cloudflare.updatedAt,
          lastError: snapshot.cloudflare.lastError,
        }
      : {
          id: meta.id,
          name: meta.name,
          source: meta.defaultSource,
          origin: "builtin",
          poolSize: 0,
          customIps: [],
          sampleIps: [],
        },
  );
}

function readConfiguredSniMode(snapshot: CoreSnapshot): SniStrategy {
  const cfgProxy = snapshot.config?.proxy as { sniMode?: unknown } | undefined;
  const raw =
    typeof cfgProxy?.sniMode === "string" && cfgProxy.sniMode
      ? cfgProxy.sniMode
      : snapshot.proxy.sniMode;
  if (
    raw === "auto" ||
    raw === "passthrough" ||
    raw === "random" ||
    raw === "empty" ||
    raw === "real" ||
    raw === "fragment"
  ) {
    return raw;
  }
  return "auto";
}

export function ProxyPage({
  snapshot,
  onProxyAction,
  onChangeStrategy,
  onCaAction,
  onCaRotate,
  onDownloadCaCert,
  onRedirectAction,
  onUpdateProviderIps,
  onRefreshPool,
}: ProxyPageProps) {
  const { t, locale } = useI18n();
  const { isBusy, runBusy: run } = useBusySet();
  const [selectedProviderId, setSelectedProviderId] = useState("cloudflare");
  const [newIp, setNewIp] = useState("");
  const [ipError, setIpError] = useState("");
  const [confirmRemoveCa, setConfirmRemoveCa] = useState(false);
  const [confirmRotateCa, setConfirmRotateCa] = useState(false);
  const [showCaHints, setShowCaHints] = useState(false);
  const providerTabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const providers = useMemo(() => buildProviderList(snapshot), [snapshot]);
  const activeProvider =
    providers.find((p) => p.id === selectedProviderId) ?? providers[0];
  const customIps = activeProvider.customIps ?? [];
  const sampleIp =
    activeProvider.sampleIps?.[0] ||
    PROVIDER_SAMPLE_IP[activeProvider.id] ||
    "104.16.132.229";
  const strategy = readConfiguredSniMode(snapshot);

  const handleAddIp = async () => {
    const clean = newIp.trim();
    if (!clean) return;
    if (!isRoutablePublicIP(clean)) {
      setIpError(t("proxy.edgeIpInvalid"));
      return;
    }
    if (customIps.includes(clean)) {
      setIpError(t("proxy.edgeIpDuplicate"));
      return;
    }
    setIpError("");
    const ok = await run("ips", () =>
      onUpdateProviderIps(activeProvider.id, [...customIps, clean]),
    );
    if (ok) setNewIp("");
  };

  const handleRemoveIp = async (ip: string) => {
    if (isBusy("ips")) return;
    await run("ips", () =>
      onUpdateProviderIps(
        activeProvider.id,
        customIps.filter((x) => x !== ip),
      ),
    );
  };

  const handleProviderTabKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (providers.length === 0) return;
    const currentIdx = Math.max(
      0,
      providers.findIndex((p) => p.id === activeProvider.id),
    );
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") {
      nextIdx = (currentIdx + 1) % providers.length;
    } else if (e.key === "ArrowLeft") {
      nextIdx = (currentIdx - 1 + providers.length) % providers.length;
    } else if (e.key === "Home") {
      nextIdx = 0;
    } else if (e.key === "End") {
      nextIdx = providers.length - 1;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      setSelectedProviderId(providers[nextIdx].id);
      setNewIp("");
      setIpError("");
      providerTabRefs.current[nextIdx]?.focus();
    }
  };

  const isPassthrough = strategy === "passthrough";
  const certTone = snapshot.ca.systemTrusted
    ? "success"
    : isPassthrough
      ? "primary"
      : !snapshot.ca.exists
        ? "neutral"
        : "warn";
  const certLabel = snapshot.ca.systemTrusted
    ? t("proxy.certTrusted")
    : isPassthrough
      ? t("proxy.certOptionalPassthrough")
      : !snapshot.ca.exists
        ? t("proxy.certMissing")
        : t("proxy.certUntrusted");

  const proxyLockedOn = snapshot.modes.sniGuard && snapshot.proxy.running;
  const caRemoveBlocked = snapshot.modes.sniGuard && !isPassthrough;
  const caBusy =
    isBusy("ca-init") || isBusy("ca-install") || isBusy("ca-rotate") || isBusy("ca-remove");
  const providerOrigin = (activeProvider.origin || "builtin").toLowerCase();
  const providerOriginTone =
    providerOrigin === "remote"
      ? "success"
      : providerOrigin === "cache"
        ? "primary"
        : "neutral";
  const providerOriginLabel =
    providerOrigin === "remote"
      ? t("proxy.originRemote")
      : providerOrigin === "cache"
        ? t("proxy.originCache")
        : t("proxy.originBuiltin");
  const providerSource = activeProvider.source?.trim() || "";
  const providerUpdatedLabel = formatShortTime(activeProvider.updatedAt, locale);
  const cfgProxy = snapshot.config?.proxy as { allowedDomains?: unknown } | undefined;
  const allowedDomains = Array.isArray(cfgProxy?.allowedDomains)
    ? cfgProxy.allowedDomains.map((d) => String(d ?? "").trim()).filter(Boolean)
    : [];
  const caCertPath = snapshot.ca.certPath || "root-ca.pem";
  const caRuntimeHints = useMemo(
    () => buildCaRuntimeHints(caCertPath, isWindowsCaRuntime(caCertPath, snapshot.info?.os)),
    [caCertPath, snapshot.info?.os],
  );

  return (
    <PageShell title={t("proxy.title")} maxWidthClass="max-w-[780px]">
      {snapshot.proxy.lastError && (
        <Card
          role="alert"
          className="nh-banner px-4 py-3 flex items-start gap-2.5 bg-[var(--danger-soft)] text-[var(--danger)] text-[12.5px] select-text"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="leading-snug break-words">{snapshot.proxy.lastError}</span>
        </Card>
      )}

      {snapshot.proxy.httpListenError && (
        <Card
          role="alert"
          className="nh-banner px-4 py-3 flex items-start gap-2.5 bg-[var(--warn-soft)] text-[var(--warn)] text-[12.5px] select-text"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="leading-snug break-words">
            {t("proxy.httpListenErrorBanner", { error: snapshot.proxy.httpListenError })}
          </span>
        </Card>
      )}

      {snapshot.ca.error && (
        <Card
          role="alert"
          className="nh-banner px-4 py-3 flex items-start gap-2.5 bg-[var(--warn-soft)] text-[var(--warn)] text-[12.5px] select-text"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="leading-snug break-words">{snapshot.ca.error}</span>
        </Card>
      )}

      {snapshot.proxy.restartRequired && (
        <Card className="nh-banner px-4 py-3 flex items-center justify-between gap-3 bg-[var(--warn-soft)]">
          <span className="text-[13px] font-medium text-[var(--warn)]">
            {t("proxy.restartNeeded")}
          </span>
          <Button
            variant="secondary"
            size="sm"
            loading={isBusy("restart")}
            onClick={() => void run("restart", () => onProxyAction("restart"))}
          >
            {t("proxy.restartNow")}
          </Button>
        </Card>
      )}

      {/* Master Status Card */}
      <Card className="overflow-hidden">
        <SettingRow
          title={t("proxy.masterTitle")}
          description={proxyLockedOn ? t("proxy.lockedBySniGuard") : t("proxy.masterDesc")}
        >
          <Switch
            checked={snapshot.proxy.running}
            disabled={proxyLockedOn || isBusy("toggle")}
            label={t("proxy.masterTitle")}
            onChange={(checked) => {
              if (proxyLockedOn && !checked) return;
              void run("toggle", () => onProxyAction(checked ? "start" : "stop"));
            }}
          />
        </SettingRow>

        <div className="grid grid-cols-2 sm:grid-cols-4 divide-x divide-y sm:divide-y-0 divide-[var(--divider)] bg-[var(--surface-subtle)] select-text">
          <div className="px-5 py-3">
            <div className="text-[11px] text-[var(--muted)]">{t("proxy.listenAddress")}</div>
            <div className="text-[13px] font-mono font-medium text-[var(--text)] mt-0.5 tabular-nums">
              {snapshot.proxy.listen || "—"}
            </div>
            {snapshot.proxy.httpListen && (
              <div className="text-[11px] font-mono text-[var(--muted)] mt-0.5 tabular-nums">
                HTTP {snapshot.proxy.httpListen}
              </div>
            )}
          </div>
          <div className="px-5 py-3">
            <div className="text-[11px] text-[var(--muted)]">{t("proxy.activeConns")}</div>
            <div className="text-[13px] font-semibold text-[var(--text)] mt-0.5 tabular-nums">
              {snapshot.proxy.activeConns}
            </div>
            <div className="text-[11px] text-[var(--muted)] mt-0.5 tabular-nums">
              {t("proxy.tunneledConns", { count: snapshot.proxy.tunneledConns })}
            </div>
          </div>
          <div className="px-5 py-3">
            <div className="text-[11px] text-[var(--muted)]">{t("proxy.requests")}</div>
            <div className="text-[13px] font-semibold text-[var(--text)] mt-0.5 tabular-nums">
              {snapshot.proxy.httpsRequests + snapshot.proxy.httpRequests}
            </div>
            <div className="text-[11px] text-[var(--muted)] mt-0.5 tabular-nums">
              {t("proxy.certCacheSize", { count: snapshot.proxy.certCacheSize })}
            </div>
          </div>
          <div className="px-5 py-3">
            <div className="text-[11px] text-[var(--muted)]">{t("proxy.allowlist")}</div>
            <div className="text-[13px] font-semibold text-[var(--text)] mt-0.5 tabular-nums">
              {snapshot.proxy.allowAll
                ? t("proxy.allowAll")
                : t("proxy.allowedCount", { count: snapshot.proxy.allowedCount })}
            </div>
            {snapshot.proxy.lastUpstreamIp && (
              <div
                title={snapshot.proxy.lastUpstreamIp}
                className="text-[11px] font-mono text-[var(--muted)] mt-0.5 truncate tabular-nums"
              >
                {snapshot.proxy.lastUpstreamIp}
              </div>
            )}
          </div>
        </div>
        {allowedDomains.length > 0 && !snapshot.proxy.allowAll && (
          <div className="px-5 py-2.5 border-t border-[var(--divider)] bg-[var(--surface-subtle)] flex flex-wrap items-center gap-1.5 text-[11px] select-text">
            <span className="text-[var(--muted)] mr-1">{t("proxy.allowlistCustom")}</span>
            {allowedDomains.map((dom) => (
              <span
                key={dom}
                className="font-mono px-1.5 py-0.5 rounded bg-[var(--bg)] border border-[var(--divider)] text-[var(--text-secondary)]"
              >
                {dom}
              </span>
            ))}
          </div>
        )}
      </Card>

      {/* Strategy & Certificate */}
      <Card className="overflow-hidden">
        <SettingRow title={t("proxy.strategyTitle")} description={t("proxy.strategyDesc")}>
          <SegmentedControl<SniStrategy>
            ariaLabel={t("proxy.strategyTitle")}
            disabled={isBusy("strategy")}
            value={strategy}
            onChange={(val) => void run("strategy", () => onChangeStrategy(val))}
            options={[
              { value: "auto", label: t("proxy.strategyAuto") },
              {
                value: "passthrough",
                label: t("proxy.strategyPassthrough"),
                title: t("proxy.strategyPassthroughTitle"),
              },
              { value: "fragment", label: t("proxy.strategyFragment") },
              { value: "random", label: t("proxy.strategyRandom") },
              { value: "empty", label: t("proxy.strategyEmpty") },
              {
                value: "real",
                label: t("proxy.strategyReal"),
                disabled: snapshot.modes.sniGuard,
                title: snapshot.modes.sniGuard ? t("proxy.strategyRealDisabled") : undefined,
              },
            ]}
          />
        </SettingRow>

        {isPassthrough && (
          <div className="px-5 py-2.5 border-b border-[var(--divider)] bg-[var(--primary-soft)] text-[var(--primary-text)] text-[12px] flex items-start gap-2 select-text">
            <ShieldCheck className="w-4 h-4 shrink-0 mt-0.5" />
            <span className="leading-snug">{t("proxy.passthroughBanner")}</span>
          </div>
        )}

        <SettingRow title={t("proxy.certTitle")} description={t("proxy.certDesc")}>
          <Badge tone={certTone} dot>
            {certLabel}
          </Badge>
          {!snapshot.ca.exists && (
            <Button
              variant="secondary"
              size="sm"
              icon={<KeyRound className="w-3.5 h-3.5" />}
              loading={isBusy("ca-init")}
              disabled={caBusy}
              onClick={() => void run("ca-init", () => onCaAction("init"))}
            >
              {t("proxy.certInit")}
            </Button>
          )}
          {snapshot.ca.exists && onDownloadCaCert && (
            <Button
              variant="ghost"
              size="sm"
              icon={<Download className="w-3.5 h-3.5" />}
              loading={isBusy("ca-download")}
              onClick={() => void run("ca-download", onDownloadCaCert)}
            >
              {t("proxy.certDownloadPem")}
            </Button>
          )}
          {!snapshot.ca.systemTrusted ? (
            <Button
              variant="primary"
              size="sm"
              icon={<ShieldCheck className="w-3.5 h-3.5" />}
              loading={isBusy("ca-install")}
              disabled={caBusy}
              onClick={() => void run("ca-install", () => onCaAction("install"))}
            >
              {t("proxy.certInstall")}
            </Button>
          ) : (
            <>
              <Button
                variant="secondary"
                size="sm"
                icon={<RotateCw className="w-3.5 h-3.5" />}
                loading={isBusy("ca-rotate")}
                disabled={caBusy}
                onClick={() => setConfirmRotateCa(true)}
              >
                {t("proxy.certRotate")}
              </Button>
              <span title={caRemoveBlocked ? t("proxy.certLockedBySniGuard") : undefined}>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={caRemoveBlocked || caBusy}
                  onClick={() => {
                    if (!caRemoveBlocked) setConfirmRemoveCa(true);
                  }}
                >
                  {t("proxy.certRemove")}
                </Button>
              </span>
            </>
          )}
        </SettingRow>

        {snapshot.ca.exists && (
          <div className="px-5 py-3 border-b border-[var(--divider)] last:border-b-0 bg-[var(--surface-subtle)] space-y-2 text-[11.5px] text-[var(--text-secondary)] select-text">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              {snapshot.ca.subject && (
                <span>
                  <strong className="font-medium text-[var(--text)]">{t("proxy.certSubject")}:</strong>{" "}
                  <span className="font-mono">{snapshot.ca.subject}</span>
                </span>
              )}
              {snapshot.ca.notAfter && (
                <span>
                  <strong className="font-medium text-[var(--text)]">{t("proxy.certExpires")}:</strong>{" "}
                  <span className="tabular-nums">{formatShortTime(snapshot.ca.notAfter, locale)}</span>
                </span>
              )}
              <Badge tone={snapshot.ca.nssTrusted ? "success" : "neutral"}>
                {snapshot.ca.nssTrusted ? t("proxy.certNssTrusted") : t("proxy.certNssUntrusted")}
              </Badge>
            </div>
            {snapshot.ca.fingerprintSha256 && (
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] truncate" title={snapshot.ca.fingerprintSha256}>
                  SHA-256: {snapshot.ca.fingerprintSha256}
                </span>
                <CopyButton
                  text={snapshot.ca.fingerprintSha256}
                  label={t("common.copy")}
                  copiedLabel={t("common.copied")}
                />
              </div>
            )}
            <div className="pt-1">
              <button
                type="button"
                aria-expanded={showCaHints}
                onClick={() => setShowCaHints((v) => !v)}
                className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--primary-text)] hover:underline cursor-pointer"
              >
                {showCaHints ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
                {t("proxy.certRuntimeHintsToggle")}
              </button>
              {showCaHints && (
                <div className="mt-2 space-y-1.5">
                  <p className="text-[11.5px] text-[var(--text-secondary)]">
                    {t("proxy.certRuntimeHintsDesc")}
                  </p>
                  {caRuntimeHints.map((item) => (
                    <div
                      key={item.label}
                      className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-[var(--bg)] border border-[var(--divider)]"
                    >
                      <div className="min-w-0">
                        <div className="text-[10.5px] text-[var(--muted)]">{item.label}</div>
                        <div className="font-mono text-[11px] text-[var(--text)] truncate">
                          {item.cmd}
                        </div>
                      </div>
                      <CopyButton
                        text={item.cmd}
                        label={t("common.copy")}
                        copiedLabel={t("common.copied")}
                      />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {(snapshot.redirect.supported || snapshot.redirect.needed) && (
          <SettingRow
            title={t("proxy.redirectTitle")}
            description={t("proxy.redirectDesc", { port: snapshot.redirect.targetPort })}
          >
            {snapshot.redirect.installed ? (
              <Button
                variant="secondary"
                size="sm"
                loading={isBusy("redirect")}
                onClick={() => void run("redirect", () => onRedirectAction("remove"))}
              >
                {t("proxy.redirectRemove")}
              </Button>
            ) : (
              <Button
                variant="primary"
                size="sm"
                loading={isBusy("redirect")}
                onClick={() => void run("redirect", () => onRedirectAction("install"))}
              >
                {t("proxy.redirectInstall")}
              </Button>
            )}
          </SettingRow>
        )}
      </Card>

      {/* Multi-Provider CDN Edge IPs */}
      <Card className="p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-[13.5px] font-semibold text-[var(--text)]">
              {t("proxy.edgeIpsTitle")}
            </h2>
            <p className="text-[12px] text-[var(--text-secondary)] mt-0.5">
              {t("proxy.edgeIpsDesc")}
            </p>
          </div>
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={isBusy("pool-all")}
            disabled={isBusy(`pool-${activeProvider.id}`)}
            onClick={() => void run("pool-all", () => onRefreshPool())}
          >
            {t("proxy.edgeIpsRefresh")}
          </Button>
        </div>

        {/* CDN Provider Selector */}
        <div
          role="tablist"
          aria-label={t("proxy.edgeIpsTitle")}
          onKeyDown={handleProviderTabKeyDown}
          className="flex flex-wrap gap-1.5"
        >
          {providers.map((provider, idx) => {
            const active = provider.id === activeProvider.id;
            return (
              <button
                key={provider.id}
                ref={(el) => {
                  providerTabRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => {
                  setSelectedProviderId(provider.id);
                  setNewIp("");
                  setIpError("");
                }}
                className={`px-3 py-1.5 rounded-lg text-[12px] font-medium transition-all duration-200 ease-[cubic-bezier(0.22,1,0.36,1)] active:scale-[0.96] cursor-pointer inline-flex items-center gap-1.5 border ${
                  active
                    ? "bg-[var(--primary-soft)] text-[var(--primary-text)] border-[var(--primary-soft-hover)] shadow-xs"
                    : "bg-[var(--bg)] text-[var(--text-secondary)] border-[var(--divider)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)] hover:-translate-y-[1px]"
                }`}
              >
                <span>{provider.name}</span>
                <span className="text-[11px] opacity-75 tabular-nums">{provider.poolSize}</span>
              </button>
            );
          })}
        </div>

        {/* Selected Provider Edge IP Panel */}
        <div
          key={activeProvider.id}
          className="nh-tab-panel pt-1 space-y-3 border-t border-[var(--divider)]"
        >
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0 space-y-1.5">
              <div className="text-[13px] font-semibold text-[var(--text)]">
                {t("proxy.providerEdgeIpTitle", { provider: activeProvider.name })}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={providerOriginTone} dot>
                  {providerOriginLabel}
                </Badge>
                {providerSource && (
                  <span
                    title={providerSource}
                    className="font-mono text-[11px] text-[var(--muted)] bg-[var(--bg)] border border-[var(--divider)] px-2 py-0.5 rounded-md truncate max-w-[340px]"
                  >
                    {providerSource}
                  </span>
                )}
                {providerUpdatedLabel !== "—" && (
                  <span className="text-[11.5px] text-[var(--muted)] tabular-nums">
                    {t("proxy.providerUpdatedAt", { time: providerUpdatedLabel })}
                  </span>
                )}
              </div>
              <p className="text-[12px] text-[var(--text-secondary)]">
                {t("proxy.providerEdgeIpDesc", {
                  provider: activeProvider.name,
                  count: activeProvider.poolSize,
                })}
              </p>
            </div>
            {providerSource && (
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw className="w-3.5 h-3.5" />}
                loading={isBusy(`pool-${activeProvider.id}`)}
                disabled={isBusy("pool-all")}
                onClick={() =>
                  void run(`pool-${activeProvider.id}`, () => onRefreshPool(activeProvider.id))
                }
              >
                {t("proxy.edgeIpsRefreshProvider", { provider: activeProvider.name })}
              </Button>
            )}
          </div>

          {activeProvider.lastError && (
            <div
              role="alert"
              className="px-3 py-2 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] flex items-start gap-2"
            >
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span className="leading-snug break-words">{activeProvider.lastError}</span>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="flex items-center gap-2">
              <input
                aria-label={t("proxy.providerEdgeIpTitle", { provider: activeProvider.name })}
                aria-invalid={Boolean(ipError)}
                value={newIp}
                onChange={(e) => {
                  setNewIp(e.target.value);
                  if (ipError) setIpError("");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleAddIp();
                }}
                placeholder={t("proxy.edgeIpsPlaceholder", { sample: sampleIp })}
                className="flex-1 px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12.5px] text-[var(--text)] placeholder:text-[var(--muted)]"
              />
              <Button
                variant="secondary"
                size="sm"
                icon={<Plus className="w-3.5 h-3.5" />}
                loading={isBusy("ips")}
                disabled={!newIp.trim() || isBusy("ips")}
                onClick={() => void handleAddIp()}
              >
                {t("proxy.edgeIpsAdd")}
              </Button>
            </div>
            {ipError && (
              <p role="alert" className="text-[12px] text-[var(--danger)]">
                {ipError}
              </p>
            )}
          </div>

          {customIps.length === 0 ? (
            <p className="text-[12px] text-[var(--muted)]">
              {t("proxy.edgeIpsEmpty", { provider: activeProvider.name })}
            </p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {customIps.map((ip) => (
                <span
                  key={ip}
                  className="nh-chip-in inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[var(--bg)] border border-[var(--divider)] font-mono text-[12px] text-[var(--text)] transition-colors duration-150 hover:border-[var(--border-strong)]"
                >
                  {ip}
                  <button
                    type="button"
                    disabled={isBusy("ips")}
                    aria-label={`${t("common.delete")} ${ip}`}
                    onClick={() => void handleRemoveIp(ip)}
                    className="text-[var(--muted)] hover:text-[var(--danger)] cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </Card>

      <ConfirmDialog
        open={confirmRotateCa}
        title={t("proxy.certRotateTitle")}
        description={t("proxy.certRotateDesc")}
        confirmLabel={t("proxy.certRotate")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={isBusy("ca-rotate")}
        onClose={() => setConfirmRotateCa(false)}
        onConfirm={async () => {
          const ok = await run("ca-rotate", onCaRotate);
          if (ok) setConfirmRotateCa(false);
        }}
      />

      <ConfirmDialog
        open={confirmRemoveCa}
        title={t("proxy.certRemoveTitle")}
        description={t("proxy.certRemoveDesc")}
        confirmLabel={t("proxy.certRemove")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={isBusy("ca-remove")}
        onClose={() => setConfirmRemoveCa(false)}
        onConfirm={async () => {
          const ok = await run("ca-remove", () => onCaAction("remove"));
          if (ok) setConfirmRemoveCa(false);
        }}
      />
    </PageShell>
  );
}
