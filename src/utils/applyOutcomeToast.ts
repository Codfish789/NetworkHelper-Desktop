import type { ApplyOutcome } from "../types/api";
import type { TranslationKey } from "../i18n";
import { classifyApplyOutcome, type ClassifiedApplyOutcome } from "./applyOutcome";

type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;
type PushToastFn = (tone: "success" | "warn" | "error" | "info", message: string) => void;

export function makeSkippedFormatter(t: TranslateFn) {
  return (count: number, rulesText: string) =>
    rulesText
      ? t("toast.skippedRulesDetail", { count, rules: rulesText })
      : t("toast.skippedRulesCount", { count });
}

export function classifyWithLocale(outcome: ApplyOutcome | null | undefined, t: TranslateFn) {
  return classifyApplyOutcome(outcome, makeSkippedFormatter(t));
}

export function notifyApplyOutcome(opts: {
  outcome?: ApplyOutcome | null;
  t: TranslateFn;
  pushToast: PushToastFn;
  successKey: TranslationKey;
  partialKey?: TranslationKey;
  fallbackError: string;
  onCommitted?: () => void;
  throwOnFailure?: boolean;
}): ClassifiedApplyOutcome {
  const {
    outcome,
    t,
    pushToast,
    successKey,
    partialKey = "toast.appliedPartial",
    fallbackError,
    onCommitted,
    throwOnFailure = false,
  } = opts;
  const classified = classifyWithLocale(outcome, t);
  if (classified.status === "failed") {
    const detail = classified.detail || fallbackError;
    pushToast("error", t("toast.actionFailed", { error: detail }));
    if (throwOnFailure) {
      throw new Error(detail);
    }
    return classified;
  }
  onCommitted?.();
  if (classified.status === "partial") {
    pushToast("warn", t(partialKey, { detail: classified.detail || "partial" }));
    return classified;
  }
  pushToast("success", t(successKey));
  return classified;
}
