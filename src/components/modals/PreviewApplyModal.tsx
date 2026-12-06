import { useState } from "react";
import { ArrowRight } from "lucide-react";
import type { ApplyPlan } from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, Dialog } from "../ui";

interface PreviewApplyModalProps {
  plan: ApplyPlan | null;
  onClose: () => void;
  onCommit: (planId: string) => Promise<void>;
}

export function PreviewApplyModal({ plan, onClose, onCommit }: PreviewApplyModalProps) {
  const { t } = useI18n();
  const [committing, setCommitting] = useState(false);

  const visibleChanges = (plan?.changes ?? []).filter((c) => c.action !== "unchanged");
  const hasEntries = (plan?.entries?.length ?? 0) > 0;
  const hasLoopbackUpstreamRefresh = Boolean(
    plan && plan.mode === "loopback" && hasEntries && (plan.results?.length ?? 0) > 0,
  );
  const canCommit = Boolean(plan && (visibleChanges.length > 0 || hasLoopbackUpstreamRefresh));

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
    if (!plan || committing) return;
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

  return (
    <Dialog
      open={Boolean(plan)}
      onClose={committing ? () => {} : onClose}
      disableClose={committing}
      closeLabel={t("common.close")}
      title={t("preview.title")}
      maxWidthClass="max-w-[580px]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={committing}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            loading={committing}
            disabled={!canCommit}
            onClick={() => void handleCommit()}
          >
            {committing ? t("preview.applying") : t("preview.applyChanges")}
          </Button>
        </>
      }
    >
      {plan && (
        <div className="space-y-4">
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
          </div>

          {visibleChanges.length === 0 ? (
            <p className="py-6 text-center text-[13px] text-[var(--text-secondary)]">
              {!hasEntries
                ? t("preview.noCandidates")
                : hasLoopbackUpstreamRefresh
                  ? t("preview.loopbackUpstreamRefresh")
                  : t("preview.noChanges")}
            </p>
          ) : (
            <div className="rounded-lg border border-[var(--divider)] divide-y divide-[var(--divider)] max-h-[300px] overflow-y-auto">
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
