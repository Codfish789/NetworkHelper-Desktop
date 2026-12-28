import { capturePreset, planPreset } from "../../utils/ruleChanges";
import { MAX_CUSTOM_PRESET_NAME_LEN, MAX_CUSTOM_PRESETS } from "../../services/client";
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Cloud,
  Code2,
  Copy,
  Download,
  FileUp,
  Film,
  Gamepad2,
  Globe,
  MessageSquare,
  Pencil,
  Play,
  Plus,
  Puzzle,
  RotateCcw,
  Search,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  Tv,
  Upload,
  X,
} from "lucide-react";
import type {
  CoreSnapshot,
  CustomScenarioPreset,
  JobSnapshot,
  Rule,
  RuleSelectionRequest,
  RuleImportResponse,
} from "../../types/api";
import type { RuleImportOptions } from "../../services/client";
import { useI18n } from "../../i18n";
import { SCENE_PRESETS } from "../../utils/scenePresets";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  ConfirmDialog,
  Dialog,
  EmptyState,
  SegmentedControl,
  Switch,
} from "../../components/ui";
import { RuleEditorModal } from "../../components/modals/RuleEditorModal";

type RuleStatusFilter = "all" | "ok" | "no_candidate" | "disabled";
type RuleSortOrder = "default" | "latency" | "name";

interface RulesTabProps {
  snapshot: CoreSnapshot;
  activeJob: JobSnapshot | null;
  focusSearchSeq?: number;
  customPresets?: CustomScenarioPreset[];
  onSaveCustomPresets?: (
    presets: CustomScenarioPreset[],
    action: "save" | "delete",
  ) => Promise<void>;
  onProbe: (ruleIds?: string[]) => Promise<void>;
  onCancelJob: (jobId: string) => Promise<void>;
  onSaveRule: (rule: Rule, original: Rule | null, openedVersion: number) => Promise<void>;
  onApplySelection: (selection: RuleSelectionRequest) => Promise<void>;
  onToggleRule: (id: string, enabled: boolean) => Promise<void>;
  onDeleteRule: (id: string) => Promise<void>;
  onResetRule?: (id: string) => Promise<void>;
  onResetBuiltinRules?: () => Promise<void>;
  onToggleGroup: (group: string, enabled: boolean) => Promise<void>;
  onToggleAllRules: (enabled: boolean) => Promise<void>;
  onImportRules: (opts: RuleImportOptions) => Promise<RuleImportResponse | void>;
  onExportRules: () => Promise<void>;
  onSaveRulesFile?: () => Promise<void>;
}

interface GroupedRules {
  name: string;
  rules: Rule[];
  totalCount: number;
  enabledCount: number;
}

function groupIcon(groupName: string) {
  const g = groupName.toLowerCase();
  if (g.includes("steam") || g.includes("gaming") || g.includes("console")) return Gamepad2;
  if (g.includes("dev") || g.includes("code") || g.includes("git")) return Code2;
  if (g.includes("comm") || g.includes("chat") || g.includes("discord")) return MessageSquare;
  if (g.includes("stream") || g.includes("live") || g.includes("twitch")) return Tv;
  if (g.includes("cdn") || g.includes("cloud")) return Cloud;
  if (g.includes("media") || g.includes("video")) return Film;
  if (g.includes("captcha") || g.includes("security") || g.includes("auth")) return ShieldCheck;
  if (g.includes("mod")) return Puzzle;
  if (g.includes("social") || g.includes("creative")) return Sparkles;
  return Globe;
}

