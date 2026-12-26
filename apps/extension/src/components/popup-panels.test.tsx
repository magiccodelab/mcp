import { isValidElement, type ReactElement, type ReactNode } from "react";

import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import type { BrowserControlView } from "@browsermcp/extension-core/popup";

const mockView: BrowserControlView = {
  connection: {
    state: "connected",
    port: 9010,
    daemonVersion: "2.6.0",
    publicKey: "pk",
    pairing: "paired",
  },
  daemonVersion: "2.6.0",
  legacyServer: false,
  paused: false,
  relayPort: null,
  label: "Work",
  instanceId: "instance-ab12cd",
  cleanupPolicy: {
    onSessionEnd: "close-ai-tabs",
    idleTimeoutMinutes: 12,
  },
  sessions: [
    {
      id: "task-1",
      name: "task-1",
      clientName: "Smoke Alpha",
      color: "blue",
      tabs: [
        {
          tabId: 101,
          title: "AI Opened Page",
          url: "https://example.com/ai",
          attached: true,
          origin: "ai",
        },
        {
          tabId: 102,
          title: "User Dragged Page",
          url: "https://example.com/user",
          attached: false,
          origin: "user",
        },
      ],
    },
  ],
};

let currentView: BrowserControlView = mockView;

const sendMessageMock = vi.fn(async () => undefined);
const refreshMock = vi.fn(async () => undefined);

vi.mock("@browsermcp/extension-core/popup", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@browsermcp/extension-core/popup")>();
  return {
    ...actual,
    useBrowserControl: () => [currentView, refreshMock] as const,
    sendBrowserControlMessage: sendMessageMock,
  };
});

const instanceBadgeModule = await import("./instance-badge");
const { BrowserControlPanel } = await import("./browser-control-panel");
const { SettingsScreen } = await import("./settings-screen");

function findElementByTestId(
  node: ReactNode,
  testId: string,
): ReactElement<Record<string, unknown>> | null {
  if (!isValidElement(node)) {
    return null;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props["data-testid"] === testId) {
    return el;
  }
  const children = el.props.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findElementByTestId(child as ReactNode, testId);
      if (found) {
        return found;
      }
    }
  } else if (children) {
    return findElementByTestId(children as ReactNode, testId);
  }
  return null;
}

