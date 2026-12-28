import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { App } from "../App";

function deferredChunk() {
  let resolve!: () => void;
  const promise = new Promise<void>((resume) => { resolve = resume; });
  return { resolve, promise };
}

const delay = deferredChunk();
vi.mock("./RulesPage", async (original) => {
  await delay.promise;
  return original();
});

it("keeps Home visible but inert while a page loads and honors a second click on Home", async () => {
  const user = userEvent.setup();
  render(<App />);
  const home = await screen.findByRole("heading", { name: "Home" });
  try {
    await user.click(screen.getByRole("button", { name: "Rules" }));
    expect(home).toBeVisible();
    expect(home.closest("[inert]")).toHaveAttribute("aria-busy", "true");
    await user.click(screen.getByRole("button", { name: "Home" }));
  } finally {
    await act(async () => {
      delay.resolve();
      await import("./RulesPage");
    });
  }
  await waitFor(() => expect(home.closest("[inert]")).toBeNull());
  expect(home).toBeVisible();
  expect(screen.getByRole("button", { name: "Home" })).toHaveAttribute("aria-current", "page");
  await user.click(screen.getByRole("button", { name: "Rules" }));
  expect(await screen.findByRole("heading", { name: "Rules" })).toBeVisible();
});
