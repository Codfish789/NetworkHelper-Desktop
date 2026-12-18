import { useState } from "react";
import { AlertTriangle, ArrowRight, Clock } from "lucide-react";
import type { ApplyPlan } from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, Dialog } from "../ui";
import { formatShortTime } from "../../utils/validation";
import { extractSkippedRules } from "../../utils/applyOutcome";

interface PreviewApplyModalProps {
  plan: ApplyPlan | null;
  onClose: () => void;
  onCommit: (planId: string) => Promise<void>;
  onForceApply?: () => Promise<void>;
}

export function PreviewApplyModal({
  plan,
  onClose,
  onCommit,
  onForceApply,
}: PreviewApplyModalProps) {
  const { t, locale } = useI18n();
  const [committing, setCommitting] = useState(false);
  const [forcing, setForcing] = useState(false);

  const visibleChanges = (plan?.changes ?? []).filter((c) => c.action !== "unchanged");
  const hasEntries = (plan?.entries?.length ?? 0) > 0;
  const hasLoopbackUpstreamRefresh = Boolean(
    plan && plan.mode === "loopback" && hasEntries && (plan.results?.length ?? 0) > 0,
  );
  const canCommit = Boolean(plan && (visibleChanges.length > 0 || hasLoopbackUpstreamRefresh));
  const warnings = Array.isArray(plan?.warnings)
    ? plan.warnings.map((w) => String(w ?? "").trim()).filter(Boolean)
    : [];
  const skipped = extractSkippedRules(plan);
  const hasDropWarning = warnings.some((w) => /force=true|>50%|drop/i.test(w));
  const expiresStr = formatShortTime(plan?.expiresAt, locale);
  const busy = committing || forcing;

  const actionLabel = (action: string): string => {
    switch (action) {
      case "add":
        return t("preview.summaryAdded");
      case "replace":
        return t("preview.summaryReplaced");
      case "remove":
        return t("preview.summaryRemoved");
      case "unchanged":
        return t("preview.summaryUnchanged");
      default:
        return action;
    }
  };

  const handleCommit = async () => {
    if (!plan || busy) return;
    setCommitting(true);
    try {
      await onCommit(plan.planId);
      onClose();
    } catch {
      // keep preview modal open so the user can retry or inspect the error toast
    } finally {
      setCommitting(false);
    }
  };

  const handleForceApply = async () => {
    if (!onForceApply || busy) return;
    setForcing(true);
    try {
      await onForceApply();
      onClose();
    } catch {
      // error toast already surfaced
    } finally {
      setForcing(false);
    }
  };

  return (
    <Dialog
      open={Boolean(plan)}
      onClose={busy ? () => {} : onClose}
      disableClose={busy}
      closeLabel={t("common.close")}
      title={t("preview.title")}
      maxWidthClass="max-w-[580px]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          {hasDropWarning && onForceApply && (
            <Button
              variant="danger"
              loading={forcing}
              disabled={committing}
              onClick={() => void handleForceApply()}
            >
              {t("preview.forceApply")}
            </Button>
          )}
          <Button
            variant="primary"
            loading={committing}
            disabled={!canCommit || forcing}
            onClick={() => void handleCommit()}
          >
            {committing ? t("preview.applying") : t("preview.applyChanges")}
          </Button>
        </>
      }
    >
      {plan && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="success">
                {t("preview.summaryAdded")}: {plan.summary.added}
              </Badge>
              <Badge tone="primary">
                {t("preview.summaryReplaced")}: {plan.summary.replaced}
              </Badge>
              <Badge tone="danger">
                {t("preview.summaryRemoved")}: {plan.summary.removed}
              </Badge>
              <Badge tone="neutral">
                {t("preview.summaryUnchanged")}: {plan.summary.unchanged}
              </Badge>
              {skipped.count > 0 && (
                <Badge tone="warn">
                  {t("preview.summarySkipped")}: {skipped.count}
                </Badge>
              )}
            </div>
            {expiresStr !== "—" && (
              <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--muted)] tabular-nums">
                <Clock className="w-3 h-3" />
                {t("preview.expiresAt", { time: expiresStr })}
              </span>
            )}
          </div>

          {warnings.length > 0 && (
            <div
              role="alert"
              className="px-3.5 py-2.5 rounded-lg bg-[var(--warn-soft)] text-[var(--warn)] text-[12px] space-y-1 select-text"
            >
              {warnings.map((w, idx) => (
                <div key={`${idx}-${w.slice(0, 24)}`} className="flex items-start gap-2">
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                  <span className="leading-snug break-words">{w}</span>
                </div>
              ))}
            </div>
          )}

          {skipped.count > 0 && (
            <div className="px-3.5 py-2.5 rounded-lg bg-[var(--surface-subtle)] border border-[var(--divider)] text-[12px] space-y-1.5 select-text">
              <div className="font-medium text-[var(--text)]">
                {t("preview.skippedRulesTitle", { count: skipped.count })}
              </div>
              {skipped.rules.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {skipped.rules.map((rid) => (
                    <span
                      key={rid}
                      className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-[var(--bg)] border border-[var(--divider)] text-[var(--text-secondary)]"
                    >
                      {rid}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}

          {visibleChanges.length === 0 ? (
            <p className="py-6 text-center text-[13px] text-[var(--text-secondary)]">
              {!hasEntries
                ? t("preview.noCandidates")
                : hasLoopbackUpstreamRefresh
                  ? t("preview.loopbackUpstreamRefresh")
                  : t("preview.noChanges")}
            </p>
          ) : (
            <div className="rounded-lg border border-[var(--divider)] divide-y divide-[var(--divider)] max-h-[300px] overflow-y-auto select-text">
              {visibleChanges.map((item) => (
                <div
                  key={`${item.action}-${item.domain}-${item.oldIp ?? ""}-${item.newIp ?? ""}`}
                  className="px-3.5 py-2.5 flex items-center justify-between gap-3 text-[12px]"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge
                      tone={
                        item.action === "add"
                          ? "success"
                          : item.action === "remove"
                            ? "danger"
                            : "primary"
                      }
                    >
                      {actionLabel(item.action)}
                    </Badge>
                    <span className="font-mono text-[var(--text)] truncate">{item.domain}</span>
                  </div>
                  <div className="flex items-center gap-1.5 font-mono text-[11.5px] text-[var(--text-secondary)] shrink-0">
                    {item.oldIp && <span className="line-through opacity-70">{item.oldIp}</span>}
                    {item.oldIp && item.newIp && <ArrowRight className="w-3 h-3 opacity-60" />}
                    {item.newIp && <span className="text-[var(--text)]">{item.newIp}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </Dialog>
  );
}
