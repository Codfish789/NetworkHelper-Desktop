import { describe, expect, it } from "vitest";
import { loadLocale, normalizeLocale, translate, type LocaleCode } from "./index";
import { enUS } from "./en-US";
import { zhCN } from "./zh-CN";
import { zhTW } from "./zh-TW";
import { jaJP } from "./ja-JP";

const CATALOGS = { "en-US": enUS, "zh-CN": zhCN, "zh-TW": zhTW, "ja-JP": jaJP };

describe("i18n catalogs", () => {
  const enKeys = Object.keys(CATALOGS["en-US"]).sort();

  it("loads every locale on demand and keeps previously selected languages available", async () => {
    for (const code of Object.keys(CATALOGS) as LocaleCode[]) {
      await loadLocale(code);
      expect(translate(code, "nav.home")).toBe(CATALOGS[code]["nav.home"]);
    }
    expect(translate("zh-CN", "nav.home")).toBe(zhCN["nav.home"]);
  });

  it("keeps exact key and placeholder parity across all supported locales", () => {
    const extractPlaceholders = (text: string): string[] =>
      Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();

    for (const locale of Object.keys(CATALOGS) as LocaleCode[]) {
      expect(Object.keys(CATALOGS[locale]).sort()).toEqual(enKeys);
      for (const [k, v] of Object.entries(CATALOGS[locale])) {
        expect(v.trim().length, `${locale}:${k} should not be empty`).toBeGreaterThan(0);
        const enVal = CATALOGS["en-US"][k as keyof typeof CATALOGS["en-US"]];
        expect(
          extractPlaceholders(v),
          `${locale}:${k} placeholder mismatch against en-US`,
        ).toEqual(extractPlaceholders(enVal));
      }
    }
  });

  it("contains zero service or core installation strings", () => {
    const forbidden = /\b(install\s+service|uninstall\s+service|system\s+service|bundled\s+core|bundled\s+service|sidecar)\b/i;
    for (const [locale, catalog] of Object.entries(CATALOGS)) {
      for (const [key, value] of Object.entries(catalog)) {
        expect(value, `${locale}:${key} leaked service/core install UI copy`).not.toMatch(forbidden);
      }
    }
  });

  it("normalizes locale variants and interpolates variables", () => {
    expect(normalizeLocale("zh_TW")).toBe("zh-TW");
    expect(normalizeLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(normalizeLocale("ja")).toBe("ja-JP");
    expect(normalizeLocale("fr-FR")).toBe("en-US");
    expect(translate("en-US", "home.entriesCount", { count: 7 })).toBe("7 entries");
  });

  it("keeps primary page descriptions concise across all locales", () => {
    const conciseDescKeys = [
      "home.modeDescHosts",
      "home.modeDescSni",
      "home.modeDescBoth",
      "home.modeDescOff",
      "proxy.masterDesc",
      "proxy.strategyDesc",
      "proxy.certDesc",
      "proxy.edgeIpsDesc",
      "settings.themeDesc",
      "settings.accentDesc",
      "settings.languageDesc",
      "settings.prefAutostartDesc",
      "settings.prefCloseToTrayDesc",
      "settings.schedDesc",
      "settings.ipUpdateDesc",
      "settings.advOutboundInterfaceDesc",
    ] as const;

    for (const key of conciseDescKeys) {
      expect(CATALOGS["zh-CN"][key].length, `zh-CN:${key} too verbose`).toBeLessThanOrEqual(22);
      expect(CATALOGS["en-US"][key].split(/\s+/).length, `en-US:${key} too verbose`).toBeLessThanOrEqual(11);
    }
  });
});
