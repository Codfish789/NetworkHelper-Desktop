import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { Rule } from "../../types/api";
import { useI18n } from "../../i18n";
import { Button, Dialog, Switch } from "../ui";

interface RuleEditorModalProps {
  open: boolean;
  initialRule: Rule | null;
  existingIds?: string[];
  onClose: () => void;
  onSave: (rule: Rule, isEdit: boolean) => Promise<void>;
}

function parseList(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function RuleEditorModal({
  open,
  initialRule,
  existingIds = [],
  onClose,
  onSave,
}: RuleEditorModalProps) {
  const { t } = useI18n();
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
      setNote(initialRule.note || "");
      setForceCloudflare(Boolean(initialRule.forceCloudflare));
      setShowAdvanced(
        Boolean(
          initialRule.port ||
            initialRule.probeUrl ||
            initialRule.resolveDomains?.length ||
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
      setNote("");
      setForceCloudflare(false);
      setShowAdvanced(false);
    }
  }, [open, initialRule]);

  const handleSubmit = async () => {
    const cleanId = id.trim();
    const cleanName = name.trim();
    const cleanDomains = parseList(domainsText);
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
      resolveDomains: parseList(resolveDomainsText),
      port: parsedPort,
      probeUrl: probeUrl.trim() || undefined,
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
              value={group}
              onChange={(e) => setGroup(e.target.value)}
              placeholder="Custom"
              className={inputClass}
            />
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
            placeholder={"example.com\napi.example.com"}
            className={`${inputClass} font-mono resize-y`}
          />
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
