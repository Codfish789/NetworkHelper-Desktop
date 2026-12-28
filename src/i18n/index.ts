import { createContext, useContext } from "react";
import { enUS, type TranslationKey, type TranslationMap } from "./en-US";

export type LocaleCode = "en-US" | "zh-CN" | "zh-TW" | "ja-JP";

export const SUPPORTED_LOCALES: { code: LocaleCode; label: string }[] = [
  { code: "en-US", label: "English" },
  { code: "zh-CN", label: "简体中文" },
  { code: "zh-TW", label: "繁體中文" },
  { code: "ja-JP", label: "日本語" },
];

// Keep the fallback catalog available to startup and the error boundary even
// if a particular language asset cannot be read.
const catalogs: Partial<Record<LocaleCode, TranslationMap>> = { "en-US": enUS };
const loaders = {
  "zh-CN": () => import("./zh-CN").then((m) => m.zhCN),
  "zh-TW": () => import("./zh-TW").then((m) => m.zhTW),
  "ja-JP": () => import("./ja-JP").then((m) => m.jaJP),
};

export async function loadLocale(locale: LocaleCode): Promise<void> {
  if (locale !== "en-US" && !catalogs[locale]) {
    catalogs[locale] = await loaders[locale]();
  }
}

export async function prepareInitialLocale(): Promise<void> {
  try {
    await loadLocale(detectInitialLocale());
  } catch (error) {
    console.warn("Unable to load the selected language. Using English.", error);
  }
}

export function initialUiLocale(): LocaleCode {
  const locale = detectInitialLocale();
  return catalogs[locale] ? locale : "en-US";
}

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
  const catalog = catalogs[locale] ?? enUS;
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
