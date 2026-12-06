import { createContext, useContext } from "react";
import { enUS, type TranslationKey, type TranslationMap } from "./en-US";
import { zhCN } from "./zh-CN";
import { zhTW } from "./zh-TW";
import { jaJP } from "./ja-JP";

export type LocaleCode = "en-US" | "zh-CN" | "zh-TW" | "ja-JP";

export const SUPPORTED_LOCALES: { code: LocaleCode; label: string }[] = [
  { code: "en-US", label: "English" },
  { code: "zh-CN", label: "简体中文" },
  { code: "zh-TW", label: "繁體中文" },
  { code: "ja-JP", label: "日本語" },
];

export const CATALOGS: Record<LocaleCode, TranslationMap> = {
  "en-US": enUS,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  "ja-JP": jaJP,
};

export function normalizeLocale(raw?: string | null): LocaleCode {
  const s = (raw || "").trim().toLowerCase().replace(/_/g, "-");
  if (s.startsWith("zh")) {
    if (s.includes("tw") || s.includes("hk") || s.includes("mo") || s.includes("hant")) {
      return "zh-TW";
    }
    return "zh-CN";
  }
  if (s.startsWith("ja")) return "ja-JP";
  return "en-US";
}

export function detectInitialLocale(): LocaleCode {
  try {
    const saved = localStorage.getItem("nh.locale");
    if (saved) return normalizeLocale(saved);
  } catch {
    // ignore storage errors
  }
  if (typeof navigator !== "undefined") {
    return normalizeLocale(navigator.language);
  }
  return "en-US";
}

export function translate(
  locale: LocaleCode,
  key: TranslationKey,
  vars?: Record<string, string | number>,
): string {
  const catalog = CATALOGS[locale] ?? enUS;
  let text: string = catalog[key] ?? enUS[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export interface I18nContextValue {
  locale: LocaleCode;
  setLocale: (loc: LocaleCode) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

export const I18nContext = createContext<I18nContextValue>({
  locale: "en-US",
  setLocale: () => {},
  t: (key, vars) => translate("en-US", key, vars),
});

export function useI18n() {
  return useContext(I18nContext);
}

export type { TranslationKey, TranslationMap };