export function RulesTab({
  snapshot,
  activeJob,
  focusSearchSeq = 0,
  customPresets = [],
  onSaveCustomPresets,
  onProbe,
  onCancelJob,
  onSaveRule,
  onApplySelection,
  onToggleRule,
  onDeleteRule,
  onResetRule,
  onResetBuiltinRules,
  onToggleGroup,
  onToggleAllRules,
  onImportRules,
  onExportRules,
  onSaveRulesFile,
}: RulesTabProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<RuleStatusFilter>("all");
  const [sortOrder, setSortOrder] = useState<RuleSortOrder>("default");
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set());
  const [initializedDefaultOpen, setInitializedDefaultOpen] = useState(false);
  const [openedVersion, setOpenedVersion] = useState(snapshot.rulesVersion);
  const [openedInstance, setOpenedInstance] = useState(snapshot.info.instanceId);
  const [pendingPreset, setPendingPreset] = useState<(ReturnType<typeof planPreset> & { instanceId: string }) | null>(null);
  const [presetNotice, setPresetNotice] = useState("");
  const [editingRule, setEditingRule] = useState<Rule | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Rule | null>(null);
  const [confirmResetBuiltins, setConfirmResetBuiltins] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importMode, setImportMode] = useState<"paste" | "url">("paste");
  const [importContent, setImportContent] = useState("");
  const [importFileName, setImportFileName] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importSha256, setImportSha256] = useState("");
  const [importEd25519Key, setImportEd25519Key] = useState("");
  const [importSignature, setImportSignature] = useState("");
  const [importAllowOverwrite, setImportAllowOverwrite] = useState(false);
  const [showImportVerify, setShowImportVerify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [probing, setProbing] = useState(false);
  const [togglingAll, setTogglingAll] = useState(false);
  const [applyingPreset, setApplyingPreset] = useState<string | null>(null);
  const [savePresetOpen, setSavePresetOpen] = useState(false);
  const [presetNameDraft, setPresetNameDraft] = useState("");
  const [presetError, setPresetError] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);
  const [resettingBuiltins, setResettingBuiltins] = useState(false);
  const [resettingRuleId, setResettingRuleId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (focusSearchSeq > 0) {
      searchInputRef.current?.focus();
    }
  }, [focusSearchSeq]);

  const probeResultByRule = useMemo(() => {
    const map = new Map<string, NonNullable<CoreSnapshot["lastResults"]>[number]>();
    for (const r of snapshot.lastResults ?? []) {
      map.set(r.ruleId, r);
    }
    return map;
  }, [snapshot.lastResults]);

  const latencyByRule = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of snapshot.lastResults ?? []) {
      if (typeof r.bestLatencyMs === "number") map.set(r.ruleId, r.bestLatencyMs);
    }
    return map;
  }, [snapshot.lastResults]);

  const rules = Array.isArray(snapshot.rules) ? snapshot.rules : [];

  const existingGroups = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const r of rules) {
      const g = (r.group || "Custom").trim();
      if (g && !seen.has(g)) {
        seen.add(g);
        out.push(g);
      }
    }
    return out;
  }, [rules]);

  const groupedSections = useMemo<GroupedRules[]>(() => {
    const q = query.trim().toLowerCase();
    const order: string[] = [];
    const byName = new Map<string, Rule[]>();
    const unfilteredCounts = new Map<string, { total: number; enabled: number }>();

    for (const rule of rules) {
      const groupName = rule.group || "Custom";
      const stats = unfilteredCounts.get(groupName) ?? { total: 0, enabled: 0 };
      stats.total += 1;
      if (rule.enabled) stats.enabled += 1;
      unfilteredCounts.set(groupName, stats);

      if (statusFilter !== "all") {
        const res = probeResultByRule.get(rule.id);
        const st = res?.status?.toLowerCase() ?? "";
        if (statusFilter === "disabled") {
          if (rule.enabled) continue;
        } else if (statusFilter === "ok") {
          if (!rule.enabled || (st !== "ok" && st !== "reused" && !res?.sniRescued)) continue;
        } else if (statusFilter === "no_candidate") {
          if (!rule.enabled || (st !== "no_candidate" && st !== "failed" && st !== "sni_blocked")) {
            continue;
          }
        }
      }

      if (q) {
        const matches =
          rule.name.toLowerCase().includes(q) ||
          rule.id.toLowerCase().includes(q) ||
          groupName.toLowerCase().includes(q) ||
          (rule.domains ?? []).some((d) => d.toLowerCase().includes(q));
        if (!matches) continue;
      }
      if (!byName.has(groupName)) {
        order.push(groupName);
        byName.set(groupName, []);
      }
      byName.get(groupName)!.push(rule);
    }

    return order.map((name) => {
      const list = [...byName.get(name)!];
      if (sortOrder === "latency") {
        list.sort((a, b) => {
          const la = latencyByRule.get(a.id) ?? Number.POSITIVE_INFINITY;
          const lb = latencyByRule.get(b.id) ?? Number.POSITIVE_INFINITY;
          if (la !== lb) return la - lb;
          return a.name.localeCompare(b.name);
        });
      } else if (sortOrder === "name") {
        list.sort((a, b) => a.name.localeCompare(b.name));
      }
      const stats = unfilteredCounts.get(name) ?? { total: list.length, enabled: 0 };
      return {
        name,
        rules: list,
        totalCount: stats.total,
        enabledCount: stats.enabled,
      };
    });
  }, [latencyByRule, probeResultByRule, query, rules, sortOrder, statusFilter]);

  // Expand the first group by default once rules are loaded
  useEffect(() => {
    if (!initializedDefaultOpen && groupedSections.length > 0) {
      setOpenGroups(new Set([groupedSections[0].name]));
      setInitializedDefaultOpen(true);
    }
  }, [groupedSections, initializedDefaultOpen]);

  const toggleDrawer = (groupName: string) => {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupName)) next.delete(groupName);
      else next.add(groupName);
      return next;
    });
  };

  const searching = query.trim().length > 0 || statusFilter !== "all";
  const allRulesEnabled = rules.length > 0 && rules.every((r) => r.enabled);
  const hasBuiltins = rules.some((r) => r.builtin);

  const handleApplyGroupsPreset = async (
    presetId: string,
    groups: ReadonlySet<string>,
    enableAll = false,
    customIds?: readonly string[],
  ) => {
    if (applyingPreset) return;
    setPresetNotice("");
    const preview = planPreset(rules, snapshot.rulesVersion, groups, customIds, enableAll);
    if (!preview.selection.enabledRuleIds.length) {
      setPresetNotice(t("rules.presetNoMatch"));
      return;
    }
    if (customIds && preview.missing > 0) {
      setPendingPreset({ ...preview, instanceId: snapshot.info.instanceId });
      return;
    }
    if (!preview.enable && !preview.disable) return;
    setApplyingPreset(presetId);
    try {
      await onApplySelection(preview.selection);
    } catch {
      // The application reports the Core error.
    } finally {
      setApplyingPreset(null);
    }
  };

  const handleApplyPreset = async (preset: (typeof SCENE_PRESETS)[number]) => {
    await handleApplyGroupsPreset(preset.id, preset.groups, preset.id === "all");
  };

  const captured = useMemo(() => capturePreset(rules), [rules]);
  const activeEnabledGroups = [...captured.groups, ...captured.ruleIds];

  const handleSaveCustomPreset = async () => {
    if (!onSaveCustomPresets) return;
    const trimmedName = Array.from(presetNameDraft.trim()).slice(0, MAX_CUSTOM_PRESET_NAME_LEN).join("");
    if (!trimmedName) return;
    if (activeEnabledGroups.length === 0) {
      setPresetError(t("rules.savePresetEmptyGroups"));
      return;
    }
    if (customPresets.length >= MAX_CUSTOM_PRESETS) {
      setPresetError(t("rules.savePresetLimitHint"));
      return;
    }
    const baseSlug =
      trimmedName
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24) || "preset";
    const existingIds = new Set(customPresets.map((p) => p.id.toLowerCase()));
    let id = `${baseSlug}-${Date.now().toString(36).slice(-4)}`;
    let suffix = 1;
    while (existingIds.has(id.toLowerCase())) {
      id = `${baseSlug}-${suffix++}`;
    }
    setSavingPreset(true);
    setPresetError("");
    try {
      await onSaveCustomPresets(
        [...customPresets, { id, name: trimmedName, ...captured }],
        "save",
      );
      setPresetNameDraft("");
      setSavePresetOpen(false);
    } catch {
      // toast already displayed
    } finally {
      setSavingPreset(false);
    }
  };

  const handleDeleteCustomPreset = async (presetId: string) => {
    if (!onSaveCustomPresets || savingPreset) return;
    setSavingPreset(true);
    try {
      await onSaveCustomPresets(
        customPresets.filter((p) => p.id !== presetId),
        "delete",
      );
    } catch {
      // toast already displayed
    } finally {
      setSavingPreset(false);
    }
  };

  const handleImportFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const text = await file.text();
    setImportContent(text);
    setImportFileName(file.name);
  };

  const handleProbe = async () => {
    setProbing(true);
    try {
      await onProbe();
    } catch {
      // toast already displayed
    } finally {
      setProbing(false);
    }
  };

  const handleToggleAll = async () => {
    setTogglingAll(true);
    try {
      await onToggleAllRules(!allRulesEnabled);
    } catch {
      // toast already displayed
    } finally {
      setTogglingAll(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Running Job Progress Banner */}
      {activeJob && (
        <Card className="nh-banner px-4 py-3 flex items-center justify-between gap-4 border border-[var(--primary-soft-hover)]">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-2 h-2 rounded-full bg-[var(--primary)] nh-pulse-dot shrink-0" />
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-[var(--text)] truncate">
                {activeJob.message || t("home.runningJob", { kind: activeJob.kind })}
              </div>
              {activeJob.total > 0 && (
                <div
                  role="progressbar"
                  aria-label={activeJob.message || t("home.runningJob", { kind: activeJob.kind })}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.min(100, Math.round((activeJob.done / activeJob.total) * 100))}
                  className="mt-1.5 h-1.5 w-48 rounded-full bg-[var(--bg)] overflow-hidden"
                >
                  <div
                    className="h-full bg-[var(--primary)] nh-progress-shimmer transition-all duration-300 ease-out"
                    style={{
                      width: `${Math.min(100, Math.round((activeJob.done / activeJob.total) * 100))}%`,
                    }}
                  />
                </div>
              )}
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            icon={<Square className="w-3 h-3" />}
            onClick={() => void onCancelJob(activeJob.jobId).catch(() => {})}
          >
            {t("home.cancelJob")}
          </Button>
        </Card>
      )}

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="relative flex-1 min-w-[200px] max-w-[340px]">
          <Search className="w-3.5 h-3.5 text-[var(--muted)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            aria-label={t("rules.searchPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("rules.searchPlaceholder")}
            className="w-full pl-8 pr-8 py-1.5 rounded-lg bg-[var(--surface)] border border-[var(--border)] text-[13px] text-[var(--text)] placeholder:text-[var(--muted)]"
          />
          {query && (
            <button
              type="button"
              aria-label={t("common.clearSearch")}
              onClick={() => setQuery("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 rounded text-[var(--muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            size="sm"
            icon={<Play className="w-3.5 h-3.5" />}
            loading={probing}
            disabled={Boolean(activeJob)}
            onClick={() => void handleProbe()}
          >
            {t("common.probe")}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={
              allRulesEnabled ? (
                <Square className="w-3.5 h-3.5" />
              ) : (
                <CheckSquare className="w-3.5 h-3.5" />
              )
            }
            loading={togglingAll}
            disabled={rules.length === 0}
            onClick={() => void handleToggleAll()}
          >
            {allRulesEnabled ? t("rules.disableAll") : t("rules.enableAll")}
          </Button>
          {onResetBuiltinRules && hasBuiltins && (
            <Button
              variant="ghost"
              size="sm"
              icon={<RotateCcw className="w-3.5 h-3.5" />}
              loading={resettingBuiltins}
              onClick={() => setConfirmResetBuiltins(true)}
            >
              {t("rules.resetBuiltins")}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            icon={<Upload className="w-3.5 h-3.5" />}
            onClick={() => setImportOpen(true)}
          >
            {t("common.import")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<Copy className="w-3.5 h-3.5" />}
            onClick={() => void onExportRules()}
          >
            {t("common.export")}
          </Button>
          {onSaveRulesFile && (
            <Button
              variant="ghost"
              size="sm"
              icon={<Download className="w-3.5 h-3.5" />}
              onClick={() => void onSaveRulesFile()}
            >
              {t("common.saveFile")}
            </Button>
          )}
          <Button
            variant="primary"
            size="sm"
            icon={<Plus className="w-3.5 h-3.5" />}
            onClick={() => {
              setOpenedInstance(snapshot.info.instanceId);
              setOpenedVersion(snapshot.rulesVersion);
              setEditingRule(null);
              setEditorOpen(true);
            }}
          >
            {t("rules.addRule")}
          </Button>
        </div>
      </div>

      {presetNotice && <p role="alert" className="text-[12px] text-[var(--warning)]">{presetNotice}</p>}
      {/* Scene Presets, Status Filter Chips & Sort */}
      {rules.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[var(--muted)] mr-1">{t("rules.presetsLabel")}</span>
            {SCENE_PRESETS.map((preset) => (
              <Button
                key={preset.id}
                variant="secondary"
                size="sm"
                className="!h-7 !px-2.5 !text-[11.5px]"
                aria-label={`${t("rules.presetsLabel")}: ${t(preset.labelKey)}`}
                loading={applyingPreset === preset.id}
                disabled={Boolean(applyingPreset && applyingPreset !== preset.id)}
                onClick={() => void handleApplyPreset(preset)}
              >
                {t(preset.labelKey)}
              </Button>
            ))}
            {customPresets.map((cp) => (
              <span
                key={cp.id}
                className="inline-flex items-center h-7 rounded-lg bg-[var(--surface)] border border-[var(--border)] overflow-hidden"
              >
                <button
                  type="button"
                  aria-label={`${t("rules.presetsLabel")}: ${cp.name}`}
                  disabled={Boolean(applyingPreset && applyingPreset !== cp.id)}
                  onClick={() => void handleApplyGroupsPreset(cp.id, new Set(cp.groups), false, cp.ruleIds ?? [])}
                  className="h-full px-2.5 text-[11.5px] font-medium text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer disabled:opacity-50"
                >
                  {cp.name}
                </button>
                {onSaveCustomPresets && (
                  <button
                    type="button"
                    aria-label={t("rules.deletePresetAria", { name: cp.name })}
                    title={t("rules.deletePresetAria", { name: cp.name })}
                    disabled={savingPreset}
                    onClick={() => void handleDeleteCustomPreset(cp.id)}
                    className="h-full px-1.5 text-[var(--muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer disabled:opacity-40"
                  >
                    <X className="w-3 h-3" />
                  </button>
                )}
              </span>
            ))}
            {onSaveCustomPresets && (
              <Button
                variant="ghost"
                size="sm"
                className="!h-7 !px-2 !text-[11.5px]"
                icon={<Plus className="w-3 h-3" />}
                title={customPresets.length >= MAX_CUSTOM_PRESETS ? t("rules.savePresetLimitHint") : t("rules.savePresetBtn")}
                disabled={customPresets.length >= MAX_CUSTOM_PRESETS || savingPreset}
                onClick={() => {
                  setPresetNameDraft("");
                  setPresetError("");
                  setSavePresetOpen(true);
                }}
              >
                {t("rules.savePresetBtn")}
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1" role="group" aria-label={t("rules.tabRules")}>
              {(
                [
                  ["all", t("rules.filterAll")],
                  ["ok", t("rules.filterOk")],
                  ["no_candidate", t("rules.filterNoCandidate")],
                  ["disabled", t("rules.filterDisabled")],
                ] as const
              ).map(([val, label]) => (
                <button
                  key={val}
                  type="button"
                  aria-pressed={statusFilter === val}
                  onClick={() => setStatusFilter(val)}
                  className={`px-2.5 py-1 rounded-md text-[11.5px] font-medium cursor-pointer transition-colors ${
                    statusFilter === val
                      ? "bg-[var(--primary-soft)] text-[var(--primary-text)]"
                      : "bg-[var(--surface)] border border-[var(--divider)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <select
              aria-label={t("rules.sortLabel")}
              value={sortOrder}
              onChange={(e) => setSortOrder(e.target.value as RuleSortOrder)}
              className="h-7 px-2 rounded-md bg-[var(--surface)] border border-[var(--border)] text-[11.5px] text-[var(--text)] cursor-pointer"
            >
              <option value="default">{t("rules.sortDefault")}</option>
              <option value="latency">{t("rules.sortLatency")}</option>
              <option value="name">{t("rules.sortName")}</option>
            </select>
          </div>
        </div>
      )}

      {/* Collapsible Group Drawers */}
      {groupedSections.length === 0 ? (
        <Card className="overflow-hidden">
          <EmptyState message={t("rules.noRules")} />
        </Card>
      ) : (
        <div className="space-y-2.5">
          {groupedSections.map((group) => {
            const Icon = groupIcon(group.name);
            const allEnabled = group.totalCount > 0 && group.enabledCount === group.totalCount;
            const indeterminate = group.enabledCount > 0 && group.enabledCount < group.totalCount;
            const isOpen = searching || openGroups.has(group.name);

            return (
              <Card key={group.name} className="overflow-hidden">
                {/* Drawer Header */}
                <div className="px-4 py-3 flex items-center gap-3 hover:bg-[var(--surface-hover)] transition-colors">
                  <Checkbox
                    checked={allEnabled}
                    indeterminate={indeterminate}
                    label={group.name}
                    onChange={(next) => void onToggleGroup(group.name, next)}
                  />

                  <button
                    type="button"
                    aria-expanded={isOpen}
                    onClick={() => toggleDrawer(group.name)}
                    className="group flex-1 min-w-0 flex items-center justify-between gap-3 text-left cursor-pointer"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="w-7 h-7 rounded-lg bg-[var(--primary-soft)] text-[var(--primary-text)] inline-flex items-center justify-center shrink-0 transition-transform duration-200 group-hover:scale-105">
                        <Icon className="w-4 h-4" strokeWidth={1.8} />
                      </span>
                      <span className="text-[13.5px] font-semibold text-[var(--text)] truncate">
                        {group.name}
                      </span>
                      <span className="text-[12px] text-[var(--muted)] tabular-nums shrink-0">
                        {group.enabledCount}/{group.totalCount}
                      </span>
                    </div>

                    <ChevronDown
                      className={`w-4 h-4 text-[var(--muted)] shrink-0 transition-transform duration-200 ease-out ${
                        isOpen ? "rotate-180" : ""
                      }`}
                    />
                  </button>
                </div>

                {/* Drawer Body (Indented Child Rules) */}
                {isOpen && (
                  <div className="nh-drawer-enter border-t border-[var(--divider)] bg-[var(--surface-subtle)] divide-y divide-[var(--divider)]">
                    {group.rules.map((rule) => {
                      const latency = latencyByRule.get(rule.id);
                      const domains = rule.domains ?? [];
                      const primaryDomain = domains[0] ?? "";
                      const extraDomains = domains.length > 1 ? ` +${domains.length - 1}` : "";

                      return (
                        <div
                          key={rule.id}
                          className="pl-11 pr-4 py-2.5 flex items-center justify-between gap-4 hover:bg-[var(--surface-hover)] transition-colors"
                        >
                          <div className="flex items-center gap-2.5 min-w-0 flex-1">
                            <Checkbox
                              checked={rule.enabled}
                              label={rule.name}
                              onChange={(enabled) => void onToggleRule(rule.id, enabled)}
                            />
                            <span className="text-[13px] font-medium text-[var(--text)] truncate">
                              {rule.name}
                            </span>
                            {rule.builtin && (
                              <Badge tone="primary" className="shrink-0">
                                {t("rules.builtin")}
                              </Badge>
                            )}
                          </div>

                          <div className="flex items-center gap-2.5 shrink-0 max-w-[46%]">
                            {latency !== undefined && (
                              <span className="text-[11.5px] font-mono text-[var(--success)] tabular-nums whitespace-nowrap">
                                {latency.toFixed(1)} ms
                              </span>
                            )}
                            {primaryDomain && (
                              <span
                                title={domains.join(", ")}
                                className="text-[12px] font-mono text-[var(--text-secondary)] truncate hidden sm:inline"
                              >
                                {primaryDomain}
                                {extraDomains && (
                                  <span className="text-[var(--muted)]">{extraDomains}</span>
                                )}
                              </span>
                            )}
                            <button
                              type="button"
                              aria-label={`${t("common.probe")} ${rule.name}`}
                              title={`${t("common.probe")} ${rule.name}`}
                              disabled={Boolean(activeJob)}
                              onClick={() => void onProbe([rule.id]).catch(() => {})}
                              className="p-1 rounded-md text-[var(--muted)] hover:text-[var(--primary-text)] hover:bg-[var(--primary-soft)] cursor-pointer shrink-0 disabled:opacity-40 disabled:cursor-not-allowed"
                            >
                              <Play className="w-3.5 h-3.5" />
                            </button>
                            <button
                              type="button"
                              aria-label={`${t("common.edit")} ${rule.name}`}
                              onClick={() => {
                                setOpenedVersion(snapshot.rulesVersion);
                              setOpenedInstance(snapshot.info.instanceId);
                              setEditingRule(rule);
                                setEditorOpen(true);
                              }}
                              className="p-1 rounded-md text-[var(--muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer shrink-0"
                            >
                              <Pencil className="w-3.5 h-3.5" />
                            </button>
                            {rule.builtin && onResetRule && (
                              <button
                                type="button"
                                aria-label={`${t("rules.resetRule")} ${rule.name}`}
                                title={t("rules.resetRule")}
                                disabled={resettingRuleId === rule.id}
                                onClick={async () => {
                                  setResettingRuleId(rule.id);
                                  try {
                                    await onResetRule(rule.id);
                                  } catch {
                                    // toast already surfaced
                                  } finally {
                                    setResettingRuleId(null);
                                  }
                                }}
                                className="p-1 rounded-md text-[var(--muted)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] cursor-pointer shrink-0 disabled:opacity-40"
                              >
                                <RotateCcw className="w-3.5 h-3.5" />
                              </button>
                            )}
                            {!rule.builtin && (
                              <button
                                type="button"
                                aria-label={`${t("common.delete")} ${rule.name}`}
                                onClick={() => setDeleteTarget(rule)}
                                className="p-1 rounded-md text-[var(--muted)] hover:text-[var(--danger)] hover:bg-[var(--danger-soft)] cursor-pointer shrink-0"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </Card>
            );
          })}
        </div>
      )}

      <ConfirmDialog
        open={pendingPreset !== null}
        title={t("rules.presetPreviewTitle")}
        description={t("rules.presetPreview", {
          enable: pendingPreset?.enable ?? 0,
          disable: pendingPreset?.disable ?? 0,
          missing: pendingPreset?.missing ?? 0,
        })}
        confirmLabel={t("rules.applyPreset")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        loading={busy}
        onClose={() => setPendingPreset(null)}
        onConfirm={async () => {
          if (!pendingPreset || busy) return;
          setBusy(true);
          try {
            if (pendingPreset.enable || pendingPreset.disable) {
              if (pendingPreset.instanceId !== snapshot.info.instanceId) {
                setPresetNotice(t("rules.instanceChanged"));
                return;
              }
              await onApplySelection(pendingPreset.selection);
            }
          } catch {
            // The application reports the Core error. Discard the stale preview.
          } finally {
            setPendingPreset(null);
            setBusy(false);
          }
        }}
      />
      <RuleEditorModal
        open={editorOpen}
        initialRule={editingRule}
        existingIds={rules.map((r) => r.id)}
        existingGroups={existingGroups}
        availableCdnProviders={(snapshot.cloudflare.providers ?? []).map((p) => ({
          id: p.id,
          name: p.name,
        }))}
        onClose={() => setEditorOpen(false)}
        onSave={async (rule) => {
          if (openedInstance !== snapshot.info.instanceId) throw new Error(t("rules.instanceChanged"));
          await onSaveRule(rule, editingRule, openedVersion);
        }}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t("rules.deleteRuleTitle")}
        description={t("rules.deleteRuleDesc", { name: deleteTarget?.name ?? "" })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={busy}
        onClose={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          setBusy(true);
          try {
            await onDeleteRule(deleteTarget.id);
            setDeleteTarget(null);
          } catch {
            // keep dialog open on error
          } finally {
            setBusy(false);
          }
        }}
      />

      <ConfirmDialog
        open={confirmResetBuiltins}
        title={t("rules.resetBuiltinsTitle")}
        description={t("rules.resetBuiltinsDesc")}
        confirmLabel={t("rules.resetBuiltins")}
        cancelLabel={t("common.cancel")}
        closeLabel={t("common.close")}
        danger
        loading={resettingBuiltins}
        onClose={() => setConfirmResetBuiltins(false)}
        onConfirm={async () => {
          if (!onResetBuiltinRules) return;
          setResettingBuiltins(true);
          try {
            await onResetBuiltinRules();
            setConfirmResetBuiltins(false);
          } catch {
            // keep dialog open on error
          } finally {
            setResettingBuiltins(false);
          }
        }}
      />

      <Dialog
        open={savePresetOpen}
        onClose={savingPreset ? () => {} : () => setSavePresetOpen(false)}
        disableClose={savingPreset}
        title={t("rules.savePresetTitle")}
        closeLabel={t("common.close")}
        maxWidthClass="max-w-[400px]"
        footer={
          <>
            <Button
              variant="ghost"
              disabled={savingPreset}
              onClick={() => setSavePresetOpen(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={savingPreset}
              disabled={!presetNameDraft.trim() || activeEnabledGroups.length === 0}
              onClick={() => void handleSaveCustomPreset()}
            >
              {t("common.save")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {presetError && (
            <div
              role="alert"
              className="px-3 py-2 rounded-lg bg-[var(--danger-soft)] text-[var(--danger)] text-[12px]"
            >
              {presetError}
            </div>
          )}
          <label className="block space-y-1">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">
              {t("rules.savePresetNameLabel")}
            </span>
            <input
              aria-label={t("rules.savePresetNameLabel")}
              value={presetNameDraft}
              onChange={(e) => {
                setPresetNameDraft(Array.from(e.target.value).slice(0, MAX_CUSTOM_PRESET_NAME_LEN).join(""));
                if (presetError) setPresetError("");
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && presetNameDraft.trim() && activeEnabledGroups.length > 0) {
                  void handleSaveCustomPreset();
                }
              }}
              placeholder={t("rules.savePresetNamePlaceholder")}
              className="w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] text-[13px] text-[var(--text)] placeholder:text-[var(--muted)]"
            />
          </label>
          <p className="text-[11.5px] text-[var(--text-secondary)]">
            {activeEnabledGroups.length > 0
              ? t("rules.savePresetGroupsSummary", {
                  count: activeEnabledGroups.length,
                  groups: activeEnabledGroups.join(", "),
                })
              : t("rules.savePresetEmptyGroups")}
          </p>
          <p className="text-[11px] text-[var(--muted)]">{t("rules.savePresetLimitHint")}</p>
        </div>
      </Dialog>

      <Dialog
        open={importOpen}
        onClose={busy ? () => {} : () => setImportOpen(false)}
        disableClose={busy}
        title={t("rules.importTitle")}
        closeLabel={t("common.close")}
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={() => setImportOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              loading={busy}
              disabled={
                importMode === "paste" ? !importContent.trim() : !importUrl.trim()
              }
              onClick={async () => {
                setBusy(true);
                try {
                  await onImportRules({
                    content: importMode === "paste" ? importContent.trim() : undefined,
                    url: importMode === "url" ? importUrl.trim() : undefined,
                    expectedSha256: importSha256.trim() || undefined,
                    ed25519PublicKey: importEd25519Key.trim() || undefined,
                    signature: importSignature.trim() || undefined,
                    allowOverwrite: importAllowOverwrite || undefined,
                  });
                  setImportContent("");
                  setImportFileName("");
                  setImportUrl("");
                  setImportSha256("");
                  setImportEd25519Key("");
                  setImportSignature("");
                  setImportAllowOverwrite(false);
                  setShowImportVerify(false);
                  setImportOpen(false);
                } catch {
                  // preserve input & keep dialog open on failure
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("rules.importBtn")}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5">
          <SegmentedControl<"paste" | "url">
            ariaLabel={t("rules.importTitle")}
            fullWidth
            value={importMode}
            onChange={setImportMode}
            options={[
              { value: "paste", label: t("rules.importModePaste") },
              { value: "url", label: t("rules.importModeUrl") },
            ]}
          />

          {importMode === "paste" ? (
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".yaml,.yml,.json,.txt,.list,.hosts,.conf"
                  onChange={(e) => void handleImportFile(e)}
                  className="hidden"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<FileUp className="w-3.5 h-3.5" />}
                  onClick={() => fileInputRef.current?.click()}
                >
                  {t("rules.importChooseFile")}
                </Button>
                {importFileName && (
                  <span className="text-[11.5px] font-mono text-[var(--text-secondary)] truncate">
                    {importFileName}
                  </span>
                )}
              </div>
              <textarea
                aria-label={t("rules.importPlaceholder")}
                rows={6}
                value={importContent}
                onChange={(e) => setImportContent(e.target.value)}
                placeholder={t("rules.importPlaceholder")}
                className="w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
              />
              <p className="text-[11px] text-[var(--muted)]">{t("rules.importFormatsHint")}</p>
            </div>
          ) : (
            <input
              aria-label={t("rules.importUrlPlaceholder")}
              value={importUrl}
              onChange={(e) => setImportUrl(e.target.value)}
              placeholder={t("rules.importUrlPlaceholder")}
              className="w-full px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12.5px] text-[var(--text)] placeholder:text-[var(--muted)]"
            />
          )}

          <div className="pt-0.5">
            <button
              type="button"
              aria-expanded={showImportVerify}
              onClick={() => setShowImportVerify((v) => !v)}
              className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer"
            >
              {showImportVerify ? (
                <ChevronDown className="w-3.5 h-3.5" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5" />
              )}
              {t("rules.importVerifyToggle")}
            </button>

            {showImportVerify && (
              <div className="nh-drawer-enter mt-3 pt-3 border-t border-[var(--divider)] space-y-3">
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldSha256")}
                  </span>
                  <input
                    value={importSha256}
                    onChange={(e) => setImportSha256(e.target.value)}
                    placeholder="64-hex SHA-256"
                    className="w-full px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldEd25519Key")}
                  </span>
                  <input
                    value={importEd25519Key}
                    onChange={(e) => setImportEd25519Key(e.target.value)}
                    placeholder="hex / base64"
                    className="w-full px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="text-[12px] text-[var(--text-secondary)]">
                    {t("rules.fieldSignature")}
                  </span>
                  <input
                    value={importSignature}
                    onChange={(e) => setImportSignature(e.target.value)}
                    placeholder="hex / base64"
                    className="w-full px-3 py-1.5 rounded-lg bg-[var(--bg)] border border-[var(--border)] font-mono text-[12px] text-[var(--text)] placeholder:text-[var(--muted)]"
                  />
                </label>
                <div className="flex items-center justify-between pt-1">
                  <span className="text-[12.5px] text-[var(--text)]">
                    {t("rules.fieldAllowOverwrite")}
                  </span>
                  <Switch
                    checked={importAllowOverwrite}
                    onChange={setImportAllowOverwrite}
                    label={t("rules.fieldAllowOverwrite")}
                  />
                </div>
              </div>
            )}
          </div>
        </div>
      </Dialog>
    </div>
  );
}
