import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { DEMO_SNAPSHOT } from "../services/demoData";
import type { DevToolsCAStatus } from "../types/api";
import { ProxyPage } from "./ProxyPage";

const noop = async () => {};
const defaults = {
  snapshot: DEMO_SNAPSHOT,
  onProxyAction: noop,
  onChangeStrategy: noop,
  onCaAction: noop,
  onCaRotate: noop,
  onRedirectAction: noop,
  onUpdateProviderIps: noop,
  onRefreshPool: noop,
};
const toggle = () => screen.getByRole("button", { name: /Dev Tools & Browser CA Trust/i });

function nodeStatus(bundleStatus: DevToolsCAStatus["bundleStatus"]): DevToolsCAStatus {
  return {
    bundleStatus,
    tools: [{
      tool: "node",
      envVars: ["NODE_EXTRA_CA_CERTS"],
      managedByNetworkHelper: true,
      configured: bundleStatus === "current",
      customPreserved: false,
    }],
  };
}

describe("Developer CA status and recovery", () => {
  it("shows a working user or nhctl SChannel backend without offering to remove or replace it", async () => {
    const user = userEvent.setup();
    render(<ProxyPage {...defaults}
      onFetchGitCaStatus={async () => ({
        gitAvailable: true, configured: true, mode: "schannel", managedByNetworkHelper: false,
      })}
      onRemoveGitCaTrust={vi.fn()} onApplyGitCaTrust={vi.fn()} />);
    await user.click(toggle());
    expect(await screen.findByText("SChannel")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Remove Git|Configure Git/ })).toBeNull();
  });

  it("stops after a failed load even when a toast recreates callbacks, and retries explicitly", async () => {
    const user = userEvent.setup();
    const read = vi.fn(async () => undefined);
    function WithToast() {
      const [, setToasts] = useState(0);
      return (
        <ProxyPage
          {...defaults}
          onFetchDevtoolsCaStatus={async () => {
            const result = await read();
            // Bound the old failure loop so this test fails without hanging.
            if (read.mock.calls.length <= 5) setToasts((n) => n + 1);
            return result;
          }}
        />
      );
    }
    render(<WithToast />);
    expect(read).not.toHaveBeenCalled();
    await user.click(toggle());
    expect((await screen.findAllByText("Status unavailable")).length).toBeGreaterThan(0);
    expect(read).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(read).toHaveBeenCalledTimes(2);
    await user.click(toggle());
    await user.click(toggle());
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("distinguishes partial Python ownership from complete trust and preserves a custom variable", async () => {
    const user = userEvent.setup();
    const result: DevToolsCAStatus = {
      bundleStatus: "current",
      tools: [{
        tool: "python",
        configured: false,
        managedByNetworkHelper: true,
        customPreserved: true,
        envVars: ["REQUESTS_CA_BUNDLE", "SSL_CERT_FILE"],
      }],
    };
    render(<ProxyPage {...defaults} onFetchDevtoolsCaStatus={async () => result}
      onApplyDevtoolCa={async () => result} onRemoveDevtoolCa={async () => result} />);
    await user.click(toggle());
    expect(await screen.findByText("Partially configured")).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove Python" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Configure Python|Repair Python/ })).toBeNull();
  });

  it("refreshes on root rotation and allows repairing stale or missing copies", async () => {
    const user = userEvent.setup();
    const load = vi.fn()
      .mockResolvedValueOnce(nodeStatus("current"))
      .mockResolvedValueOnce(nodeStatus("stale"))
      .mockResolvedValueOnce(nodeStatus("missing"));
    const apply = vi.fn().mockResolvedValue(nodeStatus("current"));
    const props = { ...defaults, onFetchDevtoolsCaStatus: load, onApplyDevtoolCa: apply };
    const { rerender } = render(<ProxyPage {...props} />);
    await user.click(toggle());
    expect(await screen.findByText("Configured")).toBeVisible();
    const snapshot = {
      ...DEMO_SNAPSHOT,
      ca: { ...DEMO_SNAPSHOT.ca, fingerprintSha256: "changed" },
    };
    rerender(<ProxyPage {...props} snapshot={snapshot} />);
    expect(await screen.findByText("Outdated CA bundle")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByText("Missing CA bundle")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Repair Node.js" }));
    expect(apply).toHaveBeenCalledWith("node");
    await waitFor(() => expect(screen.getByText("Configured")).toBeVisible());
  });
});