describe("BrowserControlPanel", () => {
  beforeEach(() => {
    sendMessageMock.mockClear();
    refreshMock.mockClear();
  });
  it("renders instance badge, task-session groups, user tab pill, In use, and Stop", () => {
    currentView = mockView;
    const html = renderToStaticMarkup(<BrowserControlPanel />);

    expect(html).toContain('data-testid="instance-id"');
    expect(html).toContain("instance-ab12cd");
    expect(html).toContain('data-testid="copy-instance-id"');
    expect(html).toContain("Connected to the Browser MCP server");
    expect(html).toContain(":9010");
    expect(html).toContain('data-testid="session-task-1"');
    expect(html).toContain("task-1");
    expect(html).toContain("Smoke Alpha");
    expect(html).toContain("--group-bg:#1a73e8");
    expect(html).toContain("--group-dark-bg:#8ab4f8");
    expect(html).toContain('data-origin="ai"');
    expect(html).toContain('data-origin="user"');
    expect(html).toContain('data-testid="user-tab-badge"');
    expect(html).toContain("User tab");
    expect(html).toContain("In use");
    expect(html).toContain("Stop");
  });

  it("renders Resume when paused and Allow when pairing is pending", () => {
    currentView = {
      ...mockView,
      paused: true,
      sessions: [],
    };
    const pausedHtml = renderToStaticMarkup(<BrowserControlPanel />);
    expect(pausedHtml).toContain("Resume");
    expect(pausedHtml).toContain("No active task sessions.");

    currentView = {
      ...mockView,
      connection: {
        state: "connected",
        port: 9010,
        daemonVersion: "2.5.0",
        publicKey: "pk",
        code: "123 456",
        pairing: "pending",
      },
      sessions: [],
    };
    const pendingHtml = renderToStaticMarkup(<BrowserControlPanel />);
    expect(pendingHtml).toContain("Code: 123 456");
    expect(pendingHtml).toContain("Allow");
  });

  it("renders UpdateAlert with detected daemonVersion and restart instructions", () => {
    currentView = {
      ...mockView,
      connection: {
        state: "updateServer",
        daemonVersion: "2.4.0",
      },
      daemonVersion: "2.4.0",
      sessions: [],
    };
    const html = renderToStaticMarkup(<BrowserControlPanel />);
    expect(html).toContain("Update the Browser MCP server");
    expect(html).toContain("Detected server v2.4.0.");
    expect(html).toContain("browsermcp daemon restart");
    expect(html).toContain("How to update");
  });
  it("renders waiting state with manual Reconnect trigger", () => {
    currentView = {
      ...mockView,
      connection: { state: "searching" },
      sessions: [],
    };
    const html = renderToStaticMarkup(<BrowserControlPanel />);
    expect(html).toContain("Waiting for the Browser MCP server");
    expect(html).toContain("Reconnect");
  });

  it("renders all three global default-instance states and wires Set / Clear actions", async () => {
    const capturedOnSetDefault: Array<(id: string | null) => void> = [];
    const origBadge = instanceBadgeModule.InstanceBadge;
    const badgeSpy = vi
      .spyOn(instanceBadgeModule, "InstanceBadge")
      .mockImplementation((props) => {
        if (props.onSetDefault) {
          capturedOnSetDefault.push(props.onSetDefault);
        }
        return origBadge(props);
      });

    try {
      // 1. Current browser is global default -> Default badge + Clear default button
      currentView = {
        ...mockView,
        defaultInstance: {
          defaultInstanceId: "instance-ab12cd",
          defaultBrowserName: "Work",
          defaultOnline: true,
        },
      };
      const selfDefaultHtml = renderToStaticMarkup(<BrowserControlPanel />);
      expect(selfDefaultHtml).toContain('data-testid="default-instance-badge"');
      expect(selfDefaultHtml).toContain("Default");
      expect(selfDefaultHtml).toContain('data-testid="clear-default-instance"');
      expect(selfDefaultHtml).toContain("Clear default");

      // Verify InstanceBadge button invokes onSetDefault(null) and Panel forwards it to setDefaultInstance
      const clearSpy = vi.fn();
      const clearBtn = findElementByTestId(
        origBadge({
          instanceId: "instance-ab12cd",
          label: "Work",
          connected: true,
          defaultInstance: currentView.defaultInstance,
          onSetDefault: clearSpy,
        }),
        "clear-default-instance",
      );
      expect(clearBtn).not.toBeNull();
      (clearBtn!.props.onClick as () => void)();
      expect(clearSpy).toHaveBeenCalledWith(null);

      await (
        capturedOnSetDefault.at(-1) as unknown as (
          id: string | null,
        ) => Promise<void>
      )(null);
      expect(sendMessageMock).toHaveBeenCalledWith("setDefaultInstance", {
        instanceId: null,
      });

      // 2. Another browser is global default (offline) -> shows name + ID + (offline) and Set as default
      currentView = {
        ...mockView,
        defaultInstance: {
          defaultInstanceId: "instance-zz9999",
          defaultBrowserName: "Chrome 2",
          defaultOnline: false,
        },
      };
      const otherDefaultHtml = renderToStaticMarkup(<BrowserControlPanel />);
      expect(otherDefaultHtml).toContain(
        'data-testid="other-default-instance"',
      );
      expect(otherDefaultHtml).toContain(
        "Default: Chrome 2 (instance-zz9999) (offline)",
      );
      expect(otherDefaultHtml).toContain('data-testid="set-default-instance"');
      expect(otherDefaultHtml).toContain("Set as default");

      // 3. No default set while connected -> Set as default button
      sendMessageMock.mockClear();
      currentView = {
        ...mockView,
        defaultInstance: {
          defaultInstanceId: null,
          defaultOnline: false,
        },
      };
      const unsetHtml = renderToStaticMarkup(<BrowserControlPanel />);
      expect(unsetHtml).toContain("No default browser set");
      expect(unsetHtml).toContain("Set as default");

      const setSpy = vi.fn();
      const setBtn = findElementByTestId(
        origBadge({
          instanceId: "instance-ab12cd",
          label: "Work",
          connected: true,
          defaultInstance: currentView.defaultInstance,
          onSetDefault: setSpy,
        }),
        "set-default-instance",
      );
      expect(setBtn).not.toBeNull();
      (setBtn!.props.onClick as () => void)();
      expect(setSpy).toHaveBeenCalledWith("instance-ab12cd");

      await (
        capturedOnSetDefault.at(-1) as unknown as (
          id: string | null,
        ) => Promise<void>
      )("instance-ab12cd");
      expect(sendMessageMock).toHaveBeenCalledWith("setDefaultInstance", {
        instanceId: "instance-ab12cd",
      });
    } finally {
      badgeSpy.mockRestore();
    }
  });
});

