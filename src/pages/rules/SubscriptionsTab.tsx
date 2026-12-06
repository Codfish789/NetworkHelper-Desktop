import { useState } from "react";
import { ChevronDown, ChevronRight, Eye, Plus, RefreshCw, Trash2 } from "lucide-react";
import type {
  CoreSnapshot,
  Subscription,
  SubscriptionPreviewResult,
} from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, Card, ConfirmDialog, Dialog, EmptyState, Switch } from "../../components/ui";
import { formatShortTime, parseClampedInt } from "../../utils/validation";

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
  onToggleSub: (id: string, enabled: boolean) => Promise<void>;
  onDeleteSub: (id: string) => Promise<void>;
  onPreviewSub: (id: string) => Promise<SubscriptionPreviewResult | undefined>;
  onSyncSub: (id: string, apply: boolean) => Promise<void>;
  onSyncAll: () => Promise<void>;
}

export function SubscriptionsTab({
  snapshot,
  onUpsertSub,
  onToggleSub,
  onDeleteSub,
  onPreviewSub,
  onSyncSub,
  onSyncAll,
}: SubscriptionsTabProps) {
  const { t } = useI18n();
  const subs = snapshot.subscriptions ?? [];

  const [addOpen, setAddOpen] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [intervalDraft, setIntervalDraft] = useState("3600");
  const [groupPrefix, setGroupPrefix] = useState("");
  const [autoApply, setAutoApply] = useState(false);
  const [showVerify, setShowVerify] = useState(false);
  const [expectedSha256, setExpectedSha256] = useState("");
  const [ed25519PublicKey, setEd25519PublicKey] = useState("");
  const [signature, setSignature] = useState("");
  const [deleteTarget, setDeleteTarget] = useState<Subscription | null>(null);
  const [previewResult, setPreviewResult] = useState<SubscriptionPreviewResult | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const handleAdd = async () => {
    const cleanName = name.trim();
    const cleanUrl = url.trim();
    if (!cleanName || !cleanUrl) return;
    setBusyId("add");
    try {
      const existingIds = new Set(subs.map((s) => s.id));
      const slug = generateUniqueSubId(cleanName, existingIds);
      const intervalSec = parseClampedInt(intervalDraft, 300, 86400, 3600);
      await onUpsertSub({
        id: slug,
        name: cleanName,
        url: cleanUrl,
        enabled: true,
        updateIntervalSec: intervalSec,
        autoApply,
        groupPrefix: groupPrefix.trim() || undefined,
        expectedSha256: expectedSha256.trim() || undefined,
        ed25519PublicKey: ed25519PublicKey.trim() || undefined,
        signature: signature.trim() || undefined,
      });
      setName("");
      setUrl("");
      setIntervalDraft("3600");
      setGroupPrefix("");
      setAutoApply(false);
      setExpectedSha256("");
      setEd25519PublicKey("");
      setSignature("");
      setShowVerify(false);
      setAddOpen(false);
    } catch {
      // preserve form inputs & keep dialog open on failure
    } finally {
      setBusyId(null);
    }
  };

  const inputClass =
    "w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[13px] text-[var(--text)] placeholder:text-[var(--muted)]";

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-end gap-2">
        {subs.length > 0 && (
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={busyId === "all"}
            onClick={async () => {
              setBusyId("all");
              try {
                await onSyncAll();
              } catch {
                // error toast already surfaced by caller
              } finally {
                setBusyId(null);
              }
            }}
          >
            {t("rules.syncAll")}
          </Button>
        )}
        <Button
          variant="primary"
          size="sm"
          icon={<Plus className="w-3.5 h-3.5" />}
          onClick={() => setAddOpen(true)}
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
              const lastSyncFormatted = formatShortTime(sub.lastSuccessAt);
              return (
              <div
                key={sub.id}
                className="px-5 py-3.5 flex flex-wrap items-center justify-between gap-4 hover:bg-[var(--surface-hover)] transition-colors"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-[13.5px] font-medium text-[var(--text)] truncate">
                      {sub.name}
                    </span>
                    <Badge tone="neutral">
                      {t("rules.subRulesCount", { count: sub.ruleCount ?? 0 })}
                    </Badge>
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
                    loading={busyId === `preview:${sub.id}`}
                    onClick={async () => {
                      setBusyId(`preview:${sub.id}`);
                      try {
                        const res = await onPreviewSub(sub.id);
                        if (res) setPreviewResult(res);
                      } catch {
                        // error toast already surfaced by caller
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    {t("rules.subPreview")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<RefreshCw className="w-3.5 h-3.5" />}
                    loading={busyId === `sync:${sub.id}`}
                    onClick={async () => {
                      setBusyId(`sync:${sub.id}`);
                      try {
                        await onSyncSub(sub.id, false);
                      } catch {
                        // error toast already surfaced by caller
                      } finally {
                        setBusyId(null);
                      }
                    }}
                  >
                    {t("rules.subSync")}
                  </Button>
                  <button
                    type="button"
                    aria-label={`${t("common.delete")} ${sub.name}`}
                    onClick={() => setDeleteTarget(sub)}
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

      {/* Add Subscription Dialog */}
      <Dialog
        open={addOpen}
        onClose={busyId === "add" ? () => {} : () => setAddOpen(false)}
        disableClose={busyId === "add"}
        closeLabel={t("common.close")}
        title={t("rules.addSub")}
        footer={
          <>
            <Button variant="ghost" disabled={busyId === "add"} onClick={() => setAddOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={busyId === "add"}
              disabled={!name.trim() || !url.trim()}
              onClick={() => void handleAdd()}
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
                min={300}
                max={86400}
                value={intervalDraft}
                onChange={(e) => setIntervalDraft(e.target.value)}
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
          <div className="flex items-center justify-between pt-1">
            <span className="text-[13px] text-[var(--text)]">{t("rules.subAutoApply")}</span>
            <Switch checked={autoApply} onChange={setAutoApply} label={t("rules.subAutoApply")} />
          </div>

          <div className="pt-0.5">
            <button
              type="button"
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
        onClose={
          busyId?.startsWith("syncApply:") ? () => {} : () => setPreviewResult(null)
        }
        disableClose={Boolean(busyId?.startsWith("syncApply:"))}
        closeLabel={t("common.close")}
        title={t("rules.subPreviewTitle")}
        footer={
          <>
            <Button
              variant="ghost"
              disabled={Boolean(busyId?.startsWith("syncApply:"))}
              onClick={() => setPreviewResult(null)}
            >
              {t("common.close")}
            </Button>
            {previewResult && (
              <Button
                variant="primary"
                loading={busyId === `syncApply:${previewResult.subscriptionId}`}
                onClick={async () => {
                  const sid = previewResult.subscriptionId;
                  setBusyId(`syncApply:${sid}`);
                  try {
                    await onSyncSub(sid, true);
                    setPreviewResult(null);
                  } catch {
                    // keep preview open on sync error
                  } finally {
                    setBusyId(null);
                  }
                }}
              >
                {t("rules.subSyncApply")}
              </Button>
            )}
          </>
        }
      >
        {previewResult && (
          <div className="space-y-3 text-[13px]">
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
        loading={busyId === "delete"}
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          setBusyId("delete");
          try {
            await onDeleteSub(deleteTarget.id);
            setDeleteTarget(null);
          } catch {
            // keep confirm dialog open on error
          } finally {
            setBusyId(null);
          }
        }}
      />
    </div>
  );
}
