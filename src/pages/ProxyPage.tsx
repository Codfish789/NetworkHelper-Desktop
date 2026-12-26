import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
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
import type {
  CDNProviderStatus,
  CoreSnapshot,
  DevToolCAId,
  DevToolsCAStatus,
  FirefoxPolicyApplyResponse,
  FirefoxPolicyResponse,
  GitCATrustStatus,
  ProxySniMode,
} from "../types/api";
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
import {
  doLoopbackListenAddrsCollide,
  extractListenPort,
  formatShortTime,
  isRoutablePublicIP,
  isRoutablePublicIPOrCIDR,
  isValidCustomCdnProviderId,
  isValidLoopbackListen,
  parseProxyExtraPorts,
} from "../utils/validation";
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
  caBundlePath?: string,
): { label: string; cmd: string }[] {
  const bundleOrCert = caBundlePath?.trim() || caCertPath;
  if (isWindows) {
    return [
      { label: "Python (requests / pip)", cmd: `$env:REQUESTS_CA_BUNDLE = "${bundleOrCert}"` },
      { label: "Node.js", cmd: `$env:NODE_EXTRA_CA_CERTS = "${caCertPath}"` },
      { label: "OpenSSL / Cargo / Curl", cmd: `$env:SSL_CERT_FILE = "${bundleOrCert}"` },
      { label: "Git", cmd: `git config --global http.sslCAInfo "${bundleOrCert}"` },
      {
        label: "Firefox (policies.json)",
        cmd: '{"policies":{"Certificates":{"ImportEnterpriseRoots":true}}}',
      },
    ];
  }
  return [
    { label: "Python (requests / pip)", cmd: `export REQUESTS_CA_BUNDLE="${bundleOrCert}"` },
    { label: "Node.js", cmd: `export NODE_EXTRA_CA_CERTS="${caCertPath}"` },
    { label: "OpenSSL / Cargo / Curl", cmd: `export SSL_CERT_FILE="${bundleOrCert}"` },
    { label: "Git", cmd: `git config --global http.sslCAInfo "${bundleOrCert}"` },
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
  onFetchFirefoxPolicy?: () => Promise<FirefoxPolicyResponse | undefined>;
  onApplyFirefoxPolicy?: () => Promise<FirefoxPolicyApplyResponse | undefined>;
  onRemoveFirefoxPolicy?: () => Promise<FirefoxPolicyApplyResponse | undefined>;
  onFetchGitCaStatus?: () => Promise<GitCATrustStatus | undefined>;
  onApplyGitCaTrust?: (preferBundle?: boolean) => Promise<GitCATrustStatus | undefined>;
  onRemoveGitCaTrust?: () => Promise<GitCATrustStatus | undefined>;
  onFetchDevtoolsCaStatus?: () => Promise<DevToolsCAStatus | undefined>;
  onApplyDevtoolCa?: (tool: DevToolCAId) => Promise<DevToolsCAStatus | undefined>;
  onRemoveDevtoolCa?: (tool: DevToolCAId) => Promise<DevToolsCAStatus | undefined>;
  onRedirectAction: (action: "install" | "remove") => Promise<void>;
  onSaveForwardOptions?: (opts: {
    proxyForwardListen: string;
    proxyExtraPorts: number[];
    proxyBlockQuic: boolean;
  }) => Promise<void>;
  onUpdateProviderIps: (providerId: string, ips: string[]) => Promise<void>;
  onUpdateProviderSource?: (providerId: string, sourceUrl: string) => Promise<void>;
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
  {
    id: "google-gfe",
    name: "Google GFE",
    sample: "142.250.190.46",
    defaultSource: "https://www.gstatic.com/ipranges/goog.json",
  },
  {
    id: "azure-frontdoor",
    name: "Azure Front Door",
    sample: "13.107.246.40",
  },
];

const BUILTIN_CDN_PROVIDER_IDS = new Set(DEFAULT_CDN_PROVIDERS.map((p) => p.id));

const PROVIDER_SAMPLE_IP: Record<string, string> = Object.fromEntries(
  DEFAULT_CDN_PROVIDERS.map((p) => [p.id, p.sample]),
);

function buildProviderList(snapshot: CoreSnapshot): CDNProviderStatus[] {
  const cfgProbe = snapshot.config?.probe as
    | { cdnCustomIPs?: Record<string, unknown>; cdnSources?: Record<string, unknown> }
    | undefined;
  const customSources =
    cfgProbe?.cdnSources && typeof cfgProbe.cdnSources === "object" ? cfgProbe.cdnSources : {};
  const customIpsMap =
    cfgProbe?.cdnCustomIPs && typeof cfgProbe.cdnCustomIPs === "object"
      ? cfgProbe.cdnCustomIPs
      : {};

  const fromCore = snapshot.cloudflare.providers ?? [];
  const list: CDNProviderStatus[] =
    fromCore.length > 0
      ? fromCore.map((p) => ({
          ...p,
          source:
            typeof customSources[p.id] === "string" && String(customSources[p.id]).trim()
              ? String(customSources[p.id]).trim()
              : typeof p.source === "string"
                ? p.source
                : undefined,
          origin: typeof p.origin === "string" ? p.origin : undefined,
          updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : undefined,
          lastError: typeof p.lastError === "string" ? p.lastError : undefined,
          customIps: Array.isArray(p.customIps) ? p.customIps : [],
          sampleIps: Array.isArray(p.sampleIps) ? p.sampleIps : [],
        }))
      : DEFAULT_CDN_PROVIDERS.map((meta) =>
          meta.id === "cloudflare"
            ? {
                id: meta.id,
                name: meta.name,
                source: snapshot.cloudflare.source || meta.defaultSource,
                origin: snapshot.cloudflare.origin || "builtin",
                poolSize: snapshot.cloudflare.poolSize,
                customIps: snapshot.cloudflare.customIps ?? [],
                sampleIps: snapshot.cloudflare.sampleIps ?? [],
                updatedAt: snapshot.cloudflare.updatedAt,
                lastError: snapshot.cloudflare.lastError,
              }
            : {
                id: meta.id,
                name: meta.name,
                source:
                  typeof customSources[meta.id] === "string" && String(customSources[meta.id]).trim()
                    ? String(customSources[meta.id]).trim()
                    : meta.defaultSource,
                origin: "builtin",
                poolSize: 0,
                customIps: [],
                sampleIps: [],
              },
        );

  const existingIds = new Set(list.map((p) => p.id));
  const extraIds = new Set<string>([
    ...Object.keys(customIpsMap),
    ...Object.keys(customSources),
  ]);
  for (const rawId of Array.from(extraIds).sort()) {
    const id = rawId.trim().toLowerCase();
    if (!id || existingIds.has(id) || !isValidCustomCdnProviderId(id)) continue;
    const ips = Array.isArray(customIpsMap[rawId])
      ? (customIpsMap[rawId] as unknown[]).map((x) => String(x ?? "").trim()).filter(Boolean)
      : [];
    const src =
      typeof customSources[rawId] === "string" && String(customSources[rawId]).trim()
        ? String(customSources[rawId]).trim()
        : undefined;
    list.push({
      id,
      name: id,
      source: src,
      origin: src ? "remote" : "custom",
      poolSize: ips.length,
      customIps: ips,
      sampleIps: ips.slice(0, 3),
    });
    existingIds.add(id);
  }
  return list;
}

function readConfiguredSniMode(snapshot: CoreSnapshot): SniStrategy {
  const cfgProxy = snapshot.config?.proxy as { sniMode?: unknown } | undefined;
  const raw =
    typeof cfgProxy?.sniMode === "string" && cfgProxy.sniMode
      ? cfgProxy.sniMode
      : snapshot.proxy.sniMode;
  if (
    raw === "auto" ||
    raw === "ech" ||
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
  onFetchFirefoxPolicy,
  onApplyFirefoxPolicy,
  onRemoveFirefoxPolicy,
  onFetchGitCaStatus,
  onApplyGitCaTrust,
  onRemoveGitCaTrust,
  onFetchDevtoolsCaStatus,
  onApplyDevtoolCa,
  onRemoveDevtoolCa,
  onRedirectAction,
  onSaveForwardOptions,
  onUpdateProviderIps,
  onUpdateProviderSource,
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
  const [forwardOpen, setForwardOpen] = useState(false);
  const [cdnOpen, setCdnOpen] = useState(false);
  const [firefoxPolicy, setFirefoxPolicy] = useState<FirefoxPolicyResponse | null>(null);
  const [loadingFirefoxPolicy, setLoadingFirefoxPolicy] = useState(false);
  const [firefoxRestartHint, setFirefoxRestartHint] = useState(false);
  const [gitCaStatus, setGitCaStatus] = useState<GitCATrustStatus | null>(null);
  const [loadingGitCa, setLoadingGitCa] = useState(false);
  const [devtoolsCaStatus, setDevtoolsCaStatus] = useState<DevToolsCAStatus | null>(null);
  const [loadingDevtoolsCa, setLoadingDevtoolsCa] = useState(false);
  const [devtoolsRestartHint, setDevtoolsRestartHint] = useState(false);
  const [showAddCustomProvider, setShowAddCustomProvider] = useState(false);
  const [customProviderId, setCustomProviderId] = useState("");
  const [customProviderSource, setCustomProviderSource] = useState("");
  const [customProviderError, setCustomProviderError] = useState("");
  const [feedUrlDraft, setFeedUrlDraft] = useState("");
  const [feedUrlError, setFeedUrlError] = useState("");

  const cfgProxyRaw = snapshot.config?.proxy as
    | {
        allowedDomains?: unknown;
        forwardListen?: unknown;
        extraPorts?: unknown;
        blockQuic?: unknown;
      }
    | undefined;
  const savedForwardListen =
    typeof cfgProxyRaw?.forwardListen === "string"
      ? cfgProxyRaw.forwardListen.trim()
      : (snapshot.proxy.forwardListen?.trim() ?? "");
  const savedExtraPorts = Array.isArray(cfgProxyRaw?.extraPorts)
    ? (cfgProxyRaw.extraPorts as unknown[])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535)
    : (snapshot.proxy.extraPorts ?? []);
  const savedBlockQuic =
    typeof cfgProxyRaw?.blockQuic === "boolean"
      ? cfgProxyRaw.blockQuic
      : Boolean(snapshot.proxy.blockQuic ?? false);

  const [forwardListenDraft, setForwardListenDraft] = useState(savedForwardListen);
  const [extraPortsDraft, setExtraPortsDraft] = useState(savedExtraPorts.join(", "));
  const [blockQuicDraft, setBlockQuicDraft] = useState(savedBlockQuic);
  const [forwardDirty, setForwardDirty] = useState(false);
  const [forwardError, setForwardError] = useState("");
  const providerTabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    if (!forwardDirty) {
      setForwardListenDraft(savedForwardListen);
      setExtraPortsDraft(savedExtraPorts.join(", "));
      setBlockQuicDraft(savedBlockQuic);
      setForwardError("");
    }
  }, [forwardDirty, savedBlockQuic, savedExtraPorts.join(","), savedForwardListen]);

  useEffect(() => {
    if (!showCaHints || !onFetchFirefoxPolicy || firefoxPolicy) return;
    let cancelled = false;
    setLoadingFirefoxPolicy(true);
    void onFetchFirefoxPolicy()
      .then((res) => {
        if (!cancelled && res) setFirefoxPolicy(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingFirefoxPolicy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [firefoxPolicy, onFetchFirefoxPolicy, showCaHints]);

  useEffect(() => {
    if (!showCaHints || !onFetchGitCaStatus || gitCaStatus) return;
    let cancelled = false;
    setLoadingGitCa(true);
    void onFetchGitCaStatus()
      .then((res) => {
        if (!cancelled && res) setGitCaStatus(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingGitCa(false);
      });
    return () => {
      cancelled = true;
    };
  }, [gitCaStatus, onFetchGitCaStatus, showCaHints]);

  useEffect(() => {
    if (!showCaHints || !onFetchDevtoolsCaStatus || devtoolsCaStatus) return;
    let cancelled = false;
    setLoadingDevtoolsCa(true);
    void onFetchDevtoolsCaStatus()
      .then((res) => {
        if (!cancelled && res) setDevtoolsCaStatus(res);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingDevtoolsCa(false);
      });
    return () => {
      cancelled = true;
    };
  }, [devtoolsCaStatus, onFetchDevtoolsCaStatus, showCaHints]);

  const providers = useMemo(() => buildProviderList(snapshot), [snapshot]);
  const activeProvider =
    providers.find((p) => p.id === selectedProviderId) ?? providers[0];
  const isCustomProvider = !BUILTIN_CDN_PROVIDER_IDS.has(activeProvider.id);
  const customIps = activeProvider.customIps ?? [];
  const sampleIp =
    activeProvider.sampleIps?.[0] ||
    PROVIDER_SAMPLE_IP[activeProvider.id] ||
    "104.16.132.229";
  const strategy = readConfiguredSniMode(snapshot);

  const cfgCdnSources = (
    snapshot.config?.probe as { cdnSources?: Record<string, string> } | undefined
  )?.cdnSources;
  const savedActiveFeedUrl = cfgCdnSources?.[activeProvider.id] ?? "";

  useEffect(() => {
    setFeedUrlDraft(savedActiveFeedUrl);
    setFeedUrlError("");
  }, [activeProvider.id, savedActiveFeedUrl]);

  const handleAddIp = async () => {
    const clean = newIp.trim();
    if (!clean) return;
    const valid = isCustomProvider
      ? isRoutablePublicIPOrCIDR(clean)
      : isRoutablePublicIP(clean);
    if (!valid) {
      setIpError(
        isCustomProvider ? t("proxy.customIpOrCidrInvalid") : t("proxy.edgeIpInvalid"),
      );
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

  const handleAddCustomProvider = async () => {
    const pid = customProviderId.trim().toLowerCase();
    if (!isValidCustomCdnProviderId(pid)) {
      setCustomProviderError(t("proxy.customProviderIdInvalid"));
      return;
    }
    const url = customProviderSource.trim();
    if (url && !/^https:\/\/\S+$/i.test(url)) {
      setCustomProviderError(t("proxy.customProviderSourceInvalid"));
      return;
    }
    setCustomProviderError("");
    const ok = await run("custom-provider", async () => {
      if (url && onUpdateProviderSource) {
        await onUpdateProviderSource(pid, url);
      } else {
        await onUpdateProviderIps(pid, []);
      }
    });
    if (ok) {
      setSelectedProviderId(pid);
      setCustomProviderId("");
      setCustomProviderSource("");
      setShowAddCustomProvider(false);
    }
  };

  const handleSaveFeedUrl = async () => {
    if (!onUpdateProviderSource) return;
    const url = feedUrlDraft.trim();
    if (url && !/^https:\/\/\S+$/i.test(url)) {
      setFeedUrlError(t("proxy.customProviderSourceInvalid"));
      return;
    }
    setFeedUrlError("");
    await run("feed-url", () => onUpdateProviderSource(activeProvider.id, url));
  };

  const handleSaveForwardOptions = async () => {
    if (!onSaveForwardOptions) return;
    const rawFwd = forwardListenDraft.trim();
    const normFwd = rawFwd.toLowerCase() === "off" ? "" : rawFwd;
    if (normFwd && !isValidLoopbackListen(normFwd)) {
      setForwardError(t("proxy.forwardListenInvalid"));
      return;
    }
    if (
      normFwd &&
      (doLoopbackListenAddrsCollide(normFwd, snapshot.proxy.listen) ||
        doLoopbackListenAddrsCollide(normFwd, snapshot.proxy.httpListen))
    ) {
      setForwardError(t("proxy.forwardListenCollision"));
      return;
    }
    const reserved = [
      extractListenPort(snapshot.proxy.listen),
      extractListenPort(snapshot.proxy.httpListen),
      extractListenPort(normFwd),
    ].filter((p): p is number => typeof p === "number");
    const parsedExtra = parseProxyExtraPorts(extraPortsDraft, reserved);
    if (!parsedExtra.ok) {
      setForwardError(t(parsedExtra.errorKey));
      return;
    }
    setForwardError("");
    const ok = await run("forward-opts", () =>
      onSaveForwardOptions({
        proxyForwardListen: normFwd,
        proxyExtraPorts: parsedExtra.ports,
        proxyBlockQuic: blockQuicDraft,
      }),
    );
    if (ok) {
      setForwardDirty(false);
    }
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
  const isEch = strategy === "ech";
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
  const caBundlePath = snapshot.ca.bundlePath?.trim() || "";
  const isWinRuntime = isWindowsCaRuntime(caCertPath, snapshot.info?.os);
  const caRuntimeHints = useMemo(
    () => buildCaRuntimeHints(caCertPath, isWinRuntime, caBundlePath || undefined),
    [caBundlePath, caCertPath, isWinRuntime],
  );
  const dockerMountPath = caBundlePath || caCertPath;
  const dockerCaHint = `docker run -v "${dockerMountPath}:/etc/ssl/certs/networkhelper-ca.crt:ro" -e SSL_CERT_FILE=/etc/ssl/certs/networkhelper-ca.crt <image>`;
  const activeForwardAddr = snapshot.proxy.forwardListen?.trim() || savedForwardListen;
  const totalCustomEdgeIps = useMemo(
    () => providers.reduce((acc, p) => acc + (p.customIps?.length ?? 0), 0),
    [providers],
  );
  const devToolDisplayName: Record<DevToolCAId, string> = {
    node: "Node.js",
    python: "Python",
    cargo: "Cargo",
  };
  const configuredDevToolsCount =
    (gitCaStatus?.configured ? 1 : 0) +
    (devtoolsCaStatus?.tools.filter((item) => item.configured).length ?? 0) +
    (snapshot.ca.firefoxPolicyInstalled ? 1 : 0);
  const forwardEnvSnippet = activeForwardAddr
    ? isWinRuntime
      ? `$env:HTTP_PROXY = "http://${activeForwardAddr}"; $env:HTTPS_PROXY = "http://${activeForwardAddr}"; $env:ALL_PROXY = "socks5h://${activeForwardAddr}"`
      : `export HTTP_PROXY="http://${activeForwardAddr}" HTTPS_PROXY="http://${activeForwardAddr}" ALL_PROXY="socks5h://${activeForwardAddr}"`
    : "";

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

      {snapshot.proxy.forwardListenError && (
        <Card
          role="alert"
          className="nh-banner px-4 py-3 flex items-start gap-2.5 bg-[var(--warn-soft)] text-[var(--warn)] text-[12.5px] select-text"
        >
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <span className="leading-snug break-words">
            {t("proxy.forwardListenErrorBanner", { error: snapshot.proxy.forwardListenError })}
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
                value: "ech",
                label: t("proxy.strategyEch"),
                title: t("proxy.strategyEchTitle"),
              },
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
          <div className="px-5 py-2 border-b border-[var(--divider)] bg-[var(--surface-subtle)] text-[var(--primary-text)] text-[11.5px] flex items-center gap-1.5 select-text">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{t("proxy.passthroughBanner")}</span>
          </div>
        )}

        {isEch && (
          <div className="px-5 py-2 border-b border-[var(--divider)] bg-[var(--surface-subtle)] text-[var(--primary-text)] text-[11.5px] flex items-center gap-1.5 select-text">
            <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
            <span className="truncate">{t("proxy.echBanner")}</span>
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
                <span>{t("proxy.certRuntimeHintsToggle")}</span>
                {configuredDevToolsCount > 0 && (
                  <Badge tone="success" className="ml-1">
                    {t("proxy.caToolsSummary", { count: configuredDevToolsCount })}
                  </Badge>
                )}
              </button>
              {showCaHints && (
                <div className="mt-2.5 space-y-2.5">
                  {/* Unified Dev Tools CA Trust Grid (Git, Node.js, Python, Cargo) */}
                  {(onFetchGitCaStatus ||
                    onApplyGitCaTrust ||
                    onFetchDevtoolsCaStatus ||
                    onApplyDevtoolCa) && (
                    <div className="p-2.5 rounded-md bg-[var(--bg)] border border-[var(--divider)] space-y-2">
                      <div>
                        <div className="text-[11.5px] font-semibold text-[var(--text)]">
                          {t("proxy.devToolsCaTitle")}
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)]">
                          {t("proxy.devToolsCaDesc")}
                        </p>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {/* Git */}
                        {(onFetchGitCaStatus || onApplyGitCaTrust || onRemoveGitCaTrust) && (
                          <div className="p-2 rounded-md bg-[var(--surface-subtle)] border border-[var(--divider)] flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-[11.5px] font-semibold text-[var(--text)]">
                                  {t("proxy.gitCaTitle")}
                                </span>
                                {loadingGitCa ? null : gitCaStatus && !gitCaStatus.gitAvailable ? (
                                  <Badge tone="neutral">{t("proxy.gitCaUnavailable")}</Badge>
                                ) : gitCaStatus?.configured ? (
                                  <Badge tone="success" dot>
                                    {gitCaStatus.mode === "schannel"
                                      ? t("proxy.gitCaConfiguredSchannel")
                                      : t("proxy.gitCaConfiguredBundle")}
                                  </Badge>
                                ) : (
                                  <Badge tone="neutral">{t("proxy.gitCaNotConfigured")}</Badge>
                                )}
                              </div>
                              <div className="font-mono text-[10px] text-[var(--muted)] truncate mt-0.5">
                                http.sslBackend / sslCAInfo
                              </div>
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              {gitCaStatus?.managedByNetworkHelper && onRemoveGitCaTrust ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  aria-label={`${t("proxy.gitCaRemoveBtn")} ${t("proxy.gitCaTitle")}`}
                                  loading={isBusy("git-ca")}
                                  onClick={() =>
                                    void run("git-ca", async () => {
                                      const next = await onRemoveGitCaTrust();
                                      if (next) setGitCaStatus(next);
                                    })
                                  }
                                >
                                  {t("proxy.gitCaRemoveBtn")}
                                </Button>
                              ) : (
                                onApplyGitCaTrust && (
                                  <Button
                                    variant="primary"
                                    size="sm"
                                    aria-label={`${t("proxy.gitCaApplyBtn")} ${t("proxy.gitCaTitle")}`}
                                    loading={isBusy("git-ca")}
                                    disabled={Boolean(gitCaStatus && !gitCaStatus.gitAvailable)}
                                    onClick={() =>
                                      void run("git-ca", async () => {
                                        const next = await onApplyGitCaTrust();
                                        if (next) setGitCaStatus(next);
                                      })
                                    }
                                  >
                                    {t("proxy.gitCaApplyBtn")}
                                  </Button>
                                )
                              )}
                            </div>
                          </div>
                        )}

                        {/* Node.js, Python, Cargo */}
                        {(["node", "python", "cargo"] as const).map((toolId) => {
                          const item = devtoolsCaStatus?.tools.find((x) => x.tool === toolId);
                          const label = devToolDisplayName[toolId];
                          const envLabel =
                            item?.envVars?.join(" · ") ||
                            (toolId === "node"
                              ? "NODE_EXTRA_CA_CERTS"
                              : toolId === "python"
                                ? "REQUESTS_CA_BUNDLE · SSL_CERT_FILE"
                                : "CARGO_HTTP_CAINFO");
                          return (
                            <div
                              key={toolId}
                              className="p-2 rounded-md bg-[var(--surface-subtle)] border border-[var(--divider)] flex items-center justify-between gap-2"
                            >
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="text-[11.5px] font-semibold text-[var(--text)]">
                                    {label}
                                  </span>
                                  {loadingDevtoolsCa ? null : item?.managedByNetworkHelper ? (
                                    <Badge tone="success" dot>
                                      {t("proxy.devToolConfigured")}
                                    </Badge>
                                  ) : item?.customPreserved ? (
                                    <Badge tone="warn">{t("proxy.devToolCustom")}</Badge>
                                  ) : (
                                    <Badge tone="neutral">
                                      {t("proxy.devToolNotConfigured")}
                                    </Badge>
                                  )}
                                </div>
                                <div
                                  title={item?.currentValue || envLabel}
                                  className="font-mono text-[10px] text-[var(--muted)] truncate mt-0.5"
                                >
                                  {envLabel}
                                </div>
                              </div>
                              <div className="flex items-center gap-1 shrink-0">
                                {item?.managedByNetworkHelper && onRemoveDevtoolCa ? (
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    aria-label={`${t("proxy.devToolRemoveBtn")} ${label}`}
                                    loading={isBusy(`devtool-${toolId}`)}
                                    onClick={() =>
                                      void run(`devtool-${toolId}`, async () => {
                                        const next = await onRemoveDevtoolCa(toolId);
                                        if (next) {
                                          setDevtoolsCaStatus(next);
                                          setDevtoolsRestartHint(true);
                                        }
                                      })
                                    }
                                  >
                                    {t("proxy.devToolRemoveBtn")}
                                  </Button>
                                ) : (
                                  onApplyDevtoolCa && (
                                    <Button
                                      variant="primary"
                                      size="sm"
                                      aria-label={`${t("proxy.devToolConfigureBtn")} ${label}`}
                                      loading={isBusy(`devtool-${toolId}`)}
                                      onClick={() =>
                                        void run(`devtool-${toolId}`, async () => {
                                          const next = await onApplyDevtoolCa(toolId);
                                          if (next) {
                                            setDevtoolsCaStatus(next);
                                            setDevtoolsRestartHint(true);
                                          }
                                        })
                                      }
                                    >
                                      {t("proxy.devToolConfigureBtn")}
                                    </Button>
                                  )
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      {gitCaStatus?.sslCAInfo && !gitCaStatus.managedByNetworkHelper && (
                        <p className="text-[11px] text-[var(--warn)] break-all">
                          {t("proxy.gitCaCustomPreserved", { path: gitCaStatus.sslCAInfo })}
                        </p>
                      )}
                      {devtoolsRestartHint && (
                        <p className="text-[11px] text-[var(--primary-text)] font-medium">
                          {t("proxy.devToolRestartHint")}
                        </p>
                      )}
                    </div>
                  )}

                  {(onFetchFirefoxPolicy || onApplyFirefoxPolicy || onRemoveFirefoxPolicy) && (
                    <div className="p-2.5 rounded-md bg-[var(--bg)] border border-[var(--divider)] space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[11.5px] font-semibold text-[var(--text)]">
                            {t("proxy.firefoxPolicyTitle")}
                          </span>
                          <Badge
                            tone={snapshot.ca.firefoxPolicyInstalled ? "success" : "neutral"}
                            dot={Boolean(snapshot.ca.firefoxPolicyInstalled)}
                          >
                            {snapshot.ca.firefoxPolicyInstalled
                              ? t("proxy.firefoxPolicyInstalled")
                              : t("proxy.firefoxPolicyNotInstalled")}
                          </Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {onApplyFirefoxPolicy && !snapshot.ca.firefoxPolicyInstalled && (
                            <Button
                              variant="primary"
                              size="sm"
                              loading={isBusy("firefox-policy")}
                              onClick={() =>
                                void run("firefox-policy", async () => {
                                  const res = await onApplyFirefoxPolicy();
                                  if (res?.restartRequired || res?.applied) {
                                    setFirefoxRestartHint(true);
                                  }
                                })
                              }
                            >
                              {t("proxy.firefoxPolicyInstallBtn")}
                            </Button>
                          )}
                          {onRemoveFirefoxPolicy && snapshot.ca.firefoxPolicyInstalled && (
                            <Button
                              variant="secondary"
                              size="sm"
                              loading={isBusy("firefox-policy")}
                              onClick={() =>
                                void run("firefox-policy", async () => {
                                  const res = await onRemoveFirefoxPolicy();
                                  if (res?.restartRequired || res?.removed) {
                                    setFirefoxRestartHint(true);
                                  }
                                })
                              }
                            >
                              {t("proxy.firefoxPolicyRemoveBtn")}
                            </Button>
                          )}
                          {firefoxPolicy?.policyJson && (
                            <CopyButton
                              text={firefoxPolicy.policyJson}
                              label={t("common.copy")}
                              copiedLabel={t("common.copied")}
                            />
                          )}
                        </div>
                      </div>
                      <p className="text-[11px] text-[var(--text-secondary)]">
                        {t("proxy.firefoxPolicyDesc")}
                      </p>
                      {snapshot.ca.firefoxPolicyPath && (
                        <div className="font-mono text-[10.5px] text-[var(--muted)] truncate">
                          {snapshot.ca.firefoxPolicyPath}
                        </div>
                      )}
                      {firefoxRestartHint && (
                        <p className="text-[11px] text-[var(--primary-text)] font-medium">
                          {t("proxy.firefoxPolicyRestartHint")}
                        </p>
                      )}
                      {loadingFirefoxPolicy ? (
                        <p className="text-[11px] text-[var(--muted)]">
                          {t("proxy.firefoxPolicyLoading")}
                        </p>
                      ) : firefoxPolicy ? (
                        <pre className="p-2 rounded bg-[var(--surface-subtle)] border border-[var(--divider)] font-mono text-[10.5px] text-[var(--text)] overflow-x-auto">
                          {firefoxPolicy.policyJson}
                        </pre>
                      ) : null}
                    </div>
                  )}

                  {/* Manual Env Snippets */}
                  <div className="space-y-1.5">
                    <p className="text-[11px] text-[var(--muted)]">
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
                    <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md bg-[var(--bg)] border border-[var(--divider)]">
                      <div className="min-w-0">
                        <div className="text-[10.5px] text-[var(--muted)]">Docker</div>
                        <div className="font-mono text-[11px] text-[var(--text)] truncate">
                          {dockerCaHint}
                        </div>
                      </div>
                      <CopyButton
                        text={dockerCaHint}
                        label={t("common.copy")}
                        copiedLabel={t("common.copied")}
                      />
                    </div>
                  </div>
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

      {/* Collapsible Forward HTTP/SOCKS5 Proxy, Extra Loopback Ports & QUIC Blocking */}
      {onSaveForwardOptions && (
        <Card className="overflow-hidden">
          <button
            type="button"
            aria-expanded={forwardOpen}
            onClick={() => setForwardOpen((v) => !v)}
            className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
          >
            <div className="min-w-0">
              <div className="text-[13.5px] font-semibold text-[var(--text)]">
                {t("proxy.forwardSectionTitle")}
              </div>
              <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
                {t("proxy.forwardSectionDesc")}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {activeForwardAddr ? (
                  <Badge tone="primary" dot className="font-mono">
                    {activeForwardAddr}
                  </Badge>
                ) : null}
                {savedExtraPorts.length > 0 && (
                  <Badge tone="neutral" className="tabular-nums">
                    {t("proxy.forwardSummaryExtraPorts", { count: savedExtraPorts.length })}
                  </Badge>
                )}
                {savedBlockQuic && (
                  <Badge tone="neutral">{t("proxy.forwardSummaryQuicBlocked")}</Badge>
                )}
                {!activeForwardAddr && savedExtraPorts.length === 0 && !savedBlockQuic && (
                  <Badge tone="neutral">{t("proxy.forwardSummaryOff")}</Badge>
                )}
              </div>
              {forwardOpen ? (
                <ChevronDown className="w-4 h-4 text-[var(--muted)] shrink-0" />
              ) : (
                <ChevronRight className="w-4 h-4 text-[var(--muted)] shrink-0" />
              )}
            </div>
          </button>

          {forwardOpen && (
            <div className="p-5 border-t border-[var(--divider)] space-y-3.5">
              {(snapshot.proxy.forwardConns > 0 || (snapshot.proxy.quicBlockedCount ?? 0) > 0) && (
                <div className="flex flex-wrap items-center gap-1.5">
                  {snapshot.proxy.forwardConns > 0 && (
                    <Badge tone="primary" className="tabular-nums">
                      {t("proxy.forwardConns", { count: snapshot.proxy.forwardConns })}
                    </Badge>
                  )}
                  {(snapshot.proxy.quicBlockedCount ?? 0) > 0 && (
                    <Badge tone="neutral" className="tabular-nums">
                      {t("proxy.quicBlockedCount", {
                        count: snapshot.proxy.quicBlockedCount ?? 0,
                      })}
                    </Badge>
                  )}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-[12px] text-[var(--text-secondary)]">
                <label className="block space-y-1">
                  <span>{t("proxy.forwardListenLabel")}</span>
                  <input
                    aria-label={t("proxy.forwardListenLabel")}
                    value={forwardListenDraft}
                    onChange={(e) => {
                      setForwardListenDraft(e.target.value);
                      setForwardDirty(true);
                      if (forwardError) setForwardError("");
                    }}
                    placeholder={t("proxy.forwardListenPlaceholder")}
                    className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                  />
                </label>
                <label className="block space-y-1">
                  <span>{t("proxy.extraPortsLabel")}</span>
                  <input
                    aria-label={t("proxy.extraPortsLabel")}
                    value={extraPortsDraft}
                    onChange={(e) => {
                      setExtraPortsDraft(e.target.value);
                      setForwardDirty(true);
                      if (forwardError) setForwardError("");
                    }}
                    placeholder={t("proxy.extraPortsPlaceholder")}
                    className="w-full px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                  />
                </label>
              </div>

              <div className="flex items-center justify-between gap-3 pt-1">
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-[var(--text)]">
                    {t("proxy.blockQuicTitle")}
                  </div>
                  <div className="text-[11.5px] text-[var(--text-secondary)]">
                    {t("proxy.blockQuicDesc")}
                  </div>
                </div>
                <Switch
                  checked={blockQuicDraft}
                  label={t("proxy.blockQuicTitle")}
                  onChange={(v) => {
                    setBlockQuicDraft(v);
                    setForwardDirty(true);
                    if (forwardError) setForwardError("");
                  }}
                />
              </div>

              {forwardEnvSnippet && (
                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[var(--surface-subtle)] border border-[var(--divider)]">
                  <div className="min-w-0">
                    <div className="text-[10.5px] text-[var(--muted)]">
                      {t("proxy.forwardSnippetLabel")}
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text)] truncate select-text">
                      {forwardEnvSnippet}
                    </div>
                  </div>
                  <CopyButton
                    text={forwardEnvSnippet}
                    label={t("common.copy")}
                    copiedLabel={t("common.copied")}
                  />
                </div>
              )}

              {forwardError && (
                <div
                  role="alert"
                  className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span>{forwardError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--divider)]">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!forwardDirty}
                  loading={isBusy("forward-opts")}
                  onClick={() => void handleSaveForwardOptions()}
                >
                  {t("common.save")}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}

      {/* Collapsible Multi-Provider CDN Edge IPs */}
      <Card className="overflow-hidden">
        <button
          type="button"
          aria-expanded={cdnOpen}
          onClick={() => setCdnOpen((v) => !v)}
          className="w-full px-5 py-3.5 flex items-center justify-between gap-3 text-left hover:bg-[var(--surface-hover)] transition-colors cursor-pointer"
        >
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold text-[var(--text)]">
              {t("proxy.edgeIpsTitle")}
            </div>
            <div className="text-[12px] text-[var(--text-secondary)] mt-0.5">
              {t("proxy.edgeIpsDesc")}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Badge tone="neutral" className="tabular-nums">
              {t("proxy.cdnSummaryBadge", {
                providers: providers.length,
                custom: totalCustomEdgeIps,
              })}
            </Badge>
            {cdnOpen ? (
              <ChevronDown className="w-4 h-4 text-[var(--muted)] shrink-0" />
            ) : (
              <ChevronRight className="w-4 h-4 text-[var(--muted)] shrink-0" />
            )}
          </div>
        </button>

        {cdnOpen && (
          <div className="p-5 border-t border-[var(--divider)] space-y-4">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                icon={<Plus className="w-3.5 h-3.5" />}
                onClick={() => {
                  setShowAddCustomProvider((v) => !v);
                  setCustomProviderError("");
                }}
              >
                {t("proxy.addCustomProvider")}
              </Button>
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

        {showAddCustomProvider && (
          <div className="p-3 rounded-lg bg-[var(--surface-subtle)] border border-[var(--divider)] space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                aria-label={t("proxy.customProviderIdPlaceholder")}
                value={customProviderId}
                onChange={(e) => {
                  setCustomProviderId(e.target.value);
                  if (customProviderError) setCustomProviderError("");
                }}
                placeholder={t("proxy.customProviderIdPlaceholder")}
                className="px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
              />
              <input
                aria-label={t("proxy.customProviderSourceLabel")}
                value={customProviderSource}
                onChange={(e) => {
                  setCustomProviderSource(e.target.value);
                  if (customProviderError) setCustomProviderError("");
                }}
                placeholder={t("proxy.customProviderSourcePlaceholder")}
                className="px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
              />
            </div>
            {customProviderError && (
              <p role="alert" className="text-[12px] text-[var(--danger)]">
                {customProviderError}
              </p>
            )}
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowAddCustomProvider(false);
                  setCustomProviderError("");
                }}
              >
                {t("common.cancel")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={isBusy("custom-provider")}
                disabled={!customProviderId.trim()}
                onClick={() => void handleAddCustomProvider()}
              >
                {t("proxy.addCustomProvider")}
              </Button>
            </div>
          </div>
        )}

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

          {onUpdateProviderSource && (
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <input
                  aria-label={t("proxy.customProviderSourceLabel")}
                  value={feedUrlDraft}
                  onChange={(e) => {
                    setFeedUrlDraft(e.target.value);
                    if (feedUrlError) setFeedUrlError("");
                  }}
                  placeholder={t("proxy.customProviderSourcePlaceholder")}
                  className="flex-1 px-2.5 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[11.5px] text-[var(--text)] placeholder:text-[var(--muted)]"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  loading={isBusy("feed-url")}
                  disabled={feedUrlDraft.trim() === savedActiveFeedUrl}
                  onClick={() => void handleSaveFeedUrl()}
                >
                  {t("proxy.saveFeedUrl")}
                </Button>
              </div>
              {feedUrlError && (
                <p role="alert" className="text-[12px] text-[var(--danger)]">
                  {feedUrlError}
                </p>
              )}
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
                placeholder={
                  isCustomProvider
                    ? t("proxy.edgeIpsPlaceholderCustom")
                    : t("proxy.edgeIpsPlaceholder", { sample: sampleIp })
                }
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
          </div>
        )}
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