describe("SettingsScreen", () => {
  it("renders session cleanup controls, version info, and custom timeout input when non-preset", () => {
    vi.spyOn(fakeBrowser.runtime, "getManifest").mockReturnValue({
      manifest_version: 3,
      name: "Browser MCP",
      version: "2.4.0",
    });
    currentView = mockView;
    const html = renderToStaticMarkup(<SettingsScreen onBack={() => {}} />);

    expect(html).toContain("Settings");
    expect(html).toContain("Session Cleanup");
    expect(html).toContain('data-testid="cleanup-action-select"');
    expect(html).toContain("Close AI tabs &amp; ungroup user tabs");
    expect(html).toContain('data-testid="idle-timeout-select"');
    expect(html).toContain('data-testid="idle-timeout-custom"');
    expect(html).toContain('value="12"');
    expect(html).toContain('data-testid="version-info"');
    expect(html).toContain("Extension v2.4.0");
    expect(html).toContain("Server v2.6.0");
    expect(html).toContain("9010–9012");
    vi.restoreAllMocks();
  });

  it("hides custom timeout input for preset idle minutes", () => {
    currentView = {
      ...mockView,
      cleanupPolicy: {
        onSessionEnd: "ungroup-only",
        idleTimeoutMinutes: 30,
      },
    };
    const html = renderToStaticMarkup(<SettingsScreen onBack={() => {}} />);

    expect(html).toContain('data-testid="cleanup-action-select"');
    expect(html).toContain('data-testid="idle-timeout-select"');
    expect(html).not.toContain('data-testid="idle-timeout-custom"');
  });

  it("renders Connection Health diagnostics section and multi-window/multi-instance indicators", () => {
    currentView = {
      ...mockView,
      windowCount: 2,
      managedTabCount: 2,
      defaultInstance: {
        defaultInstanceId: "instance-ab12cd",
        defaultBrowserName: "Work",
        defaultOnline: true,
        connectedInstances: [
          { instanceId: "instance-ab12cd", name: "Work", isDefault: true },
          { instanceId: "instance-zz9999", name: "Personal", isDefault: false },
        ],
      },
      diagnosticsSummary: {
        reconnectCount: 3,
        lastDisconnectReason: "code=1006",
        wsConnectedAt: Date.now() - 5000,
        swStartedAt: Date.now() - 60000,
      },
      sessions: [
        {
          ...mockView.sessions[0]!,
          tabs: [
            {
              ...mockView.sessions[0]!.tabs[0]!,
              windowId: 1,
              netCaptureArmed: true,
            },
            {
              ...mockView.sessions[0]!.tabs[1]!,
              windowId: 2,
            },
          ],
        },
      ],
    };

    const panelHtml = renderToStaticMarkup(<BrowserControlPanel />);
    expect(panelHtml).toContain('data-testid="connected-instances-count"');
    expect(panelHtml).toContain("2 online");
    expect(panelHtml).toContain('data-testid="concurrency-summary"');
    expect(panelHtml).toContain("2 tabs · 2 windows");
    expect(panelHtml).toContain('data-testid="cleanup-session-task-1"');
    expect(panelHtml).toContain("Clean up");
    expect(panelHtml).toContain('data-testid="tab-window-badge"');
    expect(panelHtml).toContain("W1");
    expect(panelHtml).toContain("W2");
    expect(panelHtml).toContain('data-testid="net-capture-badge"');
    expect(panelHtml).toContain("Net");

    const settingsHtml = renderToStaticMarkup(
      <SettingsScreen onBack={() => {}} />,
    );
    expect(settingsHtml).toContain('data-testid="diagnostics-section"');
    expect(settingsHtml).toContain("Connection Health");
    expect(settingsHtml).toContain("Reconnects: 3");
    expect(settingsHtml).toContain("code=1006");
    expect(settingsHtml).toContain('data-testid="copy-diagnostics"');
  });
});
