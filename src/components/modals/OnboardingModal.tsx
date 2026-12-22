import { useEffect, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Zap,
} from "lucide-react";
import type { CoreSnapshot } from "../../types/api";
import { useI18n } from "../../i18n";
import { Badge, Button, CopyButton, Dialog } from "../ui";
import { SCENE_PRESETS, type ScenePresetId } from "../../utils/scenePresets";

export interface OnboardingSelection {
  presetId: ScenePresetId;
  mode: "hosts" | "sni" | "both";
  sniMethod: "passthrough" | "local_ca";
}

interface OnboardingModalProps {
  open: boolean;
  snapshot: CoreSnapshot;
  onRecheck: () => Promise<void>;
  onComplete: (selection: OnboardingSelection) => Promise<void>;
  onSkip: () => Promise<void>;
  onClose: () => void;
}

function getHostsSetupCommand(snapshot: CoreSnapshot): { label: string; cmd: string } {
  const os = (snapshot.info?.os || "").trim().toLowerCase();
  const hostsPath = snapshot.hosts.path || "/etc/hosts";
  if (os === "darwin" || os === "macos") {
    return {
      label: "macOS Terminal",
      cmd: `sudo chmod +a "\${USER} allow write" ${hostsPath}`,
    };
  }
  if (os === "linux") {
    return {
      label: "Linux Shell",
      cmd: `sudo setfacl -m "u:\${USER}:rw" ${hostsPath}`,
    };
  }
  return {
    label: "Windows PowerShell (Administrator)",
    cmd: `icacls "${hostsPath}" /grant "$env:USERNAME:(M)"`,
  };
}

