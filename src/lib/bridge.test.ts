import { describe, expect, it } from "vitest";
import { translate } from "../i18n";
import { isTauriRuntime } from "./bridge";

describe("Desktop i18n and runtime bridge", () => {
  it("resolves English and Chinese translations with fallback", () => {
    expect(translate("en", "serviceModeActive")).toBe("SYSTEM Service Mode");
    expect(translate("zh", "serviceModeActive")).toBe("SYSTEM 系统服务模式");
    expect(translate("en", "unknown_key")).toBe("unknown_key");
  });

  it("detects non-Tauri environment safely in unit tests", () => {
    expect(isTauriRuntime()).toBe(false);
  });
});
