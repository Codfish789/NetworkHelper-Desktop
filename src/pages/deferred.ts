import { lazy } from "react";
import type { NavPage } from "../types/api";

const pages = {
  rules: () => import("./RulesPage").then(({ RulesPage }) => ({ default: RulesPage })),
  proxy: () => import("./ProxyPage").then(({ ProxyPage }) => ({ default: ProxyPage })),
  activity: () => import("./ActivityPage").then(({ ActivityPage }) => ({ default: ActivityPage })),
  settings: () => import("./SettingsPage").then(({ SettingsPage }) => ({ default: SettingsPage })),
};

export const RulesPage = lazy(pages.rules);
export const ProxyPage = lazy(pages.proxy);
export const ActivityPage = lazy(pages.activity);
export const SettingsPage = lazy(pages.settings);

// Start reading the local chunk on pointer or keyboard intent. A failed preload
// does not block navigation, and the real render reports errors to the boundary.
export function preloadPage(page: NavPage): void {
  if (page !== "home") void pages[page]().catch(() => {});
}
