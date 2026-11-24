import { describe, expect, it } from "vitest";
import { CATALOGS, SUPPORTED_LOCALES, normalizeLocale, translate, type MessageKey } from "./index";

function extractPlaceholders(s: string): string[] {
  return Array.from(s.matchAll(/\{([a-zA-Z0-9_]+)\}/g))
    .map((m) => m[1])
    .sort();
}

describe("Desktop i18n catalogs", () => {
  it("enforces 100% key and placeholder parity across all supported locales", () => {
    const base = CATALOGS["en-US"];
    const baseKeys = Object.keys(base).sort() as MessageKey[];
    expect(baseKeys.length).toBeGreaterThan(100);

    for (const loc of SUPPORTED_LOCALES) {
      const cat = CATALOGS[loc.code];
      expect(cat).toBeDefined();
      expect(Object.keys(cat).sort()).toEqual(baseKeys);
      for (const k of baseKeys) {
        expect(cat[k].trim().length).toBeGreaterThan(0);
        expect(extractPlaceholders(cat[k])).toEqual(extractPlaceholders(base[k]));
      }
    }
  });

  it("normalizes BCP-47 tags and interpolates parameters cleanly", () => {
    expect(normalizeLocale("zh_CN.UTF-8")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hant-TW")).toBe("zh-TW");
    expect(normalizeLocale("zh-HK")).toBe("zh-TW");
    expect(normalizeLocale("ja")).toBe("ja-JP");
    expect(normalizeLocale("en_GB")).toBe("en-US");
    expect(translate("zh-CN", "overview.groupsCount", { count: 7 })).toBe("7 个分组");
    expect(translate("ja-JP", "ipup.telemetryVal", { attempts: 3, pool: 31 })).toBe("累計 3 回 · 31 IP");
  });
});
