import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { enUS, type MessageKey } from "./en-US";
import { zhCN } from "./zh-CN";
import { zhTW } from "./zh-TW";
import { jaJP } from "./ja-JP";

export type Locale = "en-US" | "zh-CN" | "zh-TW" | "ja-JP";
export type LanguagePreference = "auto" | Locale;
export type { MessageKey };

export interface LocaleOption {
  code: Locale;
  name: string;
  nativeName: string;
}

export const SUPPORTED_LOCALES: LocaleOption[] = [
  { code: "en-US", name: "English (US)", nativeName: "English" },
  { code: "zh-CN", name: "Chinese (Simplified)", nativeName: "简体中文" },
  { code: "zh-TW", name: "Chinese (Traditional)", nativeName: "繁體中文" },
  { code: "ja-JP", name: "Japanese", nativeName: "日本語" },
];

export const CATALOGS: Record<Locale, Record<MessageKey, string>> = {
  "en-US": enUS,
  "zh-CN": zhCN,
  "zh-TW": zhTW,
  "ja-JP": jaJP,
};

const STORAGE_KEY = "nh_desktop_lang";

export function normalizeLocale(raw?: string | null): Locale {
  const s = String(raw ?? "")
    .trim()
    .split(/[.@]/)[0]
    .toLowerCase()
    .replace(/_/g, "-");
  if (s.startsWith("zh-tw") || s.startsWith("zh-hk") || s.startsWith("zh-mo") || s.startsWith("zh-hant")) {
    return "zh-TW";
  }
  if (s.startsWith("zh")) {
    return "zh-CN";
  }
  if (s.startsWith("ja")) {
    return "ja-JP";
  }
  return "en-US";
}

export function normalizePreference(raw?: string | null): LanguagePreference {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s || s === "auto") return "auto";
  return normalizeLocale(s);
}

export function detectBrowserLocale(): Locale {
  if (typeof navigator !== "undefined") {
    const langs = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const l of langs) {
      if (l) return normalizeLocale(l);
    }
  }
  return "en-US";
}

export function resolveLocale(pref: LanguagePreference): Locale {
  return pref === "auto" ? detectBrowserLocale() : pref;
}

export function translate(
  locale: Locale,
  key: MessageKey,
  params?: Record<string, string | number | boolean>
): string {
  const cat = CATALOGS[locale] ?? CATALOGS["en-US"];
  let text = cat[key] ?? CATALOGS["en-US"][key] ?? key;
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}

export interface I18nContextValue {
  preference: LanguagePreference;
  locale: Locale;
  setPreference: (pref: LanguagePreference) => void;
  t: (key: MessageKey, params?: Record<string, string | number | boolean>) => string;
}

const I18nContext = createContext<I18nContextValue>({
  preference: "auto",
  locale: "en-US",
  setPreference: () => {},
  t: (key, params) => translate("en-US", key, params),
});

export const I18nProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [preference, setPreferenceState] = useState<LanguagePreference>(() => {
    try {
      return normalizePreference(localStorage.getItem(STORAGE_KEY));
    } catch {
      return "auto";
    }
  });

  const locale = useMemo(() => resolveLocale(preference), [preference]);

  const setPreference = useCallback((pref: LanguagePreference) => {
    const norm = normalizePreference(pref);
    setPreferenceState(norm);
    try {
      localStorage.setItem(STORAGE_KEY, norm);
    } catch {
      // Ignore storage access failures
    }
  }, []);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.lang = locale;
    }
  }, [locale]);

  const t = useCallback(
    (key: MessageKey, params?: Record<string, string | number | boolean>) =>
      translate(locale, key, params),
    [locale]
  );

  const value = useMemo(
    () => ({ preference, locale, setPreference, t }),
    [preference, locale, setPreference, t]
  );

  return React.createElement(I18nContext.Provider, { value }, children);
};

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
