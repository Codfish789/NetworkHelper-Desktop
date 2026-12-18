import { useCallback, useEffect, useMemo, useState } from "react";
import { RefreshCw, Search, ShieldAlert } from "lucide-react";
import type { AuditEntry } from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, Card, EmptyState, SegmentedControl } from "../../components/ui";
import { formatShortTime } from "../../utils/validation";

type OutcomeFilter = "all" | "ok" | "error";

interface AuditTabProps {
  onListAudit?: (limit: number) => Promise<AuditEntry[]>;
}

export function AuditTab({ onListAudit }: AuditTabProps) {
  const { t, locale } = useI18n();
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [limit, setLimit] = useState(200);
  const [outcome, setOutcome] = useState<OutcomeFilter>("all");
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (nextLimit: number) => {
      if (!onListAudit) return;
      setLoading(true);
      try {
        const list = await onListAudit(nextLimit);
        setEntries(Array.isArray(list) ? list : []);
      } finally {
        setLoading(false);
      }
    },
    [onListAudit],
  );

  useEffect(() => {
    void load(limit);
  }, [limit, load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (outcome !== "all" && String(e.outcome).toLowerCase() !== outcome) return false;
      if (!q) return true;
      return (
        String(e.action).toLowerCase().includes(q) ||
        String(e.actor).toLowerCase().includes(q) ||
        String(e.detail ?? "").toLowerCase().includes(q)
      );
    });
  }, [entries, outcome, query]);

  return (
    <div className="space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl<OutcomeFilter>
            ariaLabel={t("activity.tabAudit")}
            value={outcome}
            onChange={setOutcome}
            options={[
              { value: "all", label: t("activity.levelAll") },
              { value: "ok", label: t("activity.statusOk") },
              { value: "error", label: t("activity.levelError") },
            ]}
          />
          <div className="relative w-52">
            <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              aria-label={t("common.search")}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("common.search")}
              className="w-full pl-8 pr-2.5 py-1 rounded-lg bg-[var(--surface)] border border-[var(--border)] text-[12.5px] text-[var(--text)] placeholder:text-[var(--muted)]"
            />
          </div>
        </div>
        <div className="flex items-center gap-2">
          <select
            aria-label={t("activity.auditLimit")}
            value={limit}
            onChange={(e) => setLimit(Number(e.target.value))}
            className="h-8 px-2.5 rounded-lg bg-[var(--surface)] border border-[var(--border)] text-[12px] text-[var(--text)] cursor-pointer tabular-nums"
          >
            <option value={50}>50</option>
            <option value={200}>200</option>
            <option value={500}>500</option>
            <option value={1000}>1000</option>
          </select>
          <Button
            variant="secondary"
            size="sm"
            icon={<RefreshCw className="w-3.5 h-3.5" />}
            loading={loading}
            onClick={() => void load(limit)}
          >
            {t("common.refresh")}
          </Button>
        </div>
      </div>

      <Card className="overflow-hidden">
        {filtered.length === 0 ? (
          <EmptyState icon={<ShieldAlert className="w-5 h-5" />} message={t("activity.auditEmpty")} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse select-text text-[12px]">
              <thead>
                <tr className="border-b border-[var(--divider)] text-[11px] font-medium uppercase tracking-wider text-[var(--muted)]">
                  <th className="px-4 py-2.5">{t("activity.colTime")}</th>
                  <th className="px-4 py-2.5">{t("activity.colAction")}</th>
                  <th className="px-4 py-2.5">{t("activity.colActor")}</th>
                  <th className="px-4 py-2.5">{t("activity.colDetail")}</th>
                  <th className="px-4 py-2.5 text-right">{t("activity.colStatus")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--divider)]">
                {filtered.map((entry, idx) => (
                  <tr
                    key={`${entry.timestamp}-${entry.action}-${idx}`}
                    className="hover:bg-[var(--surface-hover)] align-top"
                  >
                    <td className="px-4 py-2.5 text-[11.5px] text-[var(--muted)] tabular-nums whitespace-nowrap">
                      {formatShortTime(entry.timestamp, locale)}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[var(--text)] whitespace-nowrap">
                      {entry.action}
                    </td>
                    <td className="px-4 py-2.5 text-[var(--text-secondary)] whitespace-nowrap">
                      {entry.actor}
                    </td>
                    <td className="px-4 py-2.5 text-[var(--text-secondary)] break-words">
                      {entry.detail || "—"}
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Badge tone={entry.outcome === "ok" ? "success" : "danger"}>
                        {entry.outcome === "ok" ? t("activity.statusOk") : t("activity.statusFail")}
                      </Badge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