export function OnboardingModal({
  open,
  snapshot,
  onRecheck,
  onComplete,
  onSkip,
  onClose,
}: OnboardingModalProps) {
  const { t } = useI18n();
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [presetId, setPresetId] = useState<ScenePresetId>("dev");
  const [mode, setMode] = useState<"hosts" | "sni" | "both">("both");
  const [sniMethod, setSniMethod] = useState<"passthrough" | "local_ca">("passthrough");
  const [rechecking, setRechecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setStep(1);
    }
  }, [open]);

  const setupCmd = getHostsSetupCommand(snapshot);
  const sniSelected = mode === "sni" || mode === "both";

  const handleRecheck = async () => {
    setRechecking(true);
    try {
      await onRecheck();
    } finally {
      setRechecking(false);
    }
  };

  const handleComplete = async () => {
    setSubmitting(true);
    try {
      await onComplete({ presetId, mode, sniMethod });
    } finally {
      setSubmitting(false);
    }
  };

  const handleSkip = async () => {
    setSubmitting(true);
    try {
      await onSkip();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={open}
      onClose={submitting ? () => {} : onClose}
      disableClose={submitting}
      closeLabel={t("common.close")}
      title={t("onboarding.title")}
      maxWidthClass="max-w-[540px]"
      footer={
        <div className="w-full flex items-center justify-between gap-2">
          <Button variant="ghost" disabled={submitting} onClick={() => void handleSkip()}>
            {t("onboarding.skip")}
          </Button>
          <div className="flex items-center gap-2">
            {step > 1 && (
              <Button
                variant="secondary"
                icon={<ArrowLeft className="w-3.5 h-3.5" />}
                disabled={submitting}
                onClick={() => setStep((prev) => (prev === 3 ? 2 : 1))}
              >
                {t("onboarding.back")}
              </Button>
            )}
            {step < 3 ? (
              <Button
                variant="primary"
                disabled={submitting}
                onClick={() => setStep((prev) => (prev === 1 ? 2 : 3))}
              >
                <span className="inline-flex items-center gap-1.5">
                  {t("onboarding.next")}
                  <ArrowRight className="w-3.5 h-3.5" />
                </span>
              </Button>
            ) : (
              <Button
                variant="primary"
                icon={<Zap className="w-3.5 h-3.5" />}
                loading={submitting}
                onClick={() => void handleComplete()}
              >
                {t("onboarding.start")}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Step Progress Indicator */}
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11.5px] font-medium text-[var(--muted)] tabular-nums">
            {t("onboarding.stepCounter", { current: step, total: 3 })}
          </span>
          <div className="flex items-center gap-1.5" aria-hidden="true">
            {[1, 2, 3].map((idx) => (
              <span
                key={idx}
                className={`h-1.5 rounded-full transition-all duration-200 ${
                  idx === step
                    ? "w-6 bg-[var(--primary)]"
                    : idx < step
                      ? "w-3 bg-[var(--primary-soft-hover)]"
                      : "w-3 bg-[var(--border)]"
                }`}
              />
            ))}
          </div>
        </div>

        {/* Step 1: Environment Check */}
        {step === 1 && (
          <div className="space-y-3.5 nh-tab-panel">
            <div className="space-y-1">
              <h3 className="text-[14px] font-semibold text-[var(--text)]">
                {t("onboarding.step1Title")}
              </h3>
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                {t("onboarding.step1Desc")}
              </p>
            </div>

            {snapshot.hosts.writable ? (
              <div className="p-3.5 rounded-xl bg-[var(--success-soft)] border border-[var(--divider)] flex items-start gap-3">
                <CheckCircle2 className="w-4 h-4 text-[var(--success)] shrink-0 mt-0.5" />
                <div className="min-w-0 space-y-1 select-text">
                  <div className="text-[12.5px] font-medium text-[var(--success)]">
                    {t("onboarding.hostsReady")}
                  </div>
                  {snapshot.hosts.path && (
                    <div className="font-mono text-[11.5px] text-[var(--text-secondary)] truncate">
                      {snapshot.hosts.path}
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="p-3.5 rounded-xl bg-[var(--warn-soft)] border border-[var(--divider)] space-y-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2.5 min-w-0">
                    <AlertTriangle className="w-4 h-4 text-[var(--warn)] shrink-0 mt-0.5" />
                    <div className="min-w-0 space-y-1 select-text">
                      <div className="text-[12.5px] font-semibold text-[var(--warn)]">
                        {t("onboarding.hostsReadOnlyTitle")}
                      </div>
                      <p className="text-[12px] text-[var(--text-secondary)] leading-snug">
                        {t("onboarding.hostsReadOnlyDesc")}
                      </p>
                      {snapshot.hosts.writeError && (
                        <p className="text-[11.5px] font-mono text-[var(--warn)] break-words">
                          {snapshot.hosts.writeError}
                        </p>
                      )}
                    </div>
                  </div>
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={<RefreshCw className="w-3.5 h-3.5" />}
                    loading={rechecking}
                    onClick={() => void handleRecheck()}
                  >
                    {t("onboarding.recheckBtn")}
                  </Button>
                </div>

                <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[var(--bg)] border border-[var(--divider)] select-text">
                  <div className="min-w-0">
                    <div className="text-[10.5px] text-[var(--muted)]">{setupCmd.label}</div>
                    <div className="font-mono text-[11.5px] text-[var(--text)] truncate">
                      {setupCmd.cmd}
                    </div>
                  </div>
                  <CopyButton
                    text={setupCmd.cmd}
                    label={t("common.copy")}
                    copiedLabel={t("common.copied")}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        {/* Step 2: Scenario Preset */}
        {step === 2 && (
          <div className="space-y-3 nh-tab-panel">
            <div className="space-y-1">
              <h3 className="text-[14px] font-semibold text-[var(--text)]">
                {t("onboarding.step2Title")}
              </h3>
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                {t("onboarding.step2Desc")}
              </p>
            </div>

            <div role="radiogroup" aria-label={t("onboarding.step2Title")} className="space-y-2">
              {SCENE_PRESETS.map((preset) => {
                const selected = presetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setPresetId(preset.id)}
                    className={`w-full text-left px-3.5 py-2.5 rounded-xl border transition-all duration-150 cursor-pointer flex items-start justify-between gap-3 ${
                      selected
                        ? "bg-[var(--primary-soft)] border-[var(--primary)] shadow-xs"
                        : "bg-[var(--bg)] border-[var(--divider)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <div className="min-w-0">
                      <div
                        className={`text-[13px] font-semibold ${
                          selected ? "text-[var(--primary-text)]" : "text-[var(--text)]"
                        }`}
                      >
                        {t(preset.labelKey)}
                      </div>
                      <div className="text-[11.5px] text-[var(--text-secondary)] mt-0.5 leading-snug">
                        {t(preset.descKey)}
                      </div>
                    </div>
                    <Sparkles
                      className={`w-4 h-4 shrink-0 mt-0.5 ${
                        selected ? "text-[var(--primary)]" : "text-[var(--muted)] opacity-50"
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Step 3: Protection Mode */}
        {step === 3 && (
          <div className="space-y-3.5 nh-tab-panel">
            <div className="space-y-1">
              <h3 className="text-[14px] font-semibold text-[var(--text)]">
                {t("onboarding.step3Title")}
              </h3>
              <p className="text-[12.5px] text-[var(--text-secondary)]">
                {t("onboarding.step3Desc")}
              </p>
            </div>

            <div role="radiogroup" aria-label={t("onboarding.step3Title")} className="space-y-2">
              {(
                [
                  {
                    value: "both" as const,
                    title: t("home.modeBoth"),
                    desc: t("home.modeDescBoth"),
                  },
                  {
                    value: "hosts" as const,
                    title: t("home.modeHosts"),
                    desc: t("home.modeDescHosts"),
                  },
                  {
                    value: "sni" as const,
                    title: t("home.modeSni"),
                    desc: t("home.modeDescSni"),
                  },
                ] as const
              ).map((opt) => {
                const selected = mode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setMode(opt.value)}
                    className={`w-full text-left px-3.5 py-2.5 rounded-xl border transition-all duration-150 cursor-pointer ${
                      selected
                        ? "bg-[var(--primary-soft)] border-[var(--primary)] shadow-xs"
                        : "bg-[var(--bg)] border-[var(--divider)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <div
                      className={`text-[13px] font-semibold ${
                        selected ? "text-[var(--primary-text)]" : "text-[var(--text)]"
                      }`}
                    >
                      {opt.title}
                    </div>
                    <div className="text-[11.5px] text-[var(--text-secondary)] mt-0.5 leading-snug">
                      {opt.desc}
                    </div>
                  </button>
                );
              })}
            </div>

            {sniSelected && (
              <div className="pt-2 border-t border-[var(--divider)] space-y-2">
                <div className="flex items-center gap-1.5 text-[12px] font-semibold text-[var(--text)]">
                  <ShieldCheck className="w-3.5 h-3.5 text-[var(--primary)]" />
                  {t("onboarding.sniMethodLabel")}
                </div>
                <div
                  role="radiogroup"
                  aria-label={t("onboarding.sniMethodLabel")}
                  className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                >
                  {(
                    [
                      {
                        value: "passthrough" as const,
                        title: t("onboarding.sniPassthroughTitle"),
                        desc: t("onboarding.sniPassthroughDesc"),
                        badge: t("home.passthroughBadge"),
                      },
                      {
                        value: "local_ca" as const,
                        title: t("onboarding.sniLocalCaTitle"),
                        desc: t("onboarding.sniLocalCaDesc"),
                        badge: null,
                      },
                    ] as const
                  ).map((opt) => {
                    const selected = sniMethod === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        onClick={() => setSniMethod(opt.value)}
                        className={`text-left p-3 rounded-xl border transition-all duration-150 cursor-pointer space-y-1 ${
                          selected
                            ? "bg-[var(--primary-soft)] border-[var(--primary)] shadow-xs"
                            : "bg-[var(--bg)] border-[var(--divider)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)]"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-1.5">
                          <span
                            className={`text-[12px] font-semibold ${
                              selected ? "text-[var(--primary-text)]" : "text-[var(--text)]"
                            }`}
                          >
                            {opt.title}
                          </span>
                          {opt.badge && <Badge tone="primary">{opt.badge}</Badge>}
                        </div>
                        <p className="text-[11px] text-[var(--text-secondary)] leading-snug">
                          {opt.desc}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
