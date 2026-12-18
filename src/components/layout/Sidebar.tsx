import { useCallback, useLayoutEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowDownToLine,
  Home,
  Loader2,
  Monitor,
  Moon,
  Settings,
  Shield,
  SlidersHorizontal,
  Sun,
  Zap,
} from "lucide-react";
import type { NavPage, ResolvedTheme, ThemePreference } from "../../types/api";
import { useI18n, type TranslationKey } from "../../i18n";

interface SidebarProps {
  activePage: NavPage;
  onNavigate: (page: NavPage) => void;
  resolvedTheme: ResolvedTheme;
  themePref: ThemePreference;
  onCycleTheme: () => void;
  appVersion: string;
  updateAvailable?: boolean;
  updateLatestVersion?: string;
  updateInstalling?: boolean;
  onOpenUpdateDownload: () => void;
  dirtyPages?: ReadonlySet<NavPage>;
}

const NAV_ITEMS: { id: NavPage; labelKey: TranslationKey; icon: typeof Home }[] = [
  { id: "home", labelKey: "nav.home", icon: Home },
  { id: "rules", labelKey: "nav.rules", icon: SlidersHorizontal },
  { id: "proxy", labelKey: "nav.proxy", icon: Shield },
  { id: "activity", labelKey: "nav.activity", icon: Activity },
  { id: "settings", labelKey: "nav.settings", icon: Settings },
];

