import type { TranslationKey } from "../i18n";

export type ScenePresetId = "dev" | "gaming" | "ai" | "acg" | "all";

export interface ScenePresetDefinition {
  id: ScenePresetId;
  labelKey: TranslationKey;
  descKey: TranslationKey;
  groups: ReadonlySet<string>;
}

export const SCENE_PRESETS: readonly ScenePresetDefinition[] = [
  {
    id: "dev",
    labelKey: "rules.presetDev",
    descKey: "onboarding.presetDevDesc",
    groups: new Set([
      "Development",
      "Public CDN",
      "Knowledge",
      "Cloud Storage",
      "Productivity",
      "Developer",
      "CDN",
    ]),
  },
  {
    id: "gaming",
    labelKey: "rules.presetGaming",
    descKey: "onboarding.presetGamingDesc",
    groups: new Set(["Steam", "Steam CDN", "Gaming Platforms", "Consoles", "Mods", "Gaming"]),
  },
  {
    id: "ai",
    labelKey: "rules.presetAi",
    descKey: "onboarding.presetAiDesc",
    groups: new Set(["AI"]),
  },
  {
    id: "acg",
    labelKey: "rules.presetAcg",
    descKey: "onboarding.presetAcgDesc",
    groups: new Set(["Media", "Live Streaming", "Social & Creative", "Communication"]),
  },
  {
    id: "all",
    labelKey: "rules.presetAll",
    descKey: "onboarding.presetAllDesc",
    groups: new Set(["*"]),
  },
];
