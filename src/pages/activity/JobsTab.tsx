import { useCallback, useEffect, useState } from "react";
import { ListChecks, RefreshCw, Square } from "lucide-react";
import type { JobSnapshot } from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, Card, EmptyState } from "../../components/ui";
import { formatShortTime } from "../../utils/validation";
import { useBusySet } from "../../state/useBusySet";

interface JobsTabProps {
  onListJobs?: () => Promise<JobSnapshot[]>;
  onCancelJob?: (jobId: string) => Promise<void>;
}

export function JobsTab({ onListJobs, onCancelJob }: JobsTabProps) {
  const { t, locale } = useI18n();
  const [jobs, setJobs] = useState<JobSnapshot[]>([]);
  const [loading, setLoading] = useState(false);
  const { isBusy, runBusy } = useBusySet();

  const load = useCallback(async () => {
    if (!onListJobs) return;
    setLoading(true);
    try {
      const list = await onListJobs();
      setJobs(Array.isArray(list) ? list : []);
    } finally {
      setLoading(false);
    }
  }, [onListJobs]);

  useEffect(() => {
    void load();
  }, [load]);

  const statusTone = (status: JobSnapshot["status"]) => {
    switch (status) {
      case "completed":
        return "success";
      case "running":
      case "queued":
        return "primary";
      case "canceling":
        return "warn";
      case "failed":
        return "danger";
      default:
        return "neutral";
    }
  };

  return (
    <div className="space-y-3.5">
      <div className="flex items-center justify-end">
        <Button
          variant="secondary"
          size="sm"
          icon={<RefreshCw className="w-3.5 h-3.5" />}
          loading={loading}
          onClick={() => void load()}
        >
          {t("common.refresh")}
        </Button>
      </div>

      <Card className="overflow-hidden">
        {jobs.length === 0 ? (
          <EmptyState icon={<ListChecks className="w-5 h-5" />} message={t("activity.jobsEmpty")} />
        ) : (
          <div className="divide-y divide-[var(--divider)] select-text">
            {jobs.map((job) => {
              const cancelable =
                Boolean(onCancelJob) && (job.status === "queued" || job.status === "running");
              const pct =
                job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0;
              return (
                <div
                  key={job.jobId}
                  className="px-5 py-3.5 flex flex-wrap items-start justify-between gap-3 hover:bg-[var(--surface-hover)]"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-[12px] font-semibold text-[var(--text)]">
                        {job.kind}
                      </span>
                      <Badge
                        tone={statusTone(job.status)}
                        dot
                        pulse={job.status === "running" || job.status === "queued"}
                      >
                        {job.status}
                      </Badge>
                      <span className="text-[11px] text-[var(--muted)]">{job.source}</span>
                      <span className="font-mono text-[10.5px] text-[var(--muted)] truncate max-w-[180px]">
                        {job.jobId}
                      </span>
                    </div>
                    {job.message && (
                      <div className="text-[12px] text-[var(--text-secondary)] break-words">
                        {job.message}
                      </div>
                    )}
                    {job.error?.message && (
                      <div className="text-[12px] text-[var(--danger)] break-words">
                        {job.error.message}
                      </div>
                    )}
                    {job.total > 0 && (
                      <div className="flex items-center gap-2 pt-0.5">
                        <div
                          role="progressbar"
                          aria-label={job.kind}
                          aria-valuemin={0}
                          aria-valuemax={100}
                          aria-valuenow={pct}
                          className="h-1.5 w-40 rounded-full bg-[var(--bg)] overflow-hidden"
                        >
                          <div
                            className="h-full bg-[var(--primary)] transition-all duration-200"
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                        <span className="text-[11px] font-mono text-[var(--muted)] tabular-nums">
                          {job.done}/{job.total}
                        </span>
                      </div>
                    )}
                    <div className="text-[11px] text-[var(--muted)] tabular-nums">
                      {t("activity.jobStarted", { time: formatShortTime(job.startedAt, locale) })}
                      {job.completedAt
                        ? ` · ${t("activity.jobCompleted", { time: formatShortTime(job.completedAt, locale) })}`
                        : ""}
                    </div>
                  </div>
                  {cancelable && (
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Square className="w-3 h-3" />}
                      loading={isBusy(`cancel:${job.jobId}`)}
                      onClick={() =>
                        void runBusy(`cancel:${job.jobId}`, async () => {
                          await onCancelJob?.(job.jobId);
                          await load();
                        })
                      }
                    >
                      {t("home.cancelJob")}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Card>
    </div>
  );
}
