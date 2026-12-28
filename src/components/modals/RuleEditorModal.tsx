import { useEffect, useId, useState, type ClipboardEvent } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type {
  CdnProviderId,
  ProxySniMode,
  Rule,
  RuleModeOverride,
  RulePreferFamily,
} from "../../types/api";
import { useI18n } from "../../i18n";
import { Button, Dialog, Switch } from "../ui";
import {
  extractHostname,
  splitDomainInput,
  isValidExactRuleDomain,
  isValidRuleDomain,
} from "../../utils/validation";

interface RuleEditorModalProps {
  open: boolean;
  initialRule: Rule | null;
  existingIds?: string[];
  existingGroups?: string[];
  availableCdnProviders?: { id: string; name: string }[];
  onClose: () => void;
  onSave: (rule: Rule, isEdit: boolean) => Promise<void>;
}

function parseList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseDomainList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of splitDomainInput(raw)) {
    const normalized = extractHostname(token);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

export function RuleEditorModal({
  open,
  initialRule,
  existingIds = [],
  existingGroups = [],
  availableCdnProviders = [],
  onClose,
  onSave,
}: RuleEditorModalProps) {
  const { t } = useI18n();
  const groupListId = useId();
  const isEdit = Boolean(initialRule);

  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const [group, setGroup] = useState("Custom");
  const [domainsText, setDomainsText] = useState("");
  const [staticIpsText, setStaticIpsText] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [port, setPort] = useState("");
  const [probeUrl, setProbeUrl] = useState("");
  const [resolveDomainsText, setResolveDomainsText] = useState("");
  const [mode, setMode] = useState<RuleModeOverride | "">("");
  const [sniMode, setSniMode] = useState<ProxySniMode | "">("");
  const [cdnProvider, setCdnProvider] = useState<CdnProviderId | "">("");
  const [preferFamily, setPreferFamily] = useState<RulePreferFamily | "">("");
  const [tlsCheckMode, setTlsCheckMode] = useState<"inherit" | "on" | "off">("inherit");
  const [customSni, setCustomSni] = useState("");
  const [excludeDomainsText, setExcludeDomainsText] = useState("");
  const [note, setNote] = useState("");
  const [forceCloudflare, setForceCloudflare] = useState(false);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    if (initialRule) {
      setId(initialRule.id);
      setName(initialRule.name);
      setGroup(initialRule.group || "Custom");
      setDomainsText((initialRule.domains || []).join("\n"));
      setStaticIpsText((initialRule.staticIPs || []).join(", "));
      setPort(initialRule.port ? String(initialRule.port) : "");
      setProbeUrl(initialRule.probeUrl || "");
      setResolveDomainsText((initialRule.resolveDomains || []).join(", "));
      setMode(initialRule.mode || "");
      setSniMode(initialRule.sniMode || "");
      setCdnProvider(initialRule.cdnProvider || "");
      setPreferFamily(initialRule.preferFamily || "");
      setTlsCheckMode(
        typeof initialRule.tlsCheck === "boolean"
          ? initialRule.tlsCheck
            ? "on"
            : "off"
          : "inherit",
      );
      setCustomSni(initialRule.customSni || "");
      setExcludeDomainsText((initialRule.excludeDomains || []).join("\n"));
      setNote(initialRule.note || "");
      setForceCloudflare(Boolean(initialRule.forceCloudflare));
      setShowAdvanced(
        Boolean(
          initialRule.port ||
            initialRule.probeUrl ||
            initialRule.resolveDomains?.length ||
            initialRule.mode ||
            initialRule.sniMode ||
            initialRule.cdnProvider ||
            initialRule.preferFamily ||
            typeof initialRule.tlsCheck === "boolean" ||
            initialRule.customSni ||
            initialRule.excludeDomains?.length ||
            initialRule.note ||
            initialRule.forceCloudflare,
        ),
      );
    } else {
      setId("");
      setName("");
      setGroup("Custom");
      setDomainsText("");
      setStaticIpsText("");
      setPort("");
      setProbeUrl("");
      setResolveDomainsText("");
      setMode("");
      setSniMode("");
      setCdnProvider("");
      setPreferFamily("");
      setTlsCheckMode("inherit");
      setCustomSni("");
      setExcludeDomainsText("");
      setNote("");
      setForceCloudflare(false);
      setShowAdvanced(false);
    }
  }, [open, initialRule]);

  const handleDomainsPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = e.clipboardData?.getData("text") ?? "";
    if (!pasted || (!pasted.includes("://") && !pasted.includes("/"))) return;
    const tokens = splitDomainInput(pasted, true);
    if (tokens.length === 0) return;
    const extracted = tokens.map((tok) =>
      !/^re:/i.test(tok) && (tok.includes("://") || tok.includes("/"))
        ? extractHostname(tok)
        : tok,
    );
    if (extracted.every((item, idx) => item === tokens[idx])) return;
    e.preventDefault();
    const target = e.currentTarget;
    const start = target.selectionStart ?? domainsText.length;
    const end = target.selectionEnd ?? domainsText.length;
    const insertion = extracted.join("\n");
    setDomainsText(domainsText.slice(0, start) + insertion + domainsText.slice(end));
  };

  const handleSubmit = async () => {
    const cleanId = id.trim();
    const cleanName = name.trim();
    const cleanDomains = parseDomainList(domainsText);
    if (group.trim() === "*") {
      setError(t("rules.reservedGroup"));
      return;
    }
    if (!cleanId || !cleanName || cleanDomains.length === 0) {
      setError(t("rules.invalidRequired"));
      return;
    }
    if (
      !isEdit &&
      existingIds.some((eid) => eid.trim().toLowerCase() === cleanId.toLowerCase())
    ) {
      setError(t("rules.duplicateId"));
      return;
    }

    for (const dom of cleanDomains) {
      if (!isValidRuleDomain(dom)) {
        setError(t("rules.invalidDomain", { domain: dom }));
        return;
      }
    }

    const cleanResolveDomains = parseDomainList(resolveDomainsText);
    for (const dom of cleanResolveDomains) {
      if (!isValidExactRuleDomain(dom)) {
        setError(t("rules.invalidExactDomain", { domain: dom }));
        return;
      }
    }

    const cleanExcludeDomains = parseDomainList(excludeDomainsText);
    for (const dom of cleanExcludeDomains) {
      if (!isValidRuleDomain(dom)) {
        setError(t("rules.invalidDomain", { domain: dom }));
        return;
      }
    }

    const rawCustomSni = customSni.trim();
    const cleanCustomSni = rawCustomSni ? extractHostname(rawCustomSni) : "";
    if (cleanCustomSni && !isValidExactRuleDomain(cleanCustomSni)) {
      setError(t("rules.invalidExactDomain", { domain: cleanCustomSni }));
      return;
    }

    const rawPort = port.trim();
    let parsedPort: number | undefined;
    if (rawPort) {
      if (!/^\d+$/.test(rawPort)) {
        setError(t("rules.invalidPort"));
        return;
      }
      const n = Number(rawPort);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        setError(t("rules.invalidPort"));
        return;
      }
      parsedPort = n;
    }
    const rule: Rule = {
      id: cleanId,
      name: cleanName,
      group: group.trim() || "Custom",
      enabled: initialRule ? initialRule.enabled : true,
      domains: cleanDomains,
      staticIPs: parseList(staticIpsText),
      resolveDomains: cleanResolveDomains,
      port: parsedPort,
      probeUrl: probeUrl.trim() || undefined,
      mode: mode || undefined,
      sniMode: sniMode || undefined,
      cdnProvider: cdnProvider || undefined,
      preferFamily: preferFamily || undefined,
      tlsCheck: tlsCheckMode === "on" ? true : tlsCheckMode === "off" ? false : undefined,
      customSni: cleanCustomSni || undefined,
      excludeDomains: cleanExcludeDomains,
      note: note.trim() || undefined,
      forceCloudflare,
      builtin: initialRule?.builtin,
      subscriptionId: initialRule?.subscriptionId,
    };

    setSaving(true);
    setError("");
    try {
      await onSave(rule, isEdit);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const inputClass =
    "w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[13px] text-[var(--text)] placeholder:text-[var(--muted)]";

  return (
    <Dialog
      open={open}
      onClose={saving ? () => {} : onClose}
      disableClose={saving}
      closeLabel={t("common.close")}
      title={isEdit ? t("rules.editorTitleEdit") : t("rules.editorTitleNew")}
      maxWidthClass="max-w-[500px]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void handleSubmit()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="space-y-3.5">
        {error && (
          <div
            role="alert"
            className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] select-text"
          >
            {error}
          </div>
        )}

        <div className="grid grid-cols-2 gap-3">
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">
              {t("rules.fieldId")}
            </span>
            <input
              value={id}
              onChange={(e) => setId(e.target.value)}
              disabled={isEdit}
              placeholder="my-service"
              className={`${inputClass} font-mono disabled:opacity-60`}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">
              {t("rules.fieldGroup")}
            </span>
            <input
              list={groupListId}
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              placeholder="Custom"
              className={inputClass}
            />
            <datalist id={groupListId}>
              {Array.from(new Set(["Custom", ...existingGroups])).map((grp) => (
                <option key={grp} value={grp} />
              ))}
            </datalist>
          </label>
        </div>

        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
            {t("rules.fieldName")}
          </span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="My Service"
            className={inputClass}
          />
        </label>

        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
            {t("rules.fieldDomains")}
          </span>
          <textarea
            rows={3}
            value={domainsText}
            onChange={(e) => setDomainsText(e.target.value)}
            onPaste={handleDomainsPaste}
            placeholder={"example.com\n*.example.com\ncdn-*.example.com\nre:^edge-[0-9]+\\.example\\.com$"}
            className={`${inputClass} font-mono resize-y`}
          />
          <span className="block text-[11px] text-[var(--muted)]">
            {t("rules.fieldDomainsHint")}
          </span>
        </label>

        <label className="block space-y-1">
          <span className="text-[12px] font-medium text-[var(--text-secondary)]">
            {t("rules.fieldStaticIps")}
          </span>
          <input
            value={staticIpsText}
            onChange={(e) => setStaticIpsText(e.target.value)}
            placeholder="104.16.132.229"
            className={`${inputClass} font-mono`}
          />
        </label>

        <div className="pt-1">
          <button
            type="button"
            aria-expanded={showAdvanced}
            onClick={() => setShowAdvanced((v) => !v)}
            className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
          >
            {showAdvanced ? (
              <ChevronDown className="w-3.5 h-3.5" />
            ) : (
              <ChevronRight className="w-3.5 h-3.5" />
            )}
            {t("rules.advancedToggle")}
          </button>

          {showAdvanced && (
            <div className="mt-3 pt-3 border-t border-[var(--divider)] space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldModeOverride")}
                  </span>
                  <select
                    aria-label={t("rules.fieldModeOverride")}
                    value={mode}
                    onChange={(e) => setMode(e.target.value as RuleModeOverride | "")}
                    className={`${inputClass} cursor-pointer`}
                  >
                    <option value="">{t("rules.optionInherit")}</option>
                    <option value="hosts_optimize">{t("home.modeHosts")}</option>
                    <option value="sni_guard">{t("home.modeSni")}</option>
                    <option value="combined">{t("home.modeBoth")}</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldSniModeOverride")}
                  </span>
                  <select
                    aria-label={t("rules.fieldSniModeOverride")}
                    value={sniMode}
                    onChange={(e) => setSniMode(e.target.value as ProxySniMode | "")}
                    className={`${inputClass} cursor-pointer`}
                  >
                    <option value="">{t("rules.optionInherit")}</option>
                    <option value="auto">{t("proxy.strategyAuto")}</option>
                    <option value="ech">{t("proxy.strategyEch")}</option>
                    <option value="passthrough">{t("proxy.strategyPassthrough")}</option>
                    <option value="fragment">{t("proxy.strategyFragment")}</option>
                    <option value="random">{t("proxy.strategyRandom")}</option>
                    <option value="empty">{t("proxy.strategyEmpty")}</option>
                    <option value="real">{t("proxy.strategyReal")}</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldCdnProvider")}
                  </span>
                  <select
                    aria-label={t("rules.fieldCdnProvider")}
                    value={cdnProvider}
                    onChange={(e) => setCdnProvider(e.target.value as CdnProviderId | "")}
                    className={`${inputClass} cursor-pointer`}
                  >
                    <option value="">{t("rules.optionAutoDetect")}</option>
                    <option value="cloudflare">Cloudflare</option>
                    <option value="fastly">Fastly</option>
                    <option value="cloudfront">CloudFront</option>
                    <option value="akamai">Akamai</option>
                    <option value="gcore">Gcore</option>
                    <option value="bunny">Bunny CDN</option>
                    <option value="google-gfe">Google GFE</option>
                    <option value="azure-frontdoor">Azure Front Door</option>
                    {availableCdnProviders
                      .filter(
                        (p) =>
                          ![
                            "cloudflare",
                            "fastly",
                            "cloudfront",
                            "akamai",
                            "gcore",
                            "bunny",
                            "google-gfe",
                            "azure-frontdoor",
                          ].includes(p.id),
                      )
                      .map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldPreferFamily")}
                  </span>
                  <select
                    aria-label={t("rules.fieldPreferFamily")}
                    value={preferFamily}
                    onChange={(e) => setPreferFamily(e.target.value as RulePreferFamily | "")}
                    className={`${inputClass} cursor-pointer`}
                  >
                    <option value="">{t("rules.optionInherit")}</option>
                    <option value="auto">{t("proxy.strategyAuto")}</option>
                    <option value="dual">{t("settings.familyDual")}</option>
                    <option value="ipv4">{t("settings.familyIpv4")}</option>
                    <option value="ipv6">{t("settings.familyIpv6")}</option>
                    <option value="ipv4_only">{t("settings.familyIpv4Only")}</option>
                    <option value="ipv6_only">{t("settings.familyIpv6Only")}</option>
                  </select>
                </label>

                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldTlsCheck")}
                  </span>
                  <select
                    aria-label={t("rules.fieldTlsCheck")}
                    value={tlsCheckMode}
                    onChange={(e) =>
                      setTlsCheckMode(e.target.value as "inherit" | "on" | "off")
                    }
                    className={`${inputClass} cursor-pointer`}
                  >
                    <option value="inherit">{t("rules.optionInherit")}</option>
                    <option value="on">{t("rules.optionForceOn")}</option>
                    <option value="off">{t("rules.optionForceOff")}</option>
                  </select>
                </label>
              </div>

              <div className="grid grid-cols-3 gap-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldPort")}
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    placeholder="443"
                    className={`${inputClass} tabular-nums`}
                  />
                </label>
                <label className="col-span-2 block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldProbeUrl")}
                  </span>
                  <input
                    value={probeUrl}
                    onChange={(e) => setProbeUrl(e.target.value)}
                    placeholder="https://example.com/"
                    className={inputClass}
                  />
                </label>
              </div>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">
                  {t("rules.fieldCustomSni")}
                </span>
                <input
                  value={customSni}
                  onChange={(e) => setCustomSni(e.target.value)}
                  placeholder="www.example.com"
                  className={`${inputClass} font-mono`}
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">
                  {t("rules.fieldExcludeDomains")}
                </span>
                <textarea
                  rows={2}
                  value={excludeDomainsText}
                  onChange={(e) => setExcludeDomainsText(e.target.value)}
                  placeholder="auth.example.com, *.internal.example.com"
                  className={`${inputClass} font-mono`}
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">
                  {t("rules.fieldResolveDomains")}
                </span>
                <input
                  value={resolveDomainsText}
                  onChange={(e) => setResolveDomainsText(e.target.value)}
                  placeholder="edge.example.com"
                  className={`${inputClass} font-mono`}
                />
              </label>

              <label className="block space-y-1">
                <span className="text-[12px] text-[var(--text-secondary)]">
                  {t("rules.fieldNote")}
                </span>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className={inputClass}
                />
              </label>

              <div className="flex items-center justify-between pt-1">
                <span className="text-[12.5px] text-[var(--text)]">
                  {t("rules.fieldForceCloudflare")}
                </span>
                <Switch
                  checked={forceCloudflare}
                  onChange={setForceCloudflare}
                  label={t("rules.fieldForceCloudflare")}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}
