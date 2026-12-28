import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { App } from "./App";
import { ConfirmDialog, CopyButton } from "./components/ui";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { LogsTab } from "./pages/activity/LogsTab";
import { DiagnosticsTab } from "./pages/activity/DiagnosticsTab";
import { SubscriptionsTab } from "./pages/rules/SubscriptionsTab";
import { SettingsPage } from "./pages/SettingsPage";
import { buildCaRuntimeHints, isWindowsCaRuntime } from "./pages/ProxyPage";
import { Sidebar } from "./components/layout/Sidebar";
import { UpdateModal } from "./components/modals/UpdateModal";
import { DEMO_SNAPSHOT } from "./services/demoData";
import { I18nContext, loadLocale, translate } from "./i18n";
import { createCoreLogStore } from "./state/logStore";
import type { LogEntry } from "./types/api";

describe("NetworkHelper Desktop UI", () => {
  it("renders minimal 5-item navigation with zero service/core install controls", async () => {
    const user = userEvent.setup();
    render(<App />);

    const nav = screen.getByRole("navigation", { name: "Primary" });
    const navButtons = within(nav).getAllByRole("button");
    expect(navButtons.map((b) => b.textContent)).toEqual([
      "Home",
      "Rules",
      "Proxy",
      "Activity",
      "Settings",
    ]);

    // Home shows Start and hides removed Preview/Restore/Probe buttons
    expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Preview Changes" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Probe" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore" })).not.toBeInTheDocument();

    // Check every page for absence of service/core installation UI
    for (const label of ["Home", "Rules", "Proxy", "Activity", "Settings"]) {
      await user.click(within(nav).getByRole("button", { name: label }));
      expect(document.body.textContent).not.toMatch(
        /Install.*Service|Uninstall.*Service|System Service Manager|Bundled Core|Bundled Service|Sidecar/i,
      );
    }
  });

  it("requires confirmation before restoring a hosts backup", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("tab", { name: /Backups/i }));
    const restoreButtons = screen.getAllByRole("button", { name: "Restore" });
    await user.click(restoreButtons[restoreButtons.length - 1]);

    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Restore hosts backup?")).toBeInTheDocument();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("validates whitespace-only fields in Rule Editor and supports Advanced options", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Add Rule" }));

    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByPlaceholderText("my-service"), "   ");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      within(dialog).getByText("ID, name, and at least one domain are required."),
    ).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Advanced options" }));
    expect(within(dialog).getByPlaceholderText("443")).toBeInTheDocument();
  });

  it("keeps Scheduler, Scheduled Speed Test, and Edge IP Auto-Update dirty states independent in Settings", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Settings" }));
    const saveButtons = (await screen.findAllByRole("button", { name: "Save" }));
    expect(saveButtons).toHaveLength(3);
    expect(saveButtons[0]).toBeDisabled();
    expect(saveButtons[1]).toBeDisabled();
    expect(saveButtons[2]).toBeDisabled();

    // Modify only Scheduler switch
    await user.click(screen.getByRole("switch", { name: "Auto-start" }));
    expect(saveButtons[0]).toBeEnabled();
    expect(saveButtons[1]).toBeDisabled();
    expect(saveButtons[2]).toBeDisabled();

    // Modify Scheduled Speed Test independently
    await user.click(screen.getByRole("switch", { name: "Apply fastest automatically" }));
    expect(saveButtons[1]).toBeEnabled();
    expect(saveButtons[2]).toBeDisabled();

    // Live speed test status metrics strip renders formatted throughput
    expect(screen.getByText(/Avg 14\.47 MB\/s · Peak 23\.94 MB\/s/)).toBeInTheDocument();

    // Theme Auto / Light / Dark switches data-theme cleanly
    await user.click(screen.getByRole("tab", { name: "Dark" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    await user.click(screen.getByRole("tab", { name: "Light" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
  });

  it("organizes rules into collapsible group drawers with tri-state group checkboxes", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Rules" }));

    // First group (Developer: 1/2 enabled -> mixed checkbox) is expanded by default
    const devGroupCheckbox = await screen.findByRole("checkbox", { name: "Developer" });
    expect(devGroupCheckbox).toHaveAttribute("aria-checked", "mixed");
    expect(screen.getByText("GitHub Core & API")).toBeInTheDocument();

    // Second group (Gaming) starts collapsed until clicked
    expect(screen.queryByText("Steam Store & Community")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Gaming\s+1\/1/i }));
    expect(screen.getByText("Steam Store & Community")).toBeInTheDocument();

    // Toggling the Gaming group checkbox disables its child rule
    const gamingCheckbox = screen.getByRole("checkbox", { name: "Gaming" });
    expect(gamingCheckbox).toHaveAttribute("aria-checked", "true");
    await user.click(gamingCheckbox);
    expect(gamingCheckbox).toHaveAttribute("aria-checked", "false");

    // Probe and Enable All / Disable All controls live under Rules
    expect(screen.getByRole("button", { name: "Probe" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Enable All" }));
    expect(screen.getByRole("button", { name: "Disable All" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Developer" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Disable All" }));
    expect(screen.getByRole("button", { name: "Enable All" })).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Developer" })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("displays all 6 CDN providers including Bunny CDN with public source metadata in Proxy", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Proxy" }));
    // CDN Edge IPs starts collapsed by default to keep Proxy clean
    const cdnToggle = await screen.findByRole("button", { name: /CDN Edge IPs/i });
    expect(cdnToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(cdnToggle);
    expect(screen.getByText("Cloudflare Edge IP")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh Public Lists" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh Cloudflare" })).toBeInTheDocument();
    expect(screen.getByText("Remote")).toBeInTheDocument();
    expect(screen.getByText("https://www.cloudflare.com/ips-v4")).toBeInTheDocument();

    const providerTabs = screen.getByRole("tablist", { name: "CDN Edge IPs" });
    for (const provider of [
      "Cloudflare",
      "Fastly",
      "AWS CloudFront",
      "Akamai",
      "Gcore",
      "Bunny CDN",
    ]) {
      expect(within(providerTabs).getByRole("tab", { name: new RegExp(provider) })).toBeInTheDocument();
    }

    // Bunny CDN shows public source URL, Remote origin, and per-provider refresh button
    await user.click(within(providerTabs).getByRole("tab", { name: /Bunny CDN/i }));
    expect(screen.getByText("Bunny CDN Edge IP")).toBeInTheDocument();
    expect(screen.getByText("https://api.bunny.net/system/edgeserverlist")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh Bunny CDN" })).toBeInTheDocument();

    // Akamai (built-in only, no public source URL) shows Built-in badge and omits per-provider refresh
    await user.click(within(providerTabs).getByRole("tab", { name: /Akamai/i }));
    expect(screen.getByText("Akamai Edge IP")).toBeInTheDocument();
    expect(screen.getByText("Built-in")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh Akamai" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh Public Lists" })).toBeInTheDocument();

    await user.click(within(providerTabs).getByRole("tab", { name: /Fastly/i }));
    expect(screen.getByText("Fastly Edge IP")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Refresh Fastly" })).toBeInTheDocument();

    // Reject invalid / private / CIDR edge IPs inline while preserving user input
    const ipInput = screen.getByPlaceholderText("e.g. 151.101.1.69");
    await user.type(ipInput, "192.168.1.1");
    await user.click(screen.getByRole("button", { name: "Add IP" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/valid public IPv4 or IPv6/i);
    expect(ipInput).toHaveValue("192.168.1.1");

    await user.clear(ipInput);
    await user.type(ipInput, "104.16.0.0/16");
    await user.click(screen.getByRole("button", { name: "Add IP" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/valid public IPv4 or IPv6/i);
    expect(ipInput).toHaveValue("104.16.0.0/16");
  });

  it("supports Manual Hosts Editor quick-add and saving on Home, and renders Speed column in Activity Diagnostics", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Open Edit Hosts tab on Home
    await user.click(screen.getByRole("tab", { name: "Edit Hosts" }));
    const editor = await screen.findByRole("textbox", { name: "Edit Hosts" });
    expect((editor as HTMLTextAreaElement).value).toContain("127.0.0.1 localhost");
    const saveBtn = screen.getByRole("button", { name: "Save" });
    expect(saveBtn).toBeDisabled();

    // Quick-Add validates bad IP first
    const ipInput = screen.getByLabelText(/IP \(e\.g\./i);
    const domainInput = screen.getByLabelText(/Domain \(e\.g\./i);
    await user.type(ipInput, "not-an-ip");
    await user.type(domainInput, "custom.example.com");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/valid IPv4 or IPv6/i);
    expect(saveBtn).toBeDisabled();

    // Valid quick-add appends entry and enables Save
    await user.clear(ipInput);
    await user.type(ipInput, "140.82.121.4");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect((editor as HTMLTextAreaElement).value).toContain("140.82.121.4 custom.example.com");
    expect(saveBtn).toBeEnabled();

    await user.click(saveBtn);
    expect(await screen.findByText("Hosts saved")).toBeInTheDocument();
    expect(saveBtn).toBeDisabled();

    // Activity -> Diagnostics displays Speed column with MB/s and KB/s values
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByRole("columnheader", { name: "Speed" })).toBeInTheDocument();
    expect(screen.getByText("12.16 MB/s")).toBeInTheDocument();
    expect(screen.getByText("743 KB/s")).toBeInTheDocument();
    expect(screen.getByText("23.94 MB/s")).toBeInTheDocument();
  });

  it("transitions Home between Not Enabled / Start and Activated / Update + Stop", async () => {
    const user = userEvent.setup();
    render(<App />);

    expect(screen.getByText("Not Enabled")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start" }));

    expect(await screen.findByText("Activated")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restore mappings" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Restore mappings" }));
    expect(await screen.findByText("Not Enabled")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
  });

  it("blocks CARemove and Real SNI while SNI Guard is enabled, and validates duplicate rule IDs and numeric drafts", async () => {
    const user = userEvent.setup();
    render(<App />);

    // In default combined mode (sniGuard=true), Real SNI and Remove CA must be disabled
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    expect(await screen.findByRole("tab", { name: "Real" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();

    // Duplicate rule ID rejected in Rule Editor when creating a new rule
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Add Rule" }));
    const editor = screen.getByRole("dialog");
    await user.type(within(editor).getByPlaceholderText("my-service"), "github-core");
    await user.type(within(editor).getByPlaceholderText("My Service"), "Dup GitHub");
    await user.type(within(editor).getByPlaceholderText(/example\.com/i), "dup.example.com");
    await user.click(within(editor).getByRole("button", { name: "Save" }));
    expect(within(editor).getByText("A rule with this ID already exists.")).toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Filtering a group keeps unfiltered group checkbox counts (Developer has 1/2 enabled)
    await user.type(screen.getByPlaceholderText("Filter rules or domains…"), "github.com");
    expect(screen.getByRole("checkbox", { name: "Developer" })).toHaveAttribute(
      "aria-checked",
      "mixed",
    );

    // Numeric interval inputs in Settings hold string drafts without snapping mid-edit
    await user.click(screen.getByRole("button", { name: "Settings" }));
    const refreshInput = await screen.findByLabelText("Refresh interval (sec)");
    await user.clear(refreshInput);
    expect(refreshInput).toHaveValue(null);
    await user.type(refreshInput, "900");
    expect(refreshInput).toHaveValue(900);
  });

  it("prompts to install the HTTPS certificate before enabling SNI Proxy", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Switch to Hosts Optimize so SNI Proxy can be stopped, then remove cert trust
    const hostsOptTab = screen.getByRole("tab", { name: "Hosts Optimize" });
    await user.click(hostsOptTab);
    await vi.waitFor(() => expect(hostsOptTab).toHaveAttribute("aria-selected", "true"));
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("switch", { name: "SNI Guard Proxy" }));
    await vi.waitFor(() =>
      expect(screen.getByRole("switch", { name: "SNI Guard Proxy" })).toHaveAttribute(
        "aria-checked",
        "false",
      ),
    );

    await user.click(screen.getByRole("button", { name: "Remove" }));
    const removeDialog = screen.getByRole("dialog");
    await user.click(within(removeDialog).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Not Trusted")).toBeInTheDocument();

    // Turning SNI Proxy on without trusted cert opens the certificate prompt
    await user.click(screen.getByRole("switch", { name: "SNI Guard Proxy" }));
    const certDialog = screen.getByRole("dialog");
    expect(within(certDialog).getByText("Install HTTPS Certificate")).toBeInTheDocument();

    // Canceling keeps SNI Proxy off
    await user.click(within(certDialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("switch", { name: "SNI Guard Proxy" })).toHaveAttribute(
      "aria-checked",
      "false",
    );

    // Confirming installs certificate trust and turns SNI Proxy on
    await user.click(screen.getByRole("switch", { name: "SNI Guard Proxy" }));
    const confirmCertDialog = screen.getByRole("dialog");
    await user.click(within(confirmCertDialog).getByRole("button", { name: "Install & Enable" }));
    expect(await screen.findByText("Trusted")).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "SNI Guard Proxy" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("supports Detailed Logging filters (Debug, component, structured fields search) and Core/Desktop source switcher", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Activity" }));
    await user.click(await screen.findByRole("tab", { name: "Logs" }));

    // Logging controls & metadata render cleanly
    expect(screen.getByRole("tablist", { name: "Log Source" })).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "Verbosity" })).toBeInTheDocument();
    expect(screen.getByText(/core\.log/)).toBeInTheDocument();
    expect(screen.getByText("48.0 KB")).toBeInTheDocument();
    expect(screen.getByText("Buffer 6/2000")).toBeInTheDocument();
    expect(screen.getByText("412 total")).toBeInTheDocument();

    // Structured fields render inline as key=value badges
    expect(screen.getAllByTitle("ruleId=github-core")).toHaveLength(2);
    expect(screen.getAllByTitle("latencyMs=31.4")).toHaveLength(2);
    expect(screen.getByTitle("durationMs=412")).toBeInTheDocument();

    // Debug level filter pill narrows to debug entries only
    await user.click(screen.getByRole("button", { name: /^Debug/ }));
    expect(screen.getByText("Evaluated candidate TCP/TLS handshake timings")).toBeInTheDocument();
    expect(screen.getByText("Updated SNI upstream pool for loopback routing")).toBeInTheDocument();
    expect(
      screen.queryByText("Starting scheduled probe across 3 enabled rules"),
    ).not.toBeInTheDocument();

    // Dynamic component filter narrows to proxy entries only
    const compSelect = screen.getByRole("combobox", { name: "Filter by component" });
    await user.selectOptions(compSelect, "proxy");
    expect(screen.getByText("Updated SNI upstream pool for loopback routing")).toBeInTheDocument();
    expect(
      screen.queryByText("Evaluated candidate TCP/TLS handshake timings"),
    ).not.toBeInTheDocument();

    // Reset filters and verify search matches structured fields (ip value)
    await user.selectOptions(compSelect, "");
    await user.click(screen.getByRole("button", { name: /^All/ }));
    const searchInput = screen.getByRole("textbox", { name: "Search…" });
    await user.type(searchInput, "140.82.121.4");
    expect(screen.getByText("Evaluated candidate TCP/TLS handshake timings")).toBeInTheDocument();
    expect(screen.getByText("Rule candidate selected")).toBeInTheDocument();
    expect(
      screen.queryByText("Starting scheduled probe across 3 enabled rules"),
    ).not.toBeInTheDocument();
    await user.clear(searchInput);

    // Toggling Persist to Disk updates demo state to Disk logging disabled
    await user.click(screen.getByRole("switch", { name: "Persist to Disk" }));
    expect(await screen.findByText("Disk logging disabled")).toBeInTheDocument();

    // Switch Log Source to Desktop -> displays desktop diagnostics and hides Core verbosity/Clear
    const sourceTabs = screen.getByRole("tablist", { name: "Log Source" });
    await user.click(within(sourceTabs).getByRole("tab", { name: "Desktop" }));
    expect(screen.getByText("Connected to local engine event stream")).toBeInTheDocument();
    expect(screen.getByText(/desktop\.log/)).toBeInTheDocument();
    expect(screen.queryByRole("tablist", { name: "Verbosity" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Clear" })).not.toBeInTheDocument();
  });

  it("traps Shift+Tab and loading-state Tab inside ConfirmDialog and preserves focus across stacked dialog handoff", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onConfirm = vi.fn();

    const { rerender } = render(
      <div>
        <button type="button">Outside Background Button</button>
        <ConfirmDialog
          open
          title="Confirm Action"
          description="Proceed with operation?"
          confirmLabel="Proceed"
          cancelLabel="Cancel"
          closeLabel="Close"
          onClose={onClose}
          onConfirm={onConfirm}
        />
      </div>,
    );

    const dialog = screen.getByRole("dialog");
    // Immediately after open, container is focused (no focusable body inputs); Shift+Tab must stay inside dialog!
    expect(document.activeElement).toBe(dialog);
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "Proceed" }));

    // When loading=true disables all buttons inside dialog, Tab & Shift+Tab stay trapped on container
    rerender(
      <div>
        <button type="button">Outside Background Button</button>
        <ConfirmDialog
          open
          loading
          title="Confirm Action"
          description="Proceed with operation?"
          confirmLabel="Proceed"
          cancelLabel="Cancel"
          closeLabel="Close"
          onClose={onClose}
          onConfirm={onConfirm}
        />
      </div>,
    );
    await user.keyboard("{Tab}");
    expect(document.activeElement).toBe(dialog);
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(document.activeElement).toBe(dialog);

    // Stacked dialog handoff: closing Dialog A while Dialog B is open does NOT steal focus from Dialog B
    const bgBtn = screen.getByRole("button", { name: "Outside Background Button" });
    rerender(
      <div>
        <button type="button">Outside Background Button</button>
        <ConfirmDialog
          open
          title="Dialog A"
          description="First"
          confirmLabel="OK A"
          cancelLabel="Cancel A"
          onClose={onClose}
          onConfirm={onConfirm}
        />
        <ConfirmDialog
          open
          title="Dialog B"
          description="Second"
          confirmLabel="OK B"
          cancelLabel="Cancel B"
          onClose={onClose}
          onConfirm={onConfirm}
        />
      </div>,
    );
    const dialogs = screen.getAllByRole("dialog");
    expect(dialogs).toHaveLength(2);
    const dialogB = dialogs[1];
    expect(dialogB.contains(document.activeElement)).toBe(true);

    rerender(
      <div>
        <button type="button">Outside Background Button</button>
        <ConfirmDialog
          open={false}
          title="Dialog A"
          description="First"
          confirmLabel="OK A"
          cancelLabel="Cancel A"
          onClose={onClose}
          onConfirm={onConfirm}
        />
        <ConfirmDialog
          open
          title="Dialog B"
          description="Second"
          confirmLabel="OK B"
          cancelLabel="Cancel B"
          onClose={onClose}
          onConfirm={onConfirm}
        />
      </div>,
    );
    expect(document.activeElement).not.toBe(bgBtn);
    expect(screen.getByRole("dialog").contains(document.activeElement)).toBe(true);
  });

  it("auto-scrolls LogsTab via container scrollTop, pauses on scroll-up, isolates logStore renders, and shows droppedCount", async () => {
    const user = userEvent.setup();
    const makeLogs = (startSeq: number, count: number): LogEntry[] =>
      Array.from({ length: count }, (_, i) => ({
        seq: startSeq + i,
        timestamp: "2026-12-06T10:00:00Z",
        level: "info",
        component: "core",
        message: `Log line #${startSeq + i}`,
      }));

    const ctxVal = {
      locale: "en-US" as const,
      setLocale: () => {},
      t: (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
        translate("en-US", key, vars),
    };

    const store = createCoreLogStore(makeLogs(1, 500));
    let parentRenders = 0;
    function Harness() {
      parentRenders += 1;
      return (
        <I18nContext.Provider value={ctxVal}>
          <LogsTab
            logStore={store}
            desktopLogs={{
              entries: [],
              ringCount: 0,
              ringCap: 500,
              fileSize: 0,
              droppedCount: 7,
            }}
            logging={undefined}
            isDesktop={false}
            onRefreshCore={async () => {}}
            onRefreshDesktop={async () => {}}
            onClearCore={async () => {}}
            onUpdateLogging={async () => {}}
            onOpenLogsFolder={async () => {}}
            onExportReport={async () => {}}
          />
        </I18nContext.Provider>
      );
    }

    render(<Harness />);
    expect(parentRenders).toBe(1);

    const consoleEl = screen.getByTestId("logs-console");
    let scrollHeight = 2000;
    Object.defineProperty(consoleEl, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(consoleEl, "clientHeight", {
      configurable: true,
      value: 400,
    });

    // Streaming a new entry advances scrollTop to scrollHeight without re-rendering Harness
    scrollHeight = 2400;
    act(() => {
      store.appendEntry({
        seq: 501,
        timestamp: "2026-12-06T10:00:01Z",
        level: "info",
        component: "core",
        message: "Log line #501",
      });
    });
    expect(parentRenders).toBe(1);
    expect(screen.getByText("Log line #501")).toBeInTheDocument();
    expect(consoleEl.scrollTop).toBe(2400);

    // Scrolling up pauses auto-scroll and shows Resume auto-scroll button
    consoleEl.scrollTop = 100;
    fireEvent.scroll(consoleEl);
    const resumeBtn = await screen.findByRole("button", { name: "Resume auto-scroll" });
    scrollHeight = 2800;
    act(() => {
      store.appendEntry({
        seq: 502,
        timestamp: "2026-12-06T10:00:02Z",
        level: "info",
        component: "core",
        message: "Log line #502",
      });
    });
    expect(consoleEl.scrollTop).toBe(100);

    // Clicking Resume jumps back to bottom
    await user.click(resumeBtn);
    expect(consoleEl.scrollTop).toBe(2800);

    // Switching to Desktop logs displays droppedCount badge
    const sourceTabs = screen.getByRole("tablist", { name: "Log Source" });
    await user.click(within(sourceTabs).getByRole("tab", { name: "Desktop" }));
    expect(screen.getByText("7 dropped")).toBeInTheDocument();
  });

  it("validates strict RuleEditorModal ports, guards CopyButton empty/failure states, and localizes ErrorBoundary", async () => {
    const user = userEvent.setup();

    // 1. Strict port validation in RuleEditorModal rejects "443xyz", "abc", and "70000"
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Add Rule" }));
    const dialog = screen.getByRole("dialog");
    await user.type(within(dialog).getByPlaceholderText("my-service"), "strict-port-test");
    await user.type(within(dialog).getByPlaceholderText("My Service"), "Strict Port");
    await user.type(within(dialog).getByPlaceholderText(/example\.com/i), "port.example.com");
    await user.click(within(dialog).getByRole("button", { name: "Advanced options" }));

    const portInput = within(dialog).getByPlaceholderText("443");
    for (const badPort of ["443xyz", "abc", "0", "70000"]) {
      await user.clear(portInput);
      await user.type(portInput, badPort);
      await user.click(within(dialog).getByRole("button", { name: "Save" }));
      expect(within(dialog).getByRole("alert")).toHaveTextContent(
        /Port must be an integer between 1 and 65535/i,
      );
    }
    await user.clear(portInput);
    await user.type(portInput, "8443");
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // 2. CopyButton disabled when empty and does NOT claim "Copied" on clipboard write failure
    const failingClipboard = {
      writeText: vi.fn().mockRejectedValue(new Error("clipboard denied")),
    };
    const origClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", { value: failingClipboard, configurable: true });
    try {
      render(
        <div>
          <CopyButton text="" label="Empty Copy" copiedLabel="Copied" />
          <CopyButton text="secret-text" label="Fail Copy" copiedLabel="Copied" />
        </div>,
      );
      expect(screen.getByRole("button", { name: "Empty Copy" })).toBeDisabled();
      const failBtn = screen.getByRole("button", { name: "Fail Copy" });
      await user.click(failBtn);
      expect(failingClipboard.writeText).toHaveBeenCalledWith("secret-text");
      expect(screen.queryByText("Copied")).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: origClipboard, configurable: true });
    }

    // 3. ErrorBoundary renders localized Chinese UI when nh.locale is zh-CN
    await loadLocale("zh-CN");
    localStorage.setItem("nh.locale", "zh-CN");
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const Crash = () => {
      throw new Error("");
    };
    try {
      render(
        <ErrorBoundary>
          <Crash />
        </ErrorBoundary>,
      );
      expect(screen.getByText("界面渲染错误")).toBeInTheDocument();
      expect(screen.getByText("发生意外渲染错误")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "重新加载界面" })).toBeInTheDocument();
    } finally {
      errSpy.mockRestore();
      localStorage.clear();
    }
  });

  it("keeps manual Check for Updates in Settings (never in the bottom-left sidebar) and persists auto-install preference", async () => {
    localStorage.clear();
    const user = userEvent.setup();
    render(<App />);

    // Bottom-left sidebar shows version without any manual Check for Updates or Download button when no update is available
    const sidebar = screen.getByRole("complementary");
    expect(within(sidebar).getByText("v1.11.1")).toBeInTheDocument();
    expect(within(sidebar).queryByRole("button", { name: /Check for Updates/i })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole("button", { name: /Download/i })).not.toBeInTheDocument();

    // Manual Check for Updates lives inside Settings -> Software Updates
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(await screen.findByText("Auto-checks on startup")).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Check for updates on startup" }),
    ).toHaveAttribute("aria-checked", "true");

    const checkBtn = screen.getByRole("button", { name: "Check for Updates" });
    await user.click(checkBtn);

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Software Updates")).toBeInTheDocument();
    expect(await within(dialog).findByText("Up to date")).toBeInTheDocument();

    // Auto-install preference stays in Settings (not duplicated inside UpdateModal)
    expect(
      within(dialog).queryByRole("switch", {
        name: "Automatically download & install updates",
      }),
    ).not.toBeInTheDocument();

    // Only the header X close button exists
    const closeButtons = within(dialog).getAllByRole("button", { name: "Close" });
    expect(closeButtons).toHaveLength(1);
    await user.click(closeButtons[0]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Auto-install switch lives in Settings -> Software Updates and persists to localStorage
    const autoInstallSwitch = screen.getByRole("switch", {
      name: "Automatically download & install updates",
    });
    expect(autoInstallSwitch).toHaveAttribute("aria-checked", "false");
    await user.click(autoInstallSwitch);
    expect(localStorage.getItem("nh.autoInstallUpdates")).toBe("true");
    expect(autoInstallSwitch).toHaveAttribute("aria-checked", "true");

    localStorage.clear();
  });

  it("keeps Settings Download Update clickable while installing, wraps SettingRow actions, and tracks concurrent busy keys independently", async () => {
    const user = userEvent.setup();
    const ctxVal = {
      locale: "en-US" as const,
      setLocale: () => {},
      t: (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
        translate("en-US", key, vars),
    };

    // 1. SettingsPage: Download Update stays enabled (clickable) with spinning icon when updateInstalling=true
    //    and SettingRow + action container include flex-wrap for narrow 920px viewports.
    const onOpenUpdateDownload = vi.fn();
    const { unmount: unmountSettings } = render(
      <I18nContext.Provider value={ctxVal}>
        <SettingsPage
          snapshot={DEMO_SNAPSHOT}
          themePref="auto"
          onChangeTheme={() => {}}
          accent="blue"
          onChangeAccent={() => {}}
          locale="en-US"
          onChangeLocale={async () => {}}
          onSaveScheduler={async () => {}}
          onSaveSpeedTest={async () => {}}
          onRunSpeedTestNow={async () => {}}
          onSaveIpUpdate={async () => {}}
          onRunIpUpdateNow={async () => {}}
          appVersion="1.5.7"
          updateChecking={false}
          updateInstalling={true}
          updateInfo={{
            currentVersion: "1.5.7",
            latestVersion: "1.6.0",
            updateAvailable: true,
            checksumProvided: true,
            checksumVerified: false,
            signatureVerified: false,
            canDownload: true,
            canAutoInstall: true,
            checkedAt: "2026-12-10T10:05:00Z",
            noReleaseYet: false,
          }}
          autoInstallUpdates={false}
          onChangeAutoInstallUpdates={() => {}}
          onCheckUpdates={() => {}}
          onOpenUpdateDownload={onOpenUpdateDownload}
        />
      </I18nContext.Provider>,
    );
    const dlBtn = screen.getByRole("button", { name: "Download Update" });
    expect(dlBtn).toBeEnabled();
    expect(dlBtn.querySelector("svg")?.getAttribute("class")).toContain("animate-spin");
    expect(dlBtn.parentElement?.className).toContain("flex-wrap");
    expect(dlBtn.parentElement?.className).toContain("justify-end");
    expect(dlBtn.parentElement?.parentElement?.className).toContain("flex-wrap");
    await user.click(dlBtn);
    expect(onOpenUpdateDownload).toHaveBeenCalledTimes(1);
    unmountSettings();

    // 2. SubscriptionsTab: concurrent per-row syncs track busy state independently in a Set
    const resolvers: Record<string, () => void> = {};
    const onSyncSub = vi.fn(
      (id: string) =>
        new Promise<void>((resolve) => {
          resolvers[id] = resolve;
        }),
    );
    const subSnap = {
      ...DEMO_SNAPSHOT,
      subscriptions: [
        {
          id: "sub-a",
          name: "Sub A",
          url: "https://example.com/a.yaml",
          enabled: true,
          updateIntervalSec: 3600,
          autoApply: false,
          ruleCount: 2,
        },
        {
          id: "sub-b",
          name: "Sub B",
          url: "https://example.com/b.yaml",
          enabled: true,
          updateIntervalSec: 3600,
          autoApply: false,
          ruleCount: 3,
        },
      ],
    };
    const { unmount: unmountSubs } = render(
      <I18nContext.Provider value={ctxVal}>
        <SubscriptionsTab
          snapshot={subSnap}
          onUpsertSub={async () => {}}
          onToggleSub={async () => {}}
          onDeleteSub={async () => {}}
          onPreviewSub={async () => undefined}
          onSyncSub={onSyncSub}
          onSyncAll={async () => {}}
        />
      </I18nContext.Provider>,
    );
    const syncButtons = screen.getAllByRole("button", { name: "Sync" });
    expect(syncButtons).toHaveLength(2);
    await user.click(syncButtons[0]);
    await user.click(syncButtons[1]);
    expect(syncButtons[0]).toBeDisabled();
    expect(syncButtons[1]).toBeDisabled();
    // Completing Sub A must NOT clear Sub B's loading/disabled state!
    await act(async () => {
      resolvers["sub-a"]();
    });
    await vi.waitFor(() => {
      expect(syncButtons[0]).toBeEnabled();
    });
    expect(syncButtons[1]).toBeDisabled();
    await act(async () => {
      resolvers["sub-b"]();
    });
    await vi.waitFor(() => {
      expect(syncButtons[1]).toBeEnabled();
    });
    unmountSubs();

    // 3. DiagnosticsTab: concurrent doctor + probe track busy state independently in a Set
    let resolveDoctor!: () => void;
    let resolveProbe!: () => void;
    render(
      <I18nContext.Provider value={ctxVal}>
        <DiagnosticsTab
          snapshot={DEMO_SNAPSHOT}
          doctor={null}
          health={null}
          resolvers={[]}
          jobRunning={false}
          onRunProbe={() => new Promise<void>((r) => { resolveProbe = r; })}
          onRunHealth={async () => {}}
          onRunCheckup={() => new Promise<void>((r) => { resolveDoctor = r; })}
          onTestDns={async () => {}}
        />
      </I18nContext.Provider>,
    );
    const probeBtn = screen.getByRole("button", { name: "Probe" });
    const checkupBtn = screen.getByRole("button", { name: "System Checkup" });
    await user.click(probeBtn);
    await user.click(checkupBtn);
    expect(probeBtn).toBeDisabled();
    expect(checkupBtn).toBeDisabled();
    await act(async () => {
      resolveProbe();
    });
    await vi.waitFor(() => {
      expect(probeBtn).toBeEnabled();
    });
    expect(checkupBtn).toBeDisabled();
    await act(async () => {
      resolveDoctor();
    });
    await vi.waitFor(() => {
      expect(checkupBtn).toBeEnabled();
    });
  });

  it("syncs SettingsPage baseVersion and keeps Save retryable when onSaveSpeedTest returns partial runtime-apply failure", async () => {
    const user = userEvent.setup();
    const ctxVal = {
      locale: "en-US" as const,
      setLocale: () => {},
      t: (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
        translate("en-US", key, vars),
    };
    const snap = structuredClone(DEMO_SNAPSHOT);
    snap.configVersion = 20;
    const onSaveSpeedTest = vi
      .fn()
      .mockResolvedValueOnce({
        status: "partial",
        version: 21,
        values: { enabled: false, intervalSec: 3600, applyOnSuccess: false },
        error: "worker busy",
      })
      .mockResolvedValueOnce({
        status: "saved",
        version: 21,
        values: { enabled: false, intervalSec: 3600, applyOnSuccess: false },
      });

    render(
      <I18nContext.Provider value={ctxVal}>
        <SettingsPage
          snapshot={snap}
          themePref="auto"
          onChangeTheme={() => {}}
          accent="blue"
          onChangeAccent={() => {}}
          locale="en-US"
          onChangeLocale={async () => {}}
          onSaveScheduler={async () => {}}
          onSaveSpeedTest={onSaveSpeedTest}
          onRunSpeedTestNow={async () => {}}
          onSaveIpUpdate={async () => {}}
          onRunIpUpdateNow={async () => {}}
          appVersion="1.5.7"
          updateChecking={false}
          updateInstalling={false}
          updateInfo={null}
          autoInstallUpdates={false}
          onChangeAutoInstallUpdates={() => {}}
          onCheckUpdates={() => {}}
          onOpenUpdateDownload={() => {}}
        />
      </I18nContext.Provider>,
    );

    const saveButtons = screen.getAllByRole("button", { name: "Save" });
    await user.click(screen.getByRole("switch", { name: "Scheduled Speed Test" }));
    expect(saveButtons[1]).toBeEnabled();

    await user.click(saveButtons[1]);
    expect(onSaveSpeedTest).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ baseVersion: 20 }),
    );
    expect(
      await screen.findByText(/Settings saved, but applying runtime changes failed: worker busy/i),
    ).toBeInTheDocument();
    // Save button remains enabled for retry, and next click MUST send updated baseVersion 21!
    expect(saveButtons[1]).toBeEnabled();

    await user.click(saveButtons[1]);
    expect(onSaveSpeedTest).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ baseVersion: 21 }),
    );
    await vi.waitFor(() => {
      expect(saveButtons[1]).toBeDisabled();
    });
  });

  it("places compact primary download icon button immediately left of theme switch and keeps UpdateModal minimal", async () => {
    const user = userEvent.setup();
    const ctxVal = {
      locale: "en-US" as const,
      setLocale: () => {},
      t: (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
        translate("en-US", key, params),
    };

    const { rerender } = render(
      <I18nContext.Provider value={ctxVal}>
        <Sidebar
          activePage="home"
          onNavigate={() => {}}
          appVersion="1.7.0"
          themePref="auto"
          resolvedTheme="dark"
          onCycleTheme={() => {}}
          updateAvailable={true}
          updateLatestVersion="1.7.1"
          onOpenUpdateDownload={() => {}}
        />
      </I18nContext.Provider>,
    );

    const downloadBtn = screen.getByRole("button", { name: "Download v1.7.1" });
    const themeBtn = screen.getByRole("button", { name: "Theme" });
    expect(downloadBtn.className).toContain("bg-[var(--primary)]");
    expect(downloadBtn.className).not.toContain("bg-[var(--danger)]");
    // Compact icon-only button sits directly to the left of the theme toggle inside the same footer action group
    expect(downloadBtn.textContent?.trim()).toBe("");
    expect(downloadBtn.parentElement).toBe(themeBtn.parentElement);
    expect(downloadBtn.nextElementSibling).toBe(themeBtn);

    rerender(
      <I18nContext.Provider value={ctxVal}>
        <UpdateModal
          open={true}
          appVersion="1.7.0"
          checking={false}
          installing={false}
          updateInfo={{
            currentVersion: "1.7.0",
            latestVersion: "1.7.1",
            updateAvailable: true,
            releaseName: "v1.7.1",
            releaseNotes:
              "<!-- Release notes generated using configuration in .github/release.yml at v1.7.1 -->\n\n\n## What's Changed\n- Fix `sniGuard` race in [#42](https://github.com/Codfish789/NetworkHelper-Desktop/pull/42)\n- Escape <img src=x onerror=alert(1)> safely\n\n**Full Changelog**: https://github.com/Codfish789/NetworkHelper-Desktop/compare/v1.7.0...v1.7.1",
            releaseUrl: "https://github.com/Codfish789/NetworkHelper-Desktop/releases/tag/v1.7.1",
            publishedAt: "2026-12-21T13:40:00Z",
            assetName: "NetworkHelper.Desktop_1.7.1_x64-setup.exe",
            assetSize: 18_874_368,
            sha256: "79e397b712df1234567890abcdef1234567890abcdef1234567890abcdef1234",
            checksumProvided: true,
            checksumVerified: false,
            signatureVerified: true,
            canDownload: true,
            canAutoInstall: true,
            checkedAt: "2026-12-21T14:00:00Z",
            noReleaseYet: false,
          }}
          updateError={null}
          progress={null}
          onCheckNow={async () => {}}
          onDownloadAndInstall={async () => {}}
          onClose={() => {}}
        />
      </I18nContext.Provider>,
    );

    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).not.toContain("NetworkHelper.Desktop_1.7.1_x64-setup.exe");
    expect(within(dialog).queryByText(/Signature verified/)).not.toBeInTheDocument();
    expect(within(dialog).queryByText(/SHA-256/)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("switch")).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole("button", { name: "Close" })).toHaveLength(1);

    // Release notes are collapsed by default with animated collapsible container
    const notesToggle = within(dialog).getByRole("button", { name: "Release Notes" });
    expect(notesToggle).toHaveAttribute("aria-expanded", "false");
    const panelId = notesToggle.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const notesPanel = document.getElementById(panelId!);
    expect(notesPanel).toHaveAttribute("data-open", "false");
    expect(notesPanel).toHaveAttribute("aria-hidden", "true");

    // Expanding flips data-open / aria-hidden and reveals formatted Markdown with HTML comments stripped and raw HTML escaped
    await user.click(notesToggle);
    expect(notesToggle).toHaveAttribute("aria-expanded", "true");
    expect(notesPanel).toHaveAttribute("data-open", "true");
    expect(notesPanel).toHaveAttribute("aria-hidden", "false");
    expect(dialog.textContent).not.toContain("<!--");
    expect(dialog.textContent).not.toContain("**Full Changelog**");
    expect(within(dialog).getByText("Full Changelog")).toBeInTheDocument();
    expect(within(dialog).getByText("v1.7.0...v1.7.1")).toBeInTheDocument();
    expect(within(dialog).getByText("#42")).toBeInTheDocument();
    expect(within(dialog).getByText("sniGuard")).toBeInTheDocument();
    expect(within(dialog).getByText(/<img src=x onerror=alert\(1\)>/)).toBeInTheDocument();
    expect(dialog.querySelector("img")).toBeNull();
  });

  it("generates OS-aware CA runtime trust snippets for Windows PowerShell and POSIX shells", async () => {
    const user = userEvent.setup();

    expect(isWindowsCaRuntime("C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem", "windows")).toBe(
      true,
    );
    expect(isWindowsCaRuntime("/var/lib/networkhelper-core/ca/root-ca.pem", "linux")).toBe(false);
    expect(isWindowsCaRuntime("/Library/Application Support/NetworkHelper/core/ca/root-ca.pem", "darwin")).toBe(
      false,
    );
    expect(isWindowsCaRuntime("C:\\Users\\test\\root-ca.pem")).toBe(true);

    const winHints = buildCaRuntimeHints("C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem", true);
    expect(winHints.map((h) => h.cmd)).toEqual([
      '$env:REQUESTS_CA_BUNDLE = "C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem"',
      '$env:NODE_EXTRA_CA_CERTS = "C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem"',
      '$env:SSL_CERT_FILE = "C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem"',
      'git config --global http.sslCAInfo "C:\\ProgramData\\NetworkHelper\\core\\ca\\root-ca.pem"',
      '{"policies":{"Certificates":{"ImportEnterpriseRoots":true}}}',
    ]);

    const posixHints = buildCaRuntimeHints("/var/lib/networkhelper-core/ca/root-ca.pem", false);
    expect(posixHints.map((h) => h.cmd)).toEqual([
      'export REQUESTS_CA_BUNDLE="/var/lib/networkhelper-core/ca/root-ca.pem"',
      'export NODE_EXTRA_CA_CERTS="/var/lib/networkhelper-core/ca/root-ca.pem"',
      'export SSL_CERT_FILE="/var/lib/networkhelper-core/ca/root-ca.pem"',
      'git config --global http.sslCAInfo "/var/lib/networkhelper-core/ca/root-ca.pem"',
      '{"policies":{"Certificates":{"ImportEnterpriseRoots":true}}}',
    ]);

    // Proxy page renders PowerShell env snippets for the Windows demo CA path
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: /Dev Tools & Browser CA Trust/i }));
    expect(screen.getByText(/\$env:NODE_EXTRA_CA_CERTS = "/)).toBeInTheDocument();
    expect(screen.getByText(/\$env:REQUESTS_CA_BUNDLE = "/)).toBeInTheDocument();
    expect(screen.getByText(/\$env:SSL_CERT_FILE = "/)).toBeInTheDocument();
  });

  it("supports Test a Domain URL extraction + remediation, Doctor one-click fixes, Zero-MITM passthrough, per-rule Probe/overrides, Setup Guide, and Backup Export/Import", async () => {
    const user = userEvent.setup();
    render(<App />);

    // 1. Proxy: switch to Zero-MITM passthrough — shows compact caption and unblocks CA removal even while SNI Guard is on
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("tab", { name: "Zero-MITM" }));
    expect(
      await screen.findByText(/Zero-MITM passthrough active/i),
    ).toBeInTheDocument();
    const removeCaBtn = screen.getByRole("button", { name: "Remove" });
    expect(removeCaBtn).toBeEnabled();
    // Remove CA trust in Demo mode, then verify Zero-MITM badge shows without triggering CA install modal on Start/Mode switch
    await user.click(removeCaBtn);
    const removeDialog = screen.getByRole("dialog");
    await user.click(within(removeDialog).getByRole("button", { name: "Remove" }));
    expect(await screen.findByText("Optional (Zero-MITM)")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Home" }));
    expect(screen.getByText("Zero-MITM")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Start" }));
    // Must NOT pop open CA install confirmation dialog when strategy is Zero-MITM passthrough!
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // 2. Rules: per-rule Probe is enabled even on disabled rules, and RuleEditor accepts *.example.com + URL extraction + overrides
    await user.click(screen.getByRole("button", { name: "Rules" }));
    const disabledRuleProbe = await screen.findByRole("button", { name: "Probe Docker Hub Registry" });
    expect(disabledRuleProbe).toBeEnabled();

    await user.click(screen.getByRole("button", { name: "Add Rule" }));
    const ruleDialog = screen.getByRole("dialog");
    await user.type(within(ruleDialog).getByLabelText("Rule ID"), "wildcard-test");
    await user.type(within(ruleDialog).getByLabelText("Display Name"), "Wildcard Test");
    await user.click(within(ruleDialog).getByLabelText(/Domains/i));
    await user.paste("https://GitHub.com/foo/bar\n*.example.com");
    await user.click(within(ruleDialog).getByRole("button", { name: "Advanced options" }));
    await user.selectOptions(within(ruleDialog).getByLabelText("Mode Override"), "combined");
    await user.selectOptions(
      within(ruleDialog).getByLabelText("SNI Strategy Override"),
      "passthrough",
    );
    await user.selectOptions(within(ruleDialog).getByLabelText("CDN Provider"), "cloudflare");
    await user.selectOptions(within(ruleDialog).getByLabelText("TLS Verification"), "off");
    await user.click(within(ruleDialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Rule saved")).toBeInTheDocument();

    // 3. Activity -> Diagnostics: Test a Domain extracts hostname from URL, shows 5 strategies & one-click remediation
    await user.click(screen.getByRole("button", { name: "Activity" }));
    const diagInput = await screen.findByLabelText("Test a Domain");
    await user.click(diagInput);
    await user.paste("https://blocked.example.com/path?x=1");
    await user.click(screen.getByRole("button", { name: "Diagnose" }));
    expect(await screen.findByText("SNI Blocked")).toBeInTheDocument();
    expect(diagInput).toHaveValue("blocked.example.com");
    expect(screen.getByText("SNI Strategy Matrix")).toBeInTheDocument();
    const fixBtn = screen.getByRole("button", { name: "Switch to Zero-MITM" });
    await user.click(fixBtn);
    expect(await screen.findByText("Recommended fix applied")).toBeInTheDocument();

    // 4. Settings: Backup & Restore + Setup Guide wizard (no extra Save buttons, zero forbidden copy)
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect((await screen.findAllByRole("button", { name: "Save" }))).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Export Backup" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import Backup" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Setup Guide" }));
    const wizard = screen.getByRole("dialog");
    expect(within(wizard).getByText("Welcome to NetworkHelper")).toBeInTheDocument();
    expect(within(wizard).getByText("Environment Check")).toBeInTheDocument();
    await user.click(within(wizard).getByRole("button", { name: "Next" }));
    expect(within(wizard).getByText("Choose Your Scenario")).toBeInTheDocument();
    // The demo catalog contains Gaming and Developer rules, but no media rules.
    await user.click(within(wizard).getByRole("radio", { name: /Gaming/i }));
    await user.click(within(wizard).getByRole("button", { name: "Next" }));
    expect(within(wizard).getByText("Choose Protection Mode")).toBeInTheDocument();
    expect(within(wizard).getByText(/Zero-MITM Passthrough/i)).toBeInTheDocument();
    await user.click(within(wizard).getByRole("button", { name: "Start Acceleration" }));
    expect(await screen.findByText("Setup completed")).toBeInTheDocument();

    // Forbidden service/core install copy must NEVER appear
    expect(document.body.textContent).not.toMatch(
      /Install.*Service|Uninstall.*Service|System Service Manager|Bundled Core|Bundled Service|Sidecar/i,
    );
  });

  it("renders contextual one-click Doctor remediation buttons for warn/fail checkup items", async () => {
    const user = userEvent.setup();
    const onDoctorRemediate = vi.fn().mockResolvedValue(undefined);
    const ctxVal = {
      locale: "en-US" as const,
      setLocale: () => {},
      t: (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
        translate("en-US", key, vars),
    };
    const stoppedSnap = structuredClone(DEMO_SNAPSHOT);
    stoppedSnap.proxy.running = false;

    render(
      <I18nContext.Provider value={ctxVal}>
        <DiagnosticsTab
          snapshot={stoppedSnap}
          doctor={{
            checkedAt: "2026-12-22T09:00:00Z",
            problems: 2,
            warnings: 2,
            items: [
              { id: "ca-trust", name: "HTTPS Root CA", status: "warn", detail: "Untrusted" },
              { id: "proxy-state", name: "SNI Proxy", status: "fail", detail: "Stopped" },
              { id: "redirect", name: "Port Redirect", status: "warn", detail: "Not installed" },
              { id: "proxy-http-port", name: "HTTP Port 80", status: "fail", detail: "Port busy" },
            ],
          }}
          health={null}
          resolvers={[]}
          jobRunning={false}
          onRunProbe={async () => {}}
          onRunHealth={async () => {}}
          onRunCheckup={async () => {}}
          onTestDns={async () => {}}
          onDoctorRemediate={onDoctorRemediate}
        />
      </I18nContext.Provider>,
    );

    await user.click(screen.getByRole("button", { name: "Install Trust" }));
    await user.click(screen.getByRole("button", { name: "Start Proxy" }));
    await user.click(screen.getByRole("button", { name: "Install Redirect" }));
    await user.click(screen.getByRole("button", { name: "Disable HTTP :80" }));

    expect(onDoctorRemediate.mock.calls.map((c) => c[0])).toEqual([
      "ca_install",
      "proxy_start",
      "redirect_install",
      "disable_http_80",
    ]);
  });

  it("supports Phase-3 Proxy features: 8 built-in CDN providers, custom provider + feed URL, loopback-only Forward Proxy/Extra Ports/QUIC, and Firefox Enterprise Policy", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("button", { name: /CDN Edge IPs/i }));

    // All 8 built-in CDN providers appear
    const providerTabs = screen.getByRole("tablist", { name: "CDN Edge IPs" });
    for (const provider of [
      "Cloudflare",
      "Fastly",
      "AWS CloudFront",
      "Akamai",
      "Gcore",
      "Bunny CDN",
      "Google GFE",
      "Azure Front Door",
    ]) {
      expect(within(providerTabs).getByRole("tab", { name: new RegExp(provider) })).toBeInTheDocument();
    }

    // Add a custom CDN provider + HTTPS feed URL
    await user.click(screen.getByRole("button", { name: "Add Custom Provider" }));
    await user.type(screen.getByPlaceholderText("Provider ID (e.g. my-cdn)"), "my-edge");
    const feedInputs = screen.getAllByPlaceholderText("https://example.com/ips.txt");
    await user.click(feedInputs[0]);
    await user.paste("https://cdn.example.net/edge-ips.txt");
    const addButtons = screen.getAllByRole("button", { name: "Add Custom Provider" });
    await user.click(addButtons[addButtons.length - 1]);
    expect(await within(providerTabs).findByRole("tab", { name: /my-edge/i })).toBeInTheDocument();

    // Forward HTTP/SOCKS5 Proxy starts collapsed, then rejects non-loopback address and saves valid loopback + extra ports + QUIC toggle
    await user.click(screen.getByRole("button", { name: /Forward Proxy, Ports & QUIC/i }));
    const forwardInput = screen.getByLabelText("Forward HTTP/SOCKS5 listen (loopback)");
    await user.clear(forwardInput);
    await user.paste("0.0.0.0:7890");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(screen.getByRole("alert")).toHaveTextContent(/valid loopback host:port/i);

    await user.clear(forwardInput);
    await user.paste("127.0.0.1:7890");
    const extraPortsInput = screen.getByLabelText("Extra loopback ports (comma-separated)");
    await user.clear(extraPortsInput);
    await user.paste("8443, 8888");
    await user.click(screen.getByRole("switch", { name: "Block Local UDP/443 QUIC" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/HTTP_PROXY.*127\.0\.0\.1:7890/)).toBeInTheDocument();

    // CA runtime hints show Docker + Firefox Enterprise Policy fetched from Core/Demo
    await user.click(screen.getByRole("button", { name: /Dev Tools & Browser CA Trust/i }));
    expect(await screen.findByText("Firefox Enterprise Policy (policies.json)")).toBeInTheDocument();
    expect((await screen.findAllByText(/ImportEnterpriseRoots/)).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/docker run -v/)).toBeInTheDocument();
  });

  it("supports Phase-3 Diagnostics observability: Live Domain Traffic, SVG Trend Chart, expandable Probe Details, ECH badge, and VPN/TUN Doctor item", async () => {
    const user = userEvent.setup();
    render(<App />);

    await user.click(screen.getByRole("button", { name: "Activity" }));

    // Inline SVG Latency & Speed Trend Chart renders from diagnostics history
    expect(await screen.findByRole("img", { name: "Latency and speed history trend chart" })).toBeInTheDocument();

    // Live Domain Traffic table loads, filters by host, and supports Reset
    expect(await screen.findByText("Live Domain Traffic")).toBeInTheDocument();
    expect(await screen.findByText("github.com")).toBeInTheDocument();
    const trafficSearch = screen.getByPlaceholderText("Filter host, IP, or SNI mode…");
    await user.type(trafficSearch, "steam");
    expect(screen.queryByText("github.com")).not.toBeInTheDocument();
    expect(screen.getByText("store.steampowered.com")).toBeInTheDocument();
    await user.clear(trafficSearch);
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(await screen.findByText(/No proxied domain traffic/i)).toBeInTheDocument();

    // Expandable Probe Results row reveals per-domain selections & candidate metrics
    await user.click(screen.getByRole("button", { name: /Show details GitHub Core & API/i }));
    expect(await screen.findByText(/Per-Domain Selections/i)).toBeInTheDocument();
    expect(screen.getByText(/Candidate Measurements/i)).toBeInTheDocument();
    expect(screen.getByText("140.82.121.3")).toBeInTheDocument();

    // Test a Domain displays ECH badge and ECH strategy result when echSupported is true
    const diagInput = screen.getByLabelText("Test a Domain");
    await user.type(diagInput, "cloudflare.com");
    await user.click(screen.getByRole("button", { name: "Diagnose" }));
    expect((await screen.findAllByText("ECH")).length).toBeGreaterThanOrEqual(2);

    // Doctor renders VPN / TUN badge for vpn-conflict
    const ctxVal = {
      locale: "en-US" as const,
      setLocale: () => {},
      t: (key: Parameters<typeof translate>[1], vars?: Record<string, string | number>) =>
        translate("en-US", key, vars),
    };
    render(
      <I18nContext.Provider value={ctxVal}>
        <DiagnosticsTab
          snapshot={DEMO_SNAPSHOT}
          doctor={{
            checkedAt: "2026-12-25T10:00:00Z",
            problems: 0,
            warnings: 1,
            items: [
              {
                id: "vpn-conflict",
                name: "VPN / TUN Interface",
                status: "warn",
                detail: "utun3 active on default route",
              },
            ],
          }}
          health={null}
          resolvers={[]}
          jobRunning={false}
          onRunProbe={async () => {}}
          onRunHealth={async () => {}}
          onRunCheckup={async () => {}}
          onTestDns={async () => {}}
        />
      </I18nContext.Provider>,
    );
    expect(screen.getByText("VPN / TUN")).toBeInTheDocument();
  });

  it("supports Phase-3 Rules productivity (status filters, sort, group datalist, multi-format import) and keyboard shortcuts", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Global shortcut Ctrl+K jumps directly to Rules & focuses filter search input
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const rulesSearch = await screen.findByPlaceholderText("Filter rules or domains…");
    expect(document.activeElement).toBe(rulesSearch);

    // Status filter chips filter Disabled vs OK rules
    await user.click(screen.getByRole("button", { name: "Disabled" }));
    expect(screen.getByText("Docker Hub Registry")).toBeInTheDocument();
    expect(screen.queryByText("GitHub Core & API")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "All" }));

    // Sort selector switches between Default, Fastest Latency, and Name
    const sortSelect = screen.getByRole("combobox", { name: "Sort rules" });
    await user.selectOptions(sortSelect, "latency");
    expect(sortSelect).toHaveValue("latency");
    await user.selectOptions(sortSelect, "name");
    expect(sortSelect).toHaveValue("name");

    // Rule Editor includes <datalist> populated with existing rule groups
    await user.click(screen.getByRole("button", { name: "Add Rule" }));
    const ruleDialog = screen.getByRole("dialog");
    const groupInput = within(ruleDialog).getByLabelText("Group");
    const datalistId = groupInput.getAttribute("list");
    expect(datalistId).toBeTruthy();
    const datalist = document.getElementById(datalistId!);
    expect(
      Array.from(datalist?.querySelectorAll("option") ?? []).map((o) => o.value),
    ).toContain("Developer");
    await user.keyboard("{Escape}");

    // Import modal advertises multi-format support (YAML/JSON CloudPack, Hosts, Plain, Clash/geosite)
    await user.click(screen.getByRole("button", { name: "Import" }));
    const importDialog = screen.getByRole("dialog");
    expect(within(importDialog).getByText(/Clash\/geosite/i)).toBeInTheDocument();
    await user.keyboard("{Escape}");

    // Global shortcut Ctrl+Shift+D jumps to Activity Diagnostics & focuses Test a Domain input
    fireEvent.keyDown(window, { key: "D", ctrlKey: true, shiftKey: true });
    const diagInput = await screen.findByLabelText("Test a Domain");
    expect(document.activeElement).toBe(diagInput);

  });

  it("keeps settings editors collapsed by default and expands them independently", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect((await screen.findAllByRole("button", { name: "Save" }))).toHaveLength(3);

    // Expand Upstream DNS Resolvers
    await user.click(screen.getByRole("button", { name: /Upstream DNS Resolvers/i }));
    expect(screen.getByText("Cloudflare DoH")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), "Quad9 DoH");
    await user.click(screen.getByLabelText("Address"));
    await user.paste("https://dns.quad9.net/dns-query");
    await user.click(screen.getByRole("button", { name: "Add Resolver" }));
    expect(screen.getByText("Quad9 DoH")).toBeInTheDocument();

    // Expand Probe & Scoring Tuning
    await user.click(screen.getByRole("button", { name: /Probe & Scoring Tuning/i }));
    expect(
      screen.getByRole("switch", { name: "Dual-stack loopback (127.0.0.1 + ::1)" }),
    ).toBeInTheDocument();

    // Expand Alerts & Notifications and trigger Send Test Alert
    await user.click(screen.getByRole("button", { name: /Alerts & Notifications/i }));
    expect(screen.getByRole("switch", { name: "Desktop native notifications" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Send Test Alert" }));
    expect(await screen.findByText(/Test alert delivered/i)).toBeInTheDocument();

    // Core Engine Update Check button works with zero forbidden service/sidecar text
    await user.click(screen.getByRole("button", { name: "Check Core" }));
    expect(await screen.findByText(/Core Engine v/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(
      /Install.*Service|Uninstall.*Service|System Service Manager|Bundled Core|Bundled Service|Sidecar/i,
    );
  });

  it("renders Phase-4 ECH strategy, one-click Firefox Policy & Git CA Trust, Local DNS System Auto-Switch, and preserves invariants", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Invariant: Zero Preview Changes button on Home
    expect(screen.queryByRole("button", { name: /Preview Changes/i })).not.toBeInTheDocument();

    // 1. Rules -> RuleEditorModal includes ECH option in SNI Strategy Override
    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Add Rule" }));
    const ruleDialog = screen.getByRole("dialog");
    await user.click(within(ruleDialog).getByRole("button", { name: "Advanced options" }));
    const sniOverrideSelect = within(ruleDialog).getByLabelText("SNI Strategy Override");
    expect(
      Array.from((sniOverrideSelect as HTMLSelectElement).options).map((o) => o.value),
    ).toContain("ech");
    await user.keyboard("{Escape}");

    // 2. Proxy -> ECH strategy selector + compact caption + Dev Tools & Browser CA Trust (Firefox Policy & Git CA Trust)
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    await user.click(await screen.findByRole("tab", { name: "ECH" }));
    expect(await screen.findByText(/TLS 1\.3 ECH \(RFC 9460\) active/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Dev Tools & Browser CA Trust/i }));
    await user.click(await screen.findByRole("button", { name: "Install Firefox Policy" }));
    expect(await screen.findByText(/Restart Firefox to apply/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Firefox Policy" })).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: "Configure Git" }));
    expect(await screen.findByText("SChannel")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove Git" }));
    expect((await screen.findAllByText("Not set")).length).toBeGreaterThanOrEqual(1);

    // 3. Settings -> Advanced Settings -> Local DNS System Auto-Switch & Private/LAN Forwarding
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: /Advanced Settings/i }));
    expect(
      screen.getByRole("switch", { name: "Auto-Configure System DNS" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("switch", { name: "Allow Private/LAN Forwarding" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/Private\/LAN domain suffixes/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Restore System DNS" }));
    expect(await screen.findByText(/Original system DNS restored/i)).toBeInTheDocument();

    expect(document.body.textContent).not.toMatch(
      /Install.*Service|Uninstall.*Service|System Service Manager|Bundled Core|Bundled Service|Sidecar/i,
    );
  });

  it("validates glob and RE2 rules and saves, applies and deletes a custom preset", async () => {
    const user = userEvent.setup();
    render(<App />);

    // Invariant: zero Preview Changes button on Home
    expect(screen.queryByRole("button", { name: /Preview Changes/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Rules" }));
    await user.click(await screen.findByRole("button", { name: "Add Rule" }));
    const ruleDialog = screen.getByRole("dialog");
    await user.click(within(ruleDialog).getByLabelText("Rule ID"));
    await user.paste("glob-regex-rule");
    await user.click(within(ruleDialog).getByLabelText("Display Name"));
    await user.paste("Glob Regex Rule");
    await user.type(within(ruleDialog).getByLabelText(/Domains/i), "re:.*");
    await user.click(within(ruleDialog).getByRole("button", { name: "Save" }));
    expect(within(ruleDialog).getByRole("alert")).toHaveTextContent(/Invalid pattern/i);

    await user.clear(within(ruleDialog).getByLabelText(/Domains/i));
    fireEvent.change(within(ruleDialog).getByLabelText(/Domains/i), {
      target: { value: "cdn-*.example.com\nre:^edge-[0-9]+\\.example\\.com$" },
    });
    await user.click(within(ruleDialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Rule saved")).toBeInTheDocument();

    // Save Custom Scenario Preset, click it to apply, then delete it
    await user.click(screen.getByRole("button", { name: "Save Preset" }));
    const presetDialog = screen.getByRole("dialog");
    await user.click(within(presetDialog).getByLabelText("Preset Name"));
    await user.paste("Work Stack");
    await user.click(within(presetDialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Preset saved")).toBeInTheDocument();
    const customPresetBtn = screen.getByRole("button", { name: "Presets: Work Stack" });
    expect(customPresetBtn).toBeInTheDocument();
    await user.click(customPresetBtn);
    await user.click(screen.getByRole("button", { name: "Delete preset Work Stack" }));
    expect(await screen.findByText("Preset deleted")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Presets: Work Stack" })).not.toBeInTheDocument();
  });

  it("keeps secondary proxy panels collapsed and configures and removes Node.js CA trust", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Proxy" }));
    expect(await screen.findByRole("button", { name: /Forward Proxy, Ports & QUIC/i })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: /CDN Edge IPs/i })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    const caToolsToggle = screen.getByRole("button", { name: /Dev Tools & Browser CA Trust/i });
    expect(caToolsToggle).toHaveAttribute("aria-expanded", "false");
    await user.click(caToolsToggle);

    expect(await screen.findByText("Dev Tools CA Trust")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Configure Node.js" }));
    expect(await screen.findByText("Node.js CA trust configured")).toBeInTheDocument();
    expect(screen.getByText(/Open a new terminal/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Remove Node.js" }));
    expect(await screen.findByText("Node.js CA trust removed")).toBeInTheDocument();
  });

  it("starts with secondary diagnostic tools collapsed", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Activity" }));
    expect(await screen.findByRole("button", { name: /DNS Lookup/i })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: /Proxy Upstreams & SNI Cache/i })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: /Maintenance & Recovery/i })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("labels virtual adapters and saves the selected physical outbound interface", async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(await screen.findByRole("button", { name: /Advanced Settings/i }));
    const ifaceSelect = (await screen.findByLabelText("Outbound Interface")) as HTMLSelectElement;
    await vi.waitFor(() => {
      const labels = Array.from(ifaceSelect.options).map((o) => o.textContent ?? "");
      expect(labels.some((l) => l.includes("Ethernet"))).toBe(true);
      expect(labels.some((l) => l.includes("Meta") && l.includes("Virtual / VPN"))).toBe(true);
    });
    await user.selectOptions(ifaceSelect, "Ethernet");
    const saveBtns = screen.getAllByRole("button", { name: "Save" });
    await user.click(saveBtns[saveBtns.length - 1]);
    expect(await screen.findByText("Settings saved")).toBeInTheDocument();

    expect(document.body.textContent).not.toMatch(
      /Install.*Service|Uninstall.*Service|System Service Manager|Bundled Core|Bundled Service|Sidecar/i,
    );
  });
});
