import { describe, expect, it } from "vitest";
import { translate, type MessageKey } from "../i18n";
import { isTauriRuntime } from "./bridge";

describe("Desktop i18n and runtime bridge", () => {
  it("resolves multi-locale translations with fallback", () => {
    expect(translate("en-US", "chrome.serviceModeActive")).toBe("SYSTEM Service Mode");
    expect(translate("zh-CN", "chrome.serviceModeActive")).toBe("SYSTEM 系统服务模式");
    expect(translate("zh-TW", "chrome.serviceModeActive")).toBe("SYSTEM 系統服務模式");
    expect(translate("ja-JP", "chrome.serviceModeActive")).toBe("SYSTEM サービスモード");
    expect(translate("en-US", "unknown_key" as MessageKey)).toBe("unknown_key");
  });

  it("detects non-Tauri environment safely in unit tests", () => {
    expect(isTauriRuntime()).toBe(false);
  });

  it("exposes resetCoreEndpoint and caRotate bridge methods", async () => {
    const { desktopApi } = await import("./bridge");
    expect(typeof desktopApi.resetCoreEndpoint).toBe("function");
    expect(typeof desktopApi.caRotate).toBe("function");
    await expect(desktopApi.resetCoreEndpoint()).rejects.toThrow(/Tauri runtime unavailable/);
    await expect(desktopApi.caRotate(true)).rejects.toThrow(/Tauri runtime unavailable/);
  });
});
