import { act, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useAppController } from "../state/useAppController";
import { initialUiLocale, prepareInitialLocale } from "./index";

// Local chunk failures stand in for an incomplete Desktop bundle.
vi.mock("./zh-TW", () => {
  throw new Error("Language asset unavailable");
});
vi.mock("../pages/SettingsPage", () => {
  throw new Error("Page asset unavailable");
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("Deferred page and language loading", () => {
  it("loads the saved locale before rendering and localizes the lazy-page error boundary", async () => {
    const user = userEvent.setup();
    localStorage.setItem("nh.locale", "ja-JP");
    await prepareInitialLocale();
    expect(initialUiLocale()).toBe("ja-JP");
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(<ErrorBoundary><App /></ErrorBoundary>);
    expect(screen.getByRole("button", { name: "ルール" })).toBeVisible();
    await user.click(within(screen.getByRole("navigation")).getByRole("button", { name: "設定" }));
    expect(await screen.findByText("画面の描画エラー")).toBeVisible();
    expect(screen.getByRole("button", { name: "画面を再読み込み" })).toBeVisible();
  });

  it("keeps the English interface available if the selected language asset fails at startup", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    localStorage.setItem("nh.locale", "zh-TW");
    await prepareInitialLocale();
    expect(warn).toHaveBeenCalledOnce();
    expect(initialUiLocale()).toBe("en-US");
    render(<App />);
    expect(screen.getByRole("button", { name: "Rules" })).toBeVisible();
    expect(document.documentElement.lang).toBe("en-US");
  });

  it("waits for the first switch, retains the current locale on failure and honors the last selection", async () => {
    localStorage.setItem("nh.locale", "en-US");
    const { result } = renderHook(useAppController);
    await act(() => result.current.setLocale("zh-CN"));
    expect(result.current.t("nav.settings")).toBe("设置");
    expect(document.documentElement.lang).toBe("zh-CN");
    await act(() => result.current.setLocale("zh-TW"));
    expect(localStorage.getItem("nh.locale")).toBe("zh-CN");
    expect(result.current.t("nav.settings")).toBe("设置");
    await act(async () => {
      await Promise.all([result.current.setLocale("ja-JP"), result.current.setLocale("en-US")]);
    });
    expect(result.current.t("nav.settings")).toBe("Settings");
    expect(localStorage.getItem("nh.locale")).toBe("en-US");
  });
});
