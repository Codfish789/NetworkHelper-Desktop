import { useEffect, useState } from "react";
import type {
  CoreSnapshot,
  CustomScenarioPreset,
  JobSnapshot,
  Rule,
  RuleSelectionRequest,
  RuleImportResponse,
  Subscription,
  SubscriptionPatch,
  SubscriptionPreviewResult,
} from "../types/api";
import type { RuleImportOptions } from "../services/client";
import { useI18n } from "../i18n";
import { SegmentedControl } from "../components/ui";
import { PageShell } from "../components/layout/PageShell";
import { RulesTab } from "./rules/RulesTab";
import { SubscriptionsTab } from "./rules/SubscriptionsTab";

type RulesSection = "rules" | "subscriptions";

interface RulesPageProps {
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
  onUpsertSub: (sub: Subscription) => Promise<void>;
  onEditSub?: (id: string, patch: SubscriptionPatch) => Promise<void>;
  onToggleSub: (id: string, enabled: boolean) => Promise<void>;
  onDeleteSub: (id: string, removeRules?: boolean) => Promise<void>;
  onPreviewSub: (id: string) => Promise<SubscriptionPreviewResult | undefined>;
  onSyncSub: (id: string, apply: boolean, force?: boolean) => Promise<void>;
  onSyncAll: (force?: boolean) => Promise<void>;
}

export function RulesPage(props: RulesPageProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<RulesSection>("rules");

  useEffect(() => {
    if (props.focusSearchSeq && props.focusSearchSeq > 0) {
      setTab("rules");
    }
  }, [props.focusSearchSeq]);

  return (
    <PageShell
      title={t("rules.title")}
      action={
        <SegmentedControl<RulesSection>
          ariaLabel={t("rules.title")}
          value={tab}
          onChange={setTab}
          options={[
            { value: "rules", label: t("rules.tabRules") },
            { value: "subscriptions", label: t("rules.tabSubscriptions") },
          ]}
        />
      }
    >
      <div key={tab} className="nh-tab-panel">
        {tab === "rules" ? (
          <RulesTab
            snapshot={props.snapshot}
            activeJob={props.activeJob}
            focusSearchSeq={props.focusSearchSeq}
            customPresets={props.customPresets}
            onSaveCustomPresets={props.onSaveCustomPresets}
            onProbe={props.onProbe}
            onCancelJob={props.onCancelJob}
            onSaveRule={props.onSaveRule}
            onApplySelection={props.onApplySelection}
            onToggleRule={props.onToggleRule}
            onDeleteRule={props.onDeleteRule}
            onResetRule={props.onResetRule}
            onResetBuiltinRules={props.onResetBuiltinRules}
            onToggleGroup={props.onToggleGroup}
            onToggleAllRules={props.onToggleAllRules}
            onImportRules={props.onImportRules}
            onExportRules={props.onExportRules}
            onSaveRulesFile={props.onSaveRulesFile}
          />
        ) : (
          <SubscriptionsTab
            snapshot={props.snapshot}
            onUpsertSub={props.onUpsertSub}
            onEditSub={props.onEditSub}
            onToggleSub={props.onToggleSub}
            onDeleteSub={props.onDeleteSub}
            onPreviewSub={props.onPreviewSub}
            onSyncSub={props.onSyncSub}
            onSyncAll={props.onSyncAll}
          />
        )}
      </div>
    </PageShell>
  );
}