export function Sidebar({
  activePage,
  onNavigate,
  resolvedTheme,
  themePref,
  onCycleTheme,
  appVersion,
  updateAvailable = false,
  updateLatestVersion,
  updateInstalling = false,
  onOpenUpdateDownload,
  dirtyPages,
}: SidebarProps) {
  const { t } = useI18n();
  const navRef = useRef<HTMLElement>(null);
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const [indicator, setIndicator] = useState<{ top: number; height: number; ready: boolean }>({
    top: 0,
    height: 0,
    ready: false,
  });

  const activeIdx = NAV_ITEMS.findIndex((item) => item.id === activePage);

  const measureIndicator = useCallback(() => {
    const el = activeIdx >= 0 ? itemRefs.current[activeIdx] : null;
    if (!el || el.offsetHeight === 0) {
      setIndicator((prev) => (prev.ready ? { top: 0, height: 0, ready: false } : prev));
      return;
    }
    const top = el.offsetTop;
    const height = el.offsetHeight;
    setIndicator((prev) =>
      prev.top === top && prev.height === height && prev.ready
        ? prev
        : { top, height, ready: true },
    );
  }, [activeIdx]);

  useLayoutEffect(() => {
    measureIndicator();
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measureIndicator());
    observer.observe(nav);
    return () => observer.disconnect();
  }, [measureIndicator]);

  return (
    <aside className="w-[204px] shrink-0 bg-[var(--sidebar)] border-r border-[var(--divider)] flex flex-col select-none">
      {/* Brand Header */}
      <div className="px-4 pt-5 pb-4 flex items-center gap-2.5 group">
        <div className="w-7 h-7 rounded-lg bg-[var(--primary)] text-[var(--primary-fg)] flex items-center justify-center shadow-[0_2px_8px_var(--primary-shadow)] shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] group-hover:scale-105">
          <Zap className="w-4 h-4" strokeWidth={2.2} />
        </div>
        <span className="text-[14px] font-semibold tracking-[-0.015em] text-[var(--text)] truncate">
          NetworkHelper
        </span>
      </div>

      {/* Navigation with Sliding Active Pill */}
      <nav
        ref={navRef}
        aria-label={t("nav.primary")}
        className="relative px-2.5 flex-1 flex flex-col gap-0.5"
      >
        {indicator.ready && (
          <div
            aria-hidden="true"
            style={{
              height: `${indicator.height}px`,
              transform: `translate3d(0, ${indicator.top}px, 0)`,
            }}
            className="pointer-events-none absolute top-0 left-2.5 right-2.5 rounded-lg bg-[var(--primary-soft)] transition-[transform,height] duration-[280ms] ease-[cubic-bezier(0.22,1,0.36,1)]"
          >
            <span className="absolute left-0 top-1/2 -translate-y-1/2 w-[3px] h-4 rounded-full bg-[var(--primary)]" />
          </div>
        )}

        {NAV_ITEMS.map((item, idx) => {
          const Icon = item.icon;
          const active = activePage === item.id;
          return (
            <button
              key={item.id}
              ref={(el) => {
                itemRefs.current[idx] = el;
              }}
              type="button"
              onClick={() => onNavigate(item.id)}
              aria-current={active ? "page" : undefined}
              className={`group relative z-10 w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-[13px] font-medium transition-all duration-200 active:scale-[0.98] cursor-pointer ${
                active
                  ? indicator.ready
                    ? "text-[var(--primary-text)]"
                    : "bg-[var(--primary-soft)] text-[var(--primary-text)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text)]"
              }`}
            >
              {!indicator.ready && (
                <span
                  aria-hidden="true"
                  className={`absolute left-0 top-1/2 -translate-y-1/2 w-[3px] rounded-full bg-[var(--primary)] transition-all duration-200 ${
                    active ? "h-4 opacity-100" : "h-0 opacity-0"
                  }`}
                />
              )}
              <Icon
                className={`w-4 h-4 shrink-0 transition-transform duration-200 ease-[cubic-bezier(0.34,1.56,0.64,1)] ${
                  active ? "scale-110" : "group-hover:scale-105"
                }`}
                strokeWidth={active ? 2.1 : 1.75}
              />
              <span className="truncate">{t(item.labelKey)}</span>
              {dirtyPages?.has(item.id) && (
                <span
                  aria-label={t("settings.unsavedChanges")}
                  title={t("settings.unsavedChanges")}
                  className="ml-auto w-1.5 h-1.5 rounded-full bg-[var(--warn)] shrink-0"
                />
              )}
            </button>
          );
        })}
      </nav>

      {/* Bottom-left Update Download CTA (only shown when a newer release is available) */}
      {updateAvailable && (
        <div className="px-3 pb-2.5 pt-2 border-t border-[var(--divider)]">
          <button
            type="button"
            onClick={onOpenUpdateDownload}
            title={
              updateInstalling
                ? t("update.stageDownloading")
                : updateLatestVersion
                  ? t("update.availableBadge", { version: updateLatestVersion })
                  : t("update.downloadUpdate")
            }
            aria-label={
              updateLatestVersion
                ? t("update.downloadVersion", { version: updateLatestVersion })
                : t("update.downloadUpdate")
            }
            className="w-full h-8 px-3 rounded-lg bg-[var(--danger)] text-white hover:brightness-110 active:scale-[0.98] shadow-[0_2px_10px_rgba(220,38,38,0.34)] transition-all duration-150 flex items-center justify-center gap-1.5 text-[12px] font-semibold cursor-pointer"
          >
            {updateInstalling ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
            ) : (
              <ArrowDownToLine className="w-3.5 h-3.5 shrink-0" />
            )}
            <span className="truncate">
              {updateLatestVersion
                ? t("update.downloadVersion", { version: updateLatestVersion })
                : t("update.downloadUpdate")}
            </span>
          </button>
        </div>
      )}

      {/* Minimal Footer */}
      <div className="px-4 py-3 border-t border-[var(--divider)] flex items-center justify-between text-[11px] text-[var(--muted)]">
        <span className="tabular-nums font-medium">v{appVersion}</span>
        <button
          type="button"
          onClick={onCycleTheme}
          title={`${t("settings.theme")}: ${
            themePref === "auto"
              ? t("settings.themeAuto")
              : themePref === "dark"
                ? t("settings.themeDark")
                : t("settings.themeLight")
          }`}
          aria-label={t("settings.theme")}
          className="p-1.5 rounded-md text-[var(--text-secondary)] hover:text-[var(--text)] hover:bg-[var(--surface-hover)] transition-all duration-200 hover:rotate-12 active:scale-90 cursor-pointer"
        >
          <span key={`${themePref}-${resolvedTheme}`} className="inline-flex nh-check-pop">
            {themePref === "auto" ? (
              <Monitor className="w-3.5 h-3.5" />
            ) : resolvedTheme === "dark" ? (
              <Sun className="w-3.5 h-3.5" />
            ) : (
              <Moon className="w-3.5 h-3.5" />
            )}
          </span>
        </button>
      </div>
    </aside>
  );
}
