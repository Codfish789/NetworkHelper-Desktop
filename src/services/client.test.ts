import { describe, expect, it } from "vitest";
import { desktopClient, isTauriRuntime } from "./client";

describe("desktopClient", () => {
  it("reports non-Tauri runtime in jsdom", () => {
    expect(isTauriRuntime()).toBe(false);
  });

  it("fails closed when invoked outside Tauri runtime", async () => {
    await expect(desktopClient.snapshot()).rejects.toThrow(/Desktop runtime unavailable/);
  });

  it("returns no-op unlisten handles outside Tauri runtime", async () => {
    const unlisten1 = await desktopClient.onCoreEvent(() => {});
    const unlisten2 = await desktopClient.onCoreConnection(() => {});
    expect(() => unlisten1()).not.toThrow();
    expect(() => unlisten2()).not.toThrow();
  });
});
