import { describe, expect, it } from "vitest";
import { CATALOGS, normalizeLocale, translate, type LocaleCode } from "./index";

describe("i18n catalogs", () => {
  const enKeys = Object.keys(CATALOGS["en-US"]).sort();

  it("keeps exact key parity across all supported locales", () => {
    for (const locale of Object.keys(CATALOGS) as LocaleCode[]) {
      expect(Object.keys(CATALOGS[locale]).sort()).toEqual(enKeys);
      for (const [k, v] of Object.entries(CATALOGS[locale])) {
        expect(v.trim().length, `${locale}:${k} should not be empty`).toBeGreaterThan(0);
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
});
