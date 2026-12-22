import { useState } from "react";
import { AlertTriangle, ChevronDown, ChevronRight, Eye, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  CoreSnapshot,
  Subscription,
  SubscriptionPatch,
  SubscriptionPreviewResult,
} from "../../types/api";
import { useI18n } from "../../i18n";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  Dialog,
  EmptyState,
  Switch,
} from "../../components/ui";
import {
  formatShortTime,
  isValidSubscriptionInterval,
  parseStrictInteger,
  SUBSCRIPTION_MAX_INTERVAL_SEC,
} from "../../utils/validation";
import { useBusySet } from "../../state/useBusySet";

function generateUniqueSubId(name: string, existingIds: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 44) || `sub-${Date.now()}`;
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`;
    const cand = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!existingIds.has(cand)) return cand;
  }
  return `sub-${Date.now()}`;
}

interface SubscriptionsTabProps {
  snapshot: CoreSnapshot;
  onUpsertSub: (sub: Subscription) => Promise<void>;
  onEditSub?: (id: string, patch: SubscriptionPatch) => Promise<void>;
  onToggleSub: (id: string, enabled: boolean) => Promise<void>;
  onDeleteSub: (id: string, removeRules?: boolean) => Promise<void>;
  onPreviewSub: (id: string) => Promise<SubscriptionPreviewResult | undefined>;
  onSyncSub: (id: string, apply: boolean, force?: boolean) => Promise<void>;
  onSyncAll: (force?: boolean) => Promise<void>;
}

export function SubscriptionsTab({
  snapshot,
  onUpsertSub,
  onEditSub,
  onToggleSub,
  onDeleteSub,
  onPreviewSub,
  onSyncSub,
  onSyncAll,
}: SubscriptionsTabProps) {
  const { t, locale } = useI18n();
  const subs = snapshot.subscriptions ?? [];
  const { isBusy, hasBusyPrefix, runBusy } = useBusySet();

  const [formOpen, setFormOpen] = useState(false);
  const [editingSub, setEditingSub] = useState<Subscription | null>(null);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [intervalDraft, setIntervalDraft] = useState("3600");
  const [intervalError, setIntervalError] = useState("");
  const [groupPrefix, setGroupPrefix] = useState("");
  const [autoApply, setAutoApply] = useState(false);
  const [showVerify, setShowVerify] = useState(false);
  const [expectedSha256, setExpectedSha256] = useState("");
  const [ed25519PublicKey, setEd25519PublicKey] = useState("");
  const [signature, setSignature] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Subscription | null>(null);
  const [keepImportedRules, setKeepImportedRules] = useState(false);
  const [forceSync, setForceSync] = useState(false);
  const [previewResult, setPreviewResult] = useState<SubscriptionPreviewResult | null>(null);

  const openAddDialog = () => {
    setEditingSub(null);
    setName("");
    setUrl("");
    setIntervalDraft("3600");
    setIntervalError("");
    setGroupPrefix("");
    setAutoApply(false);
    setExpectedSha256("");
    setEd25519PublicKey("");
    setSignature("");
    setShowVerify(false);
    setFormOpen(true);
  };

  const openEditDialog = (sub: Subscription) => {
    setEditingSub(sub);
    setName(sub.name);
    setUrl(sub.url);
    setIntervalDraft(String(sub.updateIntervalSec ?? 0));
    setIntervalError("");
    setGroupPrefix(sub.groupPrefix ?? "");
    setAutoApply(Boolean(sub.autoApply));
    setExpectedSha256(sub.expectedSha256 ?? "");
    setEd25519PublicKey(sub.ed25519PublicKey ?? "");
    setSignature(sub.signature ?? "");
    setShowVerify(Boolean(sub.expectedSha256 || sub.ed25519PublicKey || sub.signature));
    setFormOpen(true);
  };

  const handleSaveForm = async () => {
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName || !cleanUrl) return;
    const parsedInterval = parseStrictInteger(intervalDraft);
    if (!isValidSubscriptionInterval(parsedInterval)) {
      setIntervalError(t("rules.subIntervalInvalid"));
      return;
    }
    setIntervalError("");
    const ok = await runBusy("save", async () => {
      if (editingSub && onEditSub) {
        await onEditSub(editingSub.id, {
          name: cleanName,
          url: cleanUrl,
          updateIntervalSec: parsedInterval,
          autoApply,
          groupPrefix: groupPrefix.trim(),
          expectedSha256: expectedSha256.trim(),
          ed25519PublicKey: ed25519PublicKey.trim(),
          signature: signature.trim(),
        });
      } else {
        const existingIds = new Set(subs.map((s) => s.id));
        const slug = editingSub ? editingSub.id : generateUniqueSubId(cleanName, existingIds);
        await onUpsertSub({
          ...(editingSub ?? {}),
          id: slug,
          name: cleanName,
          url: cleanUrl,
          enabled: editingSub ? editingSub.enabled : true,
          updateIntervalSec: parsedInterval,
          autoApply,
          groupPrefix: groupPrefix.trim() || undefined,
          expectedSha256: expectedSha256.trim() || undefined,
          ed25519PublicKey: ed25519PublicKey.trim() || undefined,
          signature: signature.trim() || undefined,
        });
      }
    });
    if (ok) {
      setFormOpen(false);
    }
  };

  const inputClass =
    "w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[13px] text-[var(--text)] placeholder:text-[var(--muted)]";

  const previewSigInvalid = previewResult?.signatureValid === false;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-end gap-3">
        {subs.length > 0 && (
          <>
            <label className="inline-flex items-center gap-1.5 text-[12px] text-[var(--text-secondary)] cursor-pointer">
              <Checkbox
                checked={forceSync}
                onChange={setForceSync}
                label={t("rules.subForceSync")}
              />
              <span>{t("rules.subForceSync")}</span>
            </label>
            <Button
              variant="secondary"
              size="sm"
              icon={<RefreshCw className="w-3.5 h-3.5" />}
              loading={isBusy("all")}
              onClick={() => void runBusy("all", () => onSyncAll(forceSync))}
            >
              {t("rules.syncAll")}
            </Button>
          </>
        )}
        <Button
          variant="primary"
          size="sm"
          icon={<Plus className="w-3.5 h-3.5" />}
          onClick={openAddDialog}
        >
          {t("rules.addSub")}
        </Button>
      </div>

      <Card className="overflow-hidden">
        {subs.length === 0 ? (
          <EmptyState message={t("rules.subNoItems")} />
        ) : (
          <div className="divide-y divide-[var(--divider)]">
            {subs.map((sub) => {
              const lastSyncFormatted = formatShortTime(sub.lastSuccessAt, locale);
              return (
                <div
                  key={sub.id}
                  className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 hover:bg-[var(--surface-hover)] transition-colors"
                >
                  <div className="min-w-0 flex-1 select-text">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-medium text-[var(--text)] truncate">
                        {sub.name}
                      </span>
                      <Badge tone="neutral">
                        {t("rules.subRulesCount", { count: sub.ruleCount ?? 0 })}
                      </Badge>
                      {sub.updateIntervalSec === 0 && (
                        <Badge tone="neutral">{t("rules.subManualOnly")}</Badge>
                      )}
                      {sub.lastError && <Badge tone="danger">{sub.lastError}</Badge>}
                    </div>
                    <div className="mt-0.5 text-[12px] font-mono text-[var(--text-secondary)] truncate">
                      {sub.url}
                    </div>
                    {lastSyncFormatted !== "—" && (
                      <div className="mt-0.5 text-[11px] text-[var(--muted)]">
                        {t("rules.subLastSync", {
                          time: lastSyncFormatted,
                        })}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Eye className="w-3.5 h-3.5" />}
                      loading={isBusy(`preview:${sub.id}`)}
                      onClick={() =>
                        void runBusy(`preview:${sub.id}`, async () => {
                          const res = await onPreviewSub(sub.id);
                          if (res) setPreviewResult(res);
                        })
                      }
                    >
                      {t("rules.subPreview")}
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      icon={<RefreshCw className="w-3.5 h-3.5" />}
                      loading={isBusy(`sync:${sub.id}`)}
                      onClick={() =>
                        void runBusy(`sync:${sub.id}`, () => onSyncSub(sub.id, false, forceSync))
                      }
                    >
                      {t("rules.subSync")}
                    </Button>
                    <button
                      type="button"
                      aria-label={`${t("common.edit")} ${sub.name}`}
                      onClick={() => openEditDialog(sub)}
                      className="p-1.5 rounded-md text-[var(--muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      aria-label={`${t("common.delete")} ${sub.name}`}
                      onClick={() => {
                        setKeepImportedRules(false);
                        setDeleteTarget(sub);
                      }}
                      className="p-1.5 rounded-md text-[var(--muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    <Switch
                      checked={sub.enabled}
                      label={sub.name}
                      onChange={(enabled) => void onToggleSub(sub.id, enabled)}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* Add / Edit Subscription Dialog */}
      <Dialog
        open={formOpen}
        onClose={isBusy("save") ? () => {} : () => setFormOpen(false)}
        disableClose={isBusy("save")}
        closeLabel={t("common.close")}
        title={editingSub ? t("rules.editSub") : t("rules.addSub")}
        footer={
          <>
            <Button variant="ghost" disabled={isBusy("save")} onClick={() => setFormOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={isBusy("save")}
              disabled={!name.trim() || !url.trim()}
              onClick={() => void handleSaveForm()}
            >
              {t("common.save")}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5">
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">
              {t("rules.subName")}
            </span>
            <input value={name} onChange={(e) => setName(e.target.value)} className={inputClass} />
          </label>
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">
              {t("rules.subUrl")}
            </span>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://..."
              className={`${inputClass} font-mono`}
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block space-y-1">
              <span className="text-[12px] text-[var(--text-secondary)]">
                {t("rules.subInterval")}
              </span>
              <input
                type="number"
                min={0}
                max={SUBSCRIPTION_MAX_INTERVAL_SEC}
                step={1}
                aria-invalid={Boolean(intervalError)}
                value={intervalDraft}
                onChange={(e) => {
                  setIntervalDraft(e.target.value);
                  if (intervalError) setIntervalError("");
                }}
                className={`${inputClass} tabular-nums`}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[12px] text-[var(--text-secondary)]">
                {t("rules.subGroupPrefix")}
              </span>
              <input
                value={groupPrefix}
                onChange={(e) => setGroupPrefix(e.target.value)}
                className={inputClass}
              />
            </label>
          </div>
          {intervalError && (
            <p role="alert" className="text-[12px] text-[var(--danger)] select-text">
              {intervalError}
            </p>
          )}
          <div className="flex items-center justify-between pt-1">
            <span className="text-[13px] text-[var(--text)]">{t("rules.subAutoApply")}</span>
            <Switch checked={autoApply} onChange={setAutoApply} label={t("rules.subAutoApply")} />
          </div>

          <div className="pt-0.5">
            <button
              type="button"
              aria-expanded={showVerify}
              onClick={() => setShowVerify((v) => !v)}
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
            >
              {showVerify ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
              {t("rules.importVerifyToggle")}
            </button>

            {showVerify && (
              <div className="mt-3 pt-3 border-t border-[var(--divider)] space-y-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldSha256")}
                  </span>
                  <input
                    value={expectedSha256}
                    onChange={(e) => setExpectedSha256(e.target.value)}
                    placeholder="64-hex SHA-256"
                    className={`${inputClass} font-mono`}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldEd25519Key")}
                  </span>
                  <input
                    value={ed25519PublicKey}
                    onChange={(e) => setEd25519PublicKey(e.target.value)}
                    placeholder="hex / base64"
                    className={`${inputClass} font-mono`}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldSignature")}
                  </span>
                  <input
                    value={signature}
                    onChange={(e) => setSignature(e.target.value)}
                    placeholder="hex / base64"
                    className={`${inputClass} font-mono`}
                  />
                </label>
              </div>
            )}
          </div>
        </div>
      </Dialog>

      {/* Subscription Preview Modal (with Sync & Apply Now) */}
      <Dialog
        open={Boolean(previewResult)}
        onClose={hasBusyPrefix("syncApply:") ? () => {} : () => setPreviewResult(null)}
        disableClose={hasBusyPrefix("syncApply:")}
        closeLabel={t("common.close")}
        title={t("rules.subPreviewTitle")}
        footer={
          <>
            <Button
              variant="ghost"
              disabled={hasBusyPrefix("syncApply:")}
              onClick={() => setPreviewResult(null)}
            >
              {t("common.close")}
            </Button>
            {previewResult && (
              <Button
                variant="primary"
                disabled={previewSigInvalid}
                loading={isBusy(`syncApply:${previewResult.subscriptionId}`)}
                onClick={() => {
                  if (previewSigInvalid) return;
                  const sid = previewResult.subscriptionId;
                  void runBusy(`syncApply:${sid}`, async () => {
                    await onSyncSub(sid, true, forceSync);
                    setPreviewResult(null);
                  });
                }}
              >
                {t("rules.subSyncApply")}
              </Button>
            )}
          </>
        }
      >
        {previewResult && (
          <div className="space-y-3 text-[13px] select-text">
            {previewSigInvalid && (
              <div
                role="alert"
                className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px] flex items-start gap-2"
              >
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{t("rules.subSigInvalidBlocked")}</span>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Badge tone="success">
                {t("rules.subPreviewAdded")}: {previewResult.addedIds?.length ?? 0}
              </Badge>
              <Badge tone="primary">
                {t("rules.subPreviewUpdated")}: {previewResult.updatedIds?.length ?? 0}
              </Badge>
              <Badge tone="danger">
                {t("rules.subPreviewRemoved")}: {previewResult.removedIds?.length ?? 0}
              </Badge>
              {typeof previewResult.signatureValid === "boolean" && (
                <Badge tone={previewResult.signatureValid ? "success" : "danger"}>
                  {previewResult.signatureValid
                    ? t("rules.subSigValid")
                    : t("rules.subSigInvalid")}
                </Badge>
              )}
            </div>
            {(
              [
                { key: "added", label: t("rules.subPreviewAdded"), ids: previewResult.addedIds ?? [], tone: "text-[var(--success)]" },
                { key: "updated", label: t("rules.subPreviewUpdated"), ids: previewResult.updatedIds ?? [], tone: "text-[var(--primary-text)]" },
                { key: "removed", label: t("rules.subPreviewRemoved"), ids: previewResult.removedIds ?? [], tone: "text-[var(--danger)]" },
              ] as const
            )
              .filter((section) => section.ids.length > 0)
              .map((section) => (
                <div key={section.key} className="space-y-1">
                  <div className={`text-[11.5px] font-medium ${section.tone}`}>
                    {section.label} ({section.ids.length})
                  </div>
                  <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto p-2 rounded-lg bg-[var(--bg)] border border-[var(--divider)]">
                    {section.ids.map((id) => (
                      <span
                        key={id}
                        className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-[var(--surface)] border border-[var(--divider)] text-[var(--text-secondary)]"
                      >
                        {id}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            <div className="font-mono text-[11.5px] text-[var(--muted)] break-all">
              SHA-256: {previewResult.sha256}
            </div>
          </div>
        )}
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t("rules.deleteSubTitle")}
        description={t("rules.deleteSubDesc", { name: deleteTarget?.name ?? "" })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={isBusy("delete")}
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          const targetId = deleteTarget.id;
          const removeRules = !keepImportedRules;
          const ok = await runBusy("delete", async () => {
            await onDeleteSub(targetId, removeRules);
          });
          if (ok) setDeleteTarget(null);
        }}
      >
        <label className="inline-flex items-center gap-2 text-[12.5px] text-[var(--text)] cursor-pointer">
          <Checkbox
            checked={keepImportedRules}
            onChange={setKeepImportedRules}
            label={t("rules.keepImportedRules")}
          />
          <span>{t("rules.keepImportedRules")}</span>
        </label>
      </ConfirmDialog>
    </div>
  );
}
