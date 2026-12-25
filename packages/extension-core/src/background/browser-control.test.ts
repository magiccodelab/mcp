import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";

import {
  BG_PROTECT_CAPABILITY,
  DEFAULT_INSTANCE_CAPABILITY,
  DIAGNOSTICS_CAPABILITY,
  type DefaultInstanceState,
  type ExtensionDiagnostics,
  type ExtensionEvent,
  type ExtensionRequest,
  type ExtensionState,
  NATIVE_CAPTURE_CAPABILITY,
  NATIVE_TAB_OPS_CAPABILITY,
  type ProtectTabResult,
  type ReleaseTabDebuggerResult,
  isValidBrowserId,
  isValidInstanceId,
  pairingRequiredMessage,
} from "@browsermcp/protocol";

import {
  attachedTabIdsItem,
  browserIdItem,
  connectionStatusItem,
  instanceIdItem,
  lastFocusedAtItem,
  pausedItem,
} from "../storage";
import { TAB_GROUP_HEX } from "../types";
import {
  BrowserControl,
  type BrowserControlOptions,
  PAUSED_MESSAGE,
  WATCHDOG_ALARM,
  ensureWatchdogAlarm,
} from "./browser-control";
import { type FakeChrome, installFakeChrome } from "./fake-chrome.test-helper";
import {
  type DaemonKey,
  FakeWebSocket,
  type FakePort,
  createDaemonKey,
  createFakeFetch,
  welcome,
} from "./fake-daemon.test-helper";

let chrome: FakeChrome;
let stopListeners: (() => void)[] = [];

/** Starts browser control (as the service worker does) and opens its connection to a daemon on 9010 */
async function start(
  ports: Record<number, FakePort> = { 9010: "daemon" },
  options: BrowserControlOptions = {},
) {
  const control = new BrowserControl({
    fetch: createFakeFetch(ports),
    WebSocket: FakeWebSocket as unknown as typeof WebSocket,
    inputTimeoutMs: 300,
    ...options,
  });
  stopListeners.push(control.start());
  if (ports[9010] !== "daemon") {
    return { control, ws: null as unknown as FakeWebSocket };
  }
  const ws = await vi.waitFor(() => {
    const ws = FakeWebSocket.latest("9010/extension");
    if (!ws || ws.readyState === FakeWebSocket.CLOSED) {
      throw new Error("Not connecting yet");
    }
    return ws;
  });
  ws.open();
  await vi.waitFor(() => expect(ws.messages("hello")).toHaveLength(1));
  return { control, ws };
}

/** Starts browser control with a daemon whose key the user allowed */
async function startPaired(key: DaemonKey, options?: BrowserControlOptions) {
  const started = await start(undefined, options);
  await welcome(started.ws, key);
  await vi.waitFor(async () =>
    expect(await connectionStatusItem.getValue()).toMatchObject({
      state: "connected",
      pairing: "pending",
    }),
  );
  await started.control.allow(key.publicKey);
  return started;
}

let nextRequestId = 1;

/** Sends the extension a request, and returns its response */
async function request(
  ws: FakeWebSocket,
  req: ExtensionRequest,
  timeout?: number,
) {
  const id = nextRequestId++;
  ws.receive({ type: "request", id, ...req });
  return vi.waitFor(
    () => {
      const response = ws.messages("response").find((r) => r.id === id);
      if (!response) {
        throw new Error("No response yet");
      }
      return response;
    },
    { timeout },
  );
}

function events<T extends ExtensionEvent["type"]>(ws: FakeWebSocket, type: T) {
  return ws
    .messages("event")
    .map((message) => message.event)
    .filter(
      (event): event is Extract<ExtensionEvent, { type: T }> =>
        event.type === type,
    )
    .map((event) => event.data);
}

async function latestState(ws: FakeWebSocket): Promise<ExtensionState> {
  return vi.waitFor(() => {
    const state = events(ws, "state").at(-1);
    if (!state) {
      throw new Error("No state yet");
    }
    return state as ExtensionState;
  });
}

const badgeText = () => fakeBrowser.action.getBadgeText({});

beforeEach(() => {
  fakeBrowser.reset();
  FakeWebSocket.reset();
  chrome = installFakeChrome();
});

afterEach(() => {
  stopListeners.forEach((stop) => stop());
  stopListeners = [];
});

describe("pairing", () => {
  it("reports no tabs and refuses every request until the user allows the daemon's key, with the code the popup shows", async () => {
    chrome.addTab({ id: 1, url: "https://example.com/" });
    const key = await createDaemonKey();
    const { control, ws } = await start();

    const [hello] = ws.messages("hello");
    expect(isValidInstanceId(hello.instanceId)).toBe(true);
    expect(hello.capabilities).toContain("sessionCleanup");
    expect(hello.state).toEqual({
      tabs: [],
      paused: false,
      pairing: "pending",
    });

    const daemon = await welcome(ws, key);
    const status = await vi.waitFor(async () => {
      const status = await connectionStatusItem.getValue();
      if (status.state !== "connected") {
        throw new Error("Not connected yet");
      }
      return status;
    });
    expect(status.pairing).toBe("pending");
    expect(status.code).toMatch(/^\d{3} \d{3}$/);
    // The daemon computes the same code for its tool messages
    expect(status.code).toBe(await daemon.code());
    expect(await latestState(ws)).toEqual({
      tabs: [],
      paused: false,
      pairing: "pending",
    });
    await vi.waitFor(async () => expect(await badgeText()).toBe("?"));

    for (const req of [
      { method: "attach", params: { tabId: 1 } },
      { method: "cdp", params: { tabId: 1, method: "Page.reload" } },
      { method: "closeTab", params: { tabId: 1 } },
      { method: "activity", params: { sessionId: "task-1" } },
      {
        method: "cleanupSession",
        params: { sessionId: "task-1", reason: "ended" },
      },
    ] as ExtensionRequest[]) {
      expect(await request(ws, req)).toMatchObject({
        error: pairingRequiredMessage(status.code),
      });
    }
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.tabs.has(1)).toBe(true);

    const view = await control.getView();
    expect(view.connection).toMatchObject({
      pairing: "pending",
      code: status.code,
    });

    await control.allow(key.publicKey);
    await vi.waitFor(async () =>
      expect((await latestState(ws)).tabs.map((tab) => tab.tabId)).toEqual([1]),
    );
    expect(await badgeText()).toBe("");
    expect(
      await request(ws, { method: "attach", params: { tabId: 1 } }),
    ).toMatchObject({ result: { targetInfo: { targetId: "target-1" } } });
  });

  it("doesn't ask again for an allowed key, across restarts, but asks for a different key", async () => {
    const key = await createDaemonKey();
    const first = await startPaired(key);
    stopListeners.forEach((stop) => stop());
    stopListeners = [];
    void first;

    // The service worker restarts and the same daemon connects again
    const again = await start();
    await welcome(again.ws, key);
    await vi.waitFor(async () =>
      expect(await connectionStatusItem.getValue()).toMatchObject({
        pairing: "paired",
      }),
    );
    // No pairing code to exchange for an allowed key
    expect(again.ws.messages("pairingNonce")).toEqual([]);
    expect(await connectionStatusItem.getValue()).not.toHaveProperty("code");
    stopListeners.forEach((stop) => stop());
    stopListeners = [];

    // Another key on the port (a deleted ~/.browsermcp, or another program)
    const other = await start();
    await welcome(other.ws, await createDaemonKey());
    await vi.waitFor(async () =>
      expect(await connectionStatusItem.getValue()).toMatchObject({
        pairing: "pending",
        code: expect.stringMatching(/^\d{3} \d{3}$/),
      }),
    );
    expect(other.ws.messages("pairingNonce")).toHaveLength(1);
  });

  it("gives a daemon whose reveal doesn't match its commitment nothing, and doesn't offer Allow", async () => {
    chrome.addTab({ id: 1 });
    const key = await createDaemonKey();
    const { ws, control } = await start();
    await welcome(ws, key, { badReveal: true });

    await vi.waitFor(() => expect(ws.readyState).toBe(FakeWebSocket.CLOSED));
    expect(await connectionStatusItem.getValue()).toEqual({
      state: "untrusted",
    });
    expect(events(ws, "state")).toEqual([]);
    await expect(control.allow(key.publicKey)).rejects.toThrow();
  });

  it("gives a program that can't sign with the key it sends nothing, and doesn't offer Allow", async () => {
    chrome.addTab({ id: 1 });
    const { ws, control } = await start();
    await welcome(ws, await createDaemonKey(), { badSignature: true });

    await vi.waitFor(() => expect(ws.readyState).toBe(FakeWebSocket.CLOSED));
    expect(await connectionStatusItem.getValue()).toEqual({
      state: "untrusted",
    });
    expect(events(ws, "state")).toEqual([]);
    await expect(control.allow("anything")).rejects.toThrow();
  });

  it("gives a program that sends no key nothing", async () => {
    const { ws } = await start();
    ws.receive({
      type: "welcome",
      protocol: 1,
      daemonVersion: "2.0.0",
      capabilities: [],
    });
    await vi.waitFor(() => expect(ws.readyState).toBe(FakeWebSocket.CLOSED));
    expect(await connectionStatusItem.getValue()).toEqual({
      state: "untrusted",
    });
  });
});

describe("the tabs the extension reports", () => {
  it("reports web pages, not incognito, discarded, browser pages or the Web Store", async () => {
    chrome.addTab({ id: 1, url: "https://example.com/", title: "Example" });
    chrome.addTab({ id: 2, url: "https://example.com/", incognito: true });
    chrome.addTab({ id: 3, url: "https://example.com/", discarded: true });
    chrome.addTab({ id: 4, url: "chrome://settings/" });
    chrome.addTab({ id: 5, url: "https://chromewebstore.google.com/" });
    chrome.addTab({ id: 6, url: "about:blank", pinned: true, active: true });
    const { ws } = await startPaired(await createDaemonKey());

    const state = await latestState(ws);
    expect(state.tabs).toEqual([
      {
        tabId: 1,
        windowId: 1,
        url: "https://example.com/",
        title: "Example",
        active: false,
        pinned: false,
        attached: false,
      },
      expect.objectContaining({ tabId: 6, pinned: true, active: true }),
    ]);
  });

  it("reports incognito tabs once the user allows the extension in incognito", async () => {
    chrome.addTab({ id: 1, url: "https://example.com/" });
    chrome.addTab({ id: 2, url: "https://example.com/", incognito: true });
    chrome.setIncognitoAccess(true);
    const { ws } = await startPaired(await createDaemonKey());

    const state = await latestState(ws);
    expect(state.tabs.map((tab) => tab.tabId)).toEqual([1, 2]);

    await request(ws, { method: "attach", params: { tabId: 2 } });
    expect(chrome.attached.has(2)).toBe(true);
  });
});

describe("where agents' new tabs open", () => {
  it("skips a session's group in an incognito window", async () => {
    chrome.setIncognitoAccess(true);
    const { ws } = await startPaired(await createDaemonKey());
    const session = { id: "task-1", name: "task-1" };
    await request(ws, { method: "createTab", params: { session } });
    // The user dragged an incognito tab into the session's group
    const [groupId] = chrome.groups.keys();
    chrome.groups.get(groupId)!.windowId = chrome.addIncognitoWindow();

    const { tabId } = (
      await request(ws, { method: "createTab", params: { session } })
    ).result as { tabId: number };
    expect(chrome.tabs.get(tabId)!.windowId).toBe(1);
  });
});

describe("attaching", () => {
  it("doesn't attach when tabs are listed or dragged into a group", async () => {
    chrome.addTab({ id: 1, active: true });
    chrome.addTab({ id: 2 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, {
      method: "createTab",
      params: { session: { id: "task-1", name: "task-1" } },
    });
    const [groupId] = chrome.groups.keys();

    await chrome.dragTab(2, groupId);
    await vi.waitFor(() => expect(events(ws, "tabAssigned")).toHaveLength(1));
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.attached.size).toBe(0);
  });

  it("refuses tabs agents may not use, whatever the daemon asks", async () => {
    chrome.addTab({ id: 1, url: "https://example.com/" });
    chrome.addTab({ id: 2, url: "chrome://settings/" });
    chrome.addTab({ id: 3, incognito: true });
    const { ws } = await startPaired(await createDaemonKey());

    for (const tabId of [2, 3]) {
      expect(
        (await request(ws, { method: "attach", params: { tabId } })).error,
      ).toMatch(/can't use/);
    }
    expect(
      (
        await request(ws, {
          method: "createTab",
          params: {
            url: "chrome://settings/x",
            session: { id: "task-1", name: "task-1" },
          },
        })
      ).error,
    ).toMatch(/browser page/);
    expect(
      (
        await request(ws, {
          method: "cdp",
          params: { tabId: 1, method: "Runtime.evaluate" },
        })
      ).error,
    ).toMatch(/isn't attached/);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("detaches a tab that navigates to a browser page", async () => {
    chrome.addTab({ id: 1, url: "https://example.com/" });
    chrome.addTab({ id: 2, url: "https://shop.example/" });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });
    await request(ws, { method: "attach", params: { tabId: 2 } });

    await chrome.updateTab(1, { url: "chrome://settings/" });
    await vi.waitFor(() =>
      expect(events(ws, "detached")).toEqual([
        { tabId: 1, reason: "not_allowed" },
      ]),
    );
    expect(chrome.attached.has(1)).toBe(false);
    expect(chrome.attached.has(2)).toBe(true);
    await vi.waitFor(async () =>
      expect((await latestState(ws)).tabs.map((tab) => tab.tabId)).toEqual([2]),
    );
  });

  it("reports ordinary navigation without checking for detaches when no debugger is attached", async () => {
    chrome.addTab({ id: 1, url: "https://example.com/" });
    const { ws } = await startPaired(await createDaemonKey());
    const checkFileAccess = vi.spyOn(
      fakeBrowser.extension,
      "isAllowedFileSchemeAccess",
    );
    try {
      const url = "https://example.com/next";
      await chrome.updateTab(1, { url });
      expect(checkFileAccess).not.toHaveBeenCalled();
      await vi.waitFor(async () =>
        expect((await latestState(ws)).tabs).toEqual([
          expect.objectContaining({ tabId: 1, url }),
        ]),
      );
    } finally {
      checkFileAccess.mockRestore();
    }
  });

  it("fails an Input command the tab doesn't answer, saying whether it's hidden, and runs the next one", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });
    chrome.debugger.sendCommand.mockImplementation(async (_target, method) => {
      if (method === "Input.dispatchMouseEvent") {
        return await new Promise<never>(() => {});
      }
      if (method === "Runtime.evaluate") {
        return { result: { type: "string", value: "hidden" } };
      }
      return {};
    });
    const hung = request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "Input.dispatchMouseEvent" },
    });
    const next = request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "Input.dispatchKeyEvent" },
    });
    expect((await hung).error).toMatch(
      /Input.dispatchMouseEvent didn't finish in 0.3 s \(the tab is hidden\)/,
    );
    expect((await next).error).toBeUndefined();
  });

  it("forwards CDP commands and events, runs Input commands one at a time, and names an extension whose frame blocks attaching", async () => {
    chrome.addTab({ id: 1 });
    chrome.addTab({ id: 2 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });

    let release: () => void = () => {};
    const order: string[] = [];
    chrome.debugger.sendCommand.mockImplementation(async (_target, method) => {
      order.push(`start ${method}`);
      if (method === "Input.dispatchMouseEvent") {
        await new Promise<void>((resolve) => (release = resolve));
      }
      order.push(`end ${method}`);
      return {};
    });
    const first = request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "Input.dispatchMouseEvent" },
    });
    const second = request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "Input.dispatchKeyEvent" },
    });
    const other = request(ws, {
      method: "cdp",
      params: { tabId: 1, sessionId: "child", method: "Runtime.evaluate" },
    });
    await other;
    expect(order).not.toContain("start Input.dispatchKeyEvent");
    release();
    await Promise.all([first, second]);
    expect(order.indexOf("start Input.dispatchKeyEvent")).toBeGreaterThan(
      order.indexOf("end Input.dispatchMouseEvent"),
    );
    expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
      { tabId: 1, sessionId: "child" },
      "Runtime.evaluate",
      undefined,
    );

    await chrome.debugger.onEvent.trigger(
      { tabId: 1, sessionId: "child" },
      "Page.loadEventFired",
      { timestamp: 1 },
    );
    expect(events(ws, "cdpEvent")).toEqual([
      {
        tabId: 1,
        sessionId: "child",
        method: "Page.loadEventFired",
        params: { timestamp: 1 },
      },
    ]);

    chrome.debugger.attach.mockRejectedValueOnce(
      new Error(
        "Cannot access a chrome-extension:// URL of different extension",
      ),
    );
    Object.assign(fakeBrowser.webNavigation, {
      getAllFrames: async () => [
        { url: "https://example.com/" },
        {
          url: "chrome-extension://aeblfdkhhhdcdjpifhhbdiojplfjncoa/inline/menu.html",
        },
      ],
    });
    expect(
      (await request(ws, { method: "attach", params: { tabId: 2 } })).error,
    ).toMatch(
      /1Password \(aeblfdkhhhdcdjpifhhbdiojplfjncoa\).*turn that extension off/,
    );

    // Chrome leaves other extensions' frames out of `getAllFrames`, but the debugger lists them as targets
    chrome.debugger.attach.mockRejectedValueOnce(
      new Error(
        "Cannot access a chrome-extension:// URL of different extension",
      ),
    );
    Object.assign(fakeBrowser.webNavigation, {
      getAllFrames: async () => [{ url: "https://example.com/" }],
    });
    const getTargets = fakeBrowser.debugger.getTargets;
    Object.assign(fakeBrowser.debugger, {
      getTargets: async () => [
        ...(await getTargets()),
        {
          id: "frame",
          attached: false,
          type: "other",
          title: "",
          url: "chrome-extension://kjnipcimpianpnkhccbmljdommdehepd/f.html",
        },
      ],
    });
    expect(
      (await request(ws, { method: "attach", params: { tabId: 2 } })).error,
    ).toMatch(
      /chromewebstore\.google\.com\/detail\/kjnipcimpianpnkhccbmljdommdehepd .*turn that extension off/,
    );
  });
});

describe("another extension's frame blocking attaching", () => {
  const blocked = () =>
    new Error("Cannot access a chrome-extension:// URL of different extension");

  // The tests below replace these on `fakeBrowser`: start each with no content script and no frames listed
  beforeEach(() => {
    Object.assign(fakeBrowser.tabs, {
      sendMessage: vi.fn(async () => {
        throw new Error("Could not establish connection");
      }),
    });
    Object.assign(fakeBrowser.webNavigation, { getAllFrames: async () => [] });
  });

  /** What the script in the page returns for a frame */
  const scan = (removed: number, overrides = {}) => ({
    result: {
      removed,
      iframes: removed,
      shadowRoots: 0,
      containers: 0,
      hasDom: true,
      schemes: [],
      ...overrides,
    },
  });

  it("removes the frame from the tab and attaches again", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    chrome.debugger.attach.mockRejectedValueOnce(blocked());
    const executeScript = vi.fn(async () => [scan(1), scan(2)]);
    Object.assign(fakeBrowser.scripting, { executeScript });

    expect(
      (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
    ).toBeUndefined();

    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: 1, allFrames: true },
        args: [fakeBrowser.runtime.id],
      }),
    );
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(2);
    expect(chrome.attached.has(1)).toBe(true);
  });

  it("injects on-demand ISOLATED-world frame removal directly without requiring a static content script", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    chrome.debugger.attach.mockRejectedValueOnce(blocked());
    Object.assign(fakeBrowser.webNavigation, {
      getAllFrames: async () => [{ frameId: 0 }, { frameId: 7 }],
    });
    const sendMessage = vi.fn(async () => scan(1).result);
    Object.assign(fakeBrowser.tabs, { sendMessage });
    const executeScript = vi.fn(async () => [scan(1)]);
    Object.assign(fakeBrowser.scripting, { executeScript });

    expect(
      (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
    ).toBeUndefined();

    expect(sendMessage).not.toHaveBeenCalled();
    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: 1, allFrames: true },
        world: "ISOLATED",
      }),
    );
    expect(chrome.attached.has(1)).toBe(true);
  });

  it("injects a script into every frame even when webNavigation.getAllFrames fails", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    chrome.debugger.attach.mockRejectedValueOnce(blocked());
    Object.assign(fakeBrowser.webNavigation, {
      getAllFrames: async () => {
        throw new Error("No frames during a navigation");
      },
    });
    const executeScript = vi.fn(async () => [scan(1)]);
    Object.assign(fakeBrowser.scripting, { executeScript });

    expect(
      (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
    ).toBeUndefined();

    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: 1, allFrames: true },
        world: "ISOLATED",
      }),
    );
  });

  it("leaves the page alone once agents may no longer use the tab", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    const executeScript = vi.fn(async () => [scan(1)]);
    Object.assign(fakeBrowser.scripting, { executeScript });
    chrome.debugger.attach.mockImplementationOnce(async () => {
      // **Stop** comes while the attach is failing
      await pausedItem.setValue(true);
      throw blocked();
    });

    expect(
      (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
    ).toBeTruthy();

    expect(executeScript).not.toHaveBeenCalled();
    expect(chrome.attached.has(1)).toBe(false);
  });

  it("gives up and names the extension when the frame keeps coming back", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    chrome.debugger.attach.mockRejectedValue(blocked());
    const executeScript = vi.fn(async () => [scan(1)]);
    Object.assign(fakeBrowser.scripting, { executeScript });
    Object.assign(fakeBrowser.webNavigation, {
      getAllFrames: async () => [
        {
          url: "chrome-extension://nngceckbapebfimnlniiiahkandclblb/menu.html",
        },
      ],
    });

    const { error } = await request(ws, {
      method: "attach",
      params: { tabId: 1 },
    });
    expect(error).toMatch(/Bitwarden .*turn that extension off/);
    expect(error).toMatch(/still there after 2 removals/);

    expect(executeScript).toHaveBeenCalledTimes(2);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(3);
    expect(chrome.attached.has(1)).toBe(false);
  });

  it("names the extension without trying again when the script can't run or finds no frame", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    chrome.debugger.attach.mockRejectedValue(blocked());
    Object.assign(fakeBrowser.webNavigation, {
      getAllFrames: async () => [
        {
          url: "chrome-extension://nngceckbapebfimnlniiiahkandclblb/menu.html",
        },
      ],
    });

    for (const [executeScript, explanation] of [
      [
        vi.fn(async () => {
          throw new Error("Cannot access contents of the page");
        }),
        /script couldn't run: Cannot access contents of the page/,
      ],
      [
        vi.fn(async () => [
          scan(0, {
            iframes: 3,
            shadowRoots: 2,
            hasDom: false,
            schemes: ["blob"],
          }),
        ]),
        /an on-demand injected script ran in 1 frames \(1 answered\) and removed 0 of 3 iframes \(2 shadow roots, no chrome\.dom, other iframe URLs: blob\)/,
      ],
    ] as const) {
      chrome.debugger.attach.mockClear();
      Object.assign(fakeBrowser.scripting, { executeScript });
      const { error } = await request(ws, {
        method: "attach",
        params: { tabId: 1 },
      });
      expect(error).toMatch(/Bitwarden/);
      expect(error).toMatch(explanation);
      expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
    }
  });

  it("lets go of a tab whose commands Chrome refuses without ending the session, and reports it detached (5ea4d22)", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });
    const executeScript = vi.fn(async () => [scan(1)]);
    Object.assign(fakeBrowser.scripting, { executeScript });
    chrome.debugger.sendCommand.mockRejectedValueOnce(blocked());
    // Chrome refuses to detach too, until the frame is gone
    chrome.debugger.detach.mockRejectedValueOnce(blocked());

    const { error } = await request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "Runtime.evaluate" },
    });
    expect(error).toMatch(
      /Chrome refused Runtime\.evaluate in tab 1 for another extension's frame/,
    );
    expect(executeScript).toHaveBeenCalledTimes(2);
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(2);
    expect(chrome.attached.has(1)).toBe(false);
    expect(events(ws, "detached")).toEqual([
      { tabId: 1, reason: "target_closed" },
    ]);
    // Until the daemon attaches again, commands fail at once
    expect(
      (
        await request(ws, {
          method: "cdp",
          params: { tabId: 1, method: "Runtime.evaluate" },
        })
      ).error,
    ).toMatch(/isn't attached/);

    expect(
      (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
    ).toBeUndefined();
    expect(chrome.attached.has(1)).toBe(true);
  });

  it("lets go of the tab once for commands refused at the same time (5ea4d22)", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });
    Object.assign(fakeBrowser.scripting, {
      executeScript: vi.fn(async () => [scan(1)]),
    });
    chrome.debugger.sendCommand.mockRejectedValue(blocked());

    const answers = await Promise.all(
      ["Runtime.evaluate", "DOM.getDocument", "Input.insertText"].map(
        (method) =>
          request(ws, { method: "cdp", params: { tabId: 1, method } }),
      ),
    );
    for (const { error } of answers) {
      expect(error).toMatch(/Chrome refused .* another extension's frame/);
    }
    expect(chrome.debugger.detach).toHaveBeenCalledTimes(1);
    expect(events(ws, "detached")).toEqual([
      { tabId: 1, reason: "target_closed" },
    ]);
  });

  it("keeps trying to let go of a tab whose frame keeps coming back, so the debugging bar goes (5ea4d22)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      chrome.addTab({ id: 1 });
      const { ws } = await startPaired(await createDaemonKey());
      await request(ws, { method: "attach", params: { tabId: 1 } });
      const executeScript = vi.fn(async () => [scan(1)]);
      Object.assign(fakeBrowser.scripting, { executeScript });
      chrome.debugger.sendCommand.mockRejectedValueOnce(blocked());
      let frameThere = true;
      chrome.debugger.detach.mockImplementation(async ({ tabId }) => {
        if (frameThere) {
          throw blocked();
        }
        chrome.attached.delete(tabId!);
      });

      expect(
        (
          await request(ws, {
            method: "cdp",
            params: { tabId: 1, method: "Runtime.evaluate" },
          })
        ).error,
      ).toMatch(/Chrome refused/);
      // Removing the frame and detaching, a bounded number of times (`MAX_DETACH_ATTEMPTS = 2`)
      expect(chrome.debugger.detach).toHaveBeenCalledTimes(2);
      expect(chrome.attached.has(1)).toBe(true);
      // Do NOT falsely emit `detached` while Chrome still holds the stuck session (prevents daemon re-attach loops)
      expect(events(ws, "detached")).toEqual([]);

      // The daemon's attach tries again, and explains why it can't
      const { error } = await request(ws, {
        method: "attach",
        params: { tabId: 1 },
      });
      expect(error).toMatch(/another extension's frame on the page blocks it/);
      expect(error).toMatch(/kept the tab's earlier debugger session/);
      expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);

      // Once the page stops adding the frame, the timer lets go and emits `detached`
      frameThere = false;
      await vi.advanceTimersByTimeAsync(2000);
      expect(chrome.attached.has(1)).toBe(false);
      expect(events(ws, "detached")).toEqual([
        { tabId: 1, reason: "target_closed" },
      ]);
      expect(
        (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
      ).toBeUndefined();
      expect(chrome.attached.has(1)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("passes the original URL of a subframe redirected into another extension's page (PR #234)", async () => {
    chrome.addTab({ id: 1, url: "https://app.example.com/" });
    const { ws } = await startPaired(await createDaemonKey());

    const beforeNav = (frameId: number, url: string, parentFrameId = 0) =>
      fakeBrowser.webNavigation.onBeforeNavigate.trigger({
        tabId: 1,
        frameId,
        parentFrameId: frameId === 0 ? -1 : parentFrameId,
        url,
        processId: 1,
        timeStamp: 1,
      } as Browser.webNavigation.WebNavigationBaseCallbackDetails);
    const committed = (frameId: number, url: string) =>
      fakeBrowser.webNavigation.onCommitted.trigger({
        tabId: 1,
        frameId,
        parentFrameId: frameId === 0 ? -1 : 0,
        url,
        processId: 1,
        timeStamp: 2,
        transitionType: "link",
        transitionQualifiers: [],
      } as unknown as Browser.webNavigation.WebNavigationTransitionCallbackDetails);

    // Subframes from an earlier page are cleared only when a new top-level navigation commits
    await beforeNav(9, "https://stale.example.com/");
    await committed(0, "https://app.example.com/");
    // Prerendered main frame (`parentFrameId === -1`) is ignored
    await beforeNav(77, "https://prerender.example.com/", -1);

    const widgetUrl = "https://widget.example.com/embed";
    const foreignUrl =
      "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/views/embed.html";
    await beforeNav(42, widgetUrl);
    // Uncommitted top-level nav (e.g. a download) must not clear tracked subframes
    await beforeNav(0, "https://app.example.com/download.pdf");
    // DNR redirect only surfaces the extension URL at `onCommitted`
    await committed(42, foreignUrl);

    chrome.debugger.attach.mockRejectedValueOnce(blocked());
    Object.assign(fakeBrowser.webNavigation, {
      getAllFrames: async () => [
        { frameId: 0, url: "https://app.example.com/" },
        { frameId: 42, url: foreignUrl },
      ],
    });
    const executeScript = vi.fn(async () => [scan(1)]);
    Object.assign(fakeBrowser.scripting, { executeScript });

    expect(
      (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
    ).toBeUndefined();

    expect(executeScript).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: 1, allFrames: true },
        world: "ISOLATED",
        args: [fakeBrowser.runtime.id, [widgetUrl]],
      }),
    );
    expect(chrome.attached.has(1)).toBe(true);
  });
});

describe("what the daemon can't reach through an attached tab", () => {
  it("refuses CDP commands that reach other sites or tabs, and navigating to browser pages", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });

    for (const method of [
      "Network.getAllCookies",
      "Network.getCookies",
      "Network.setCookie",
      "Storage.getCookies",
      "Storage.setCookies",
      "Storage.clearDataForOrigin",
      "IndexedDB.requestData",
      "Target.createTarget",
      "Target.attachToTarget",
    ]) {
      expect(
        (await request(ws, { method: "cdp", params: { tabId: 1, method } }))
          .error,
      ).toMatch(/doesn't allow/);
    }
    expect(
      (
        await request(ws, {
          method: "cdp",
          params: {
            tabId: 1,
            method: "Page.navigate",
            params: { url: "chrome://settings/" },
          },
        })
      ).error,
    ).toMatch(/browser page/);
    expect(
      chrome.debugger.sendCommand.mock.calls.map(([, method]) => method),
    ).toEqual(["Target.getTargetInfo"]);

    expect(
      await request(ws, {
        method: "cdp",
        params: {
          tabId: 1,
          method: "Page.navigate",
          params: { url: "https://example.com/next" },
        },
      }),
    ).toMatchObject({ result: {} });
  });

  it("detaches when an attached tab starts loading a browser page, before it commits", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });

    // A subframe doesn't detach the tab
    await fakeBrowser.webNavigation.onBeforeNavigate.trigger({
      tabId: 1,
      frameId: 3,
      parentFrameId: 0,
      url: "chrome://settings/",
      processId: 1,
      timeStamp: 0,
    } as Browser.webNavigation.WebNavigationBaseCallbackDetails);
    expect(chrome.attached.has(1)).toBe(true);

    await fakeBrowser.webNavigation.onBeforeNavigate.trigger({
      tabId: 1,
      frameId: 0,
      parentFrameId: -1,
      url: "chrome://settings/",
      processId: 1,
      timeStamp: 0,
    } as Browser.webNavigation.WebNavigationBaseCallbackDetails);
    await vi.waitFor(() =>
      expect(events(ws, "detached")).toEqual([
        { tabId: 1, reason: "not_allowed" },
      ]),
    );
    expect(chrome.attached.has(1)).toBe(false);
  });

  it("doesn't keep an attach that Stop or a navigation to a browser page overtook", async () => {
    chrome.addTab({ id: 1 });
    chrome.addTab({ id: 2 });
    const { ws, control } = await startPaired(await createDaemonKey());

    const attach = chrome.debugger.attach.getMockImplementation()!;
    chrome.debugger.attach.mockImplementationOnce(async (target) => {
      await attach(target);
      chrome.tabs.get(1)!.pendingUrl = "chrome://settings/";
    });
    expect(
      (await request(ws, { method: "attach", params: { tabId: 1 } })).error,
    ).toMatch(/can't use tab 1/);
    expect(chrome.attached.has(1)).toBe(false);

    chrome.debugger.attach.mockImplementationOnce(async (target) => {
      await attach(target);
      await control.stop();
    });
    expect(
      (await request(ws, { method: "attach", params: { tabId: 2 } })).error,
    ).toBe(PAUSED_MESSAGE);
    expect(chrome.attached.size).toBe(0);
    expect(control.debugger.attachedTabIds.size).toBe(0);
  });

  it("refuses tabs outside normal windows", async () => {
    chrome.addTab({ id: 1, url: "about:blank" });
    chrome.addTab({ id: 2, windowId: chrome.addPopupWindow() });
    const { ws } = await startPaired(await createDaemonKey());

    await vi.waitFor(async () =>
      expect((await latestState(ws)).tabs.map((tab) => tab.tabId)).toEqual([1]),
    );
    expect(
      (await request(ws, { method: "activateTab", params: { tabId: 2 } }))
        .error,
    ).toMatch(/normal window/);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("leaves tabs that pages open alone while paused, or when they open a browser page", async () => {
    chrome.addTab({ id: 1 });
    const { ws, control } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });

    const popupWindowId = chrome.addPopupWindow();
    chrome.addTab({
      id: 50,
      windowId: popupWindowId,
      url: "https://a.example/",
    });
    chrome.addTab({
      id: 51,
      windowId: popupWindowId,
      url: "chrome://settings/",
    });
    const opened = (tabId: number, url: string) =>
      fakeBrowser.webNavigation.onCreatedNavigationTarget.trigger({
        sourceTabId: 1,
        sourceProcessId: 1,
        sourceFrameId: 0,
        tabId,
        url,
        timeStamp: 0,
      });

    await opened(51, "chrome://settings/");
    await control.stop();
    await opened(50, "https://a.example/");
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(events(ws, "tabOpened")).toEqual([]);
    expect(chrome.tabs.get(50)!.windowId).toBe(popupWindowId);
    expect(chrome.tabs.get(51)!.windowId).toBe(popupWindowId);
  });
});

describe("Android Chromium browsers (BrowserMCP/mcp#223)", () => {
  it("uses tabs whose window the browser can't look up", async () => {
    chrome.addTab({ id: 1, active: true });
    chrome.simulateAndroid();
    const { ws } = await startPaired(await createDaemonKey());

    for (const method of ["activateTab", "attach"] as const) {
      expect(
        (await request(ws, { method, params: { tabId: 1 } })).error,
      ).toBeUndefined();
    }
    expect(chrome.attached.has(1)).toBe(true);
  });

  it("opens, assigns and closes agents' tabs where tabs can't be grouped", async () => {
    chrome.addTab({ id: 1, active: true });
    chrome.simulateAndroid();
    const { ws } = await startPaired(await createDaemonKey());
    const session = { id: "task-1", name: "task-1", clientName: "Claude Code" };

    const created = await request(ws, {
      method: "createTab",
      params: { url: "https://a.example/", session },
    });
    expect(created.error).toBeUndefined();
    const { tabId } = created.result as { tabId: number };
    // One new tab, in the window the user's tabs are in, and none left behind
    expect([...chrome.tabs.keys()]).toEqual([1, tabId]);
    expect(chrome.tabs.get(tabId)).toMatchObject({ windowId: 1, groupId: -1 });
    await vi.waitFor(async () =>
      expect(
        (await latestState(ws)).tabs.find((tab) => tab.tabId === tabId),
      ).toMatchObject({ sessionId: "task-1", origin: "ai" }),
    );

    expect(
      (
        await request(ws, {
          method: "groupTab",
          params: { tabId: 1, session, origin: "user" },
        })
      ).error,
    ).toBeUndefined();
    await vi.waitFor(async () =>
      expect(
        (await latestState(ws)).tabs.find((tab) => tab.tabId === 1),
      ).toMatchObject({ sessionId: "task-1", origin: "user" }),
    );

    expect(
      (await request(ws, { method: "closeTab", params: { tabId } })).error,
    ).toBeUndefined();
    expect(chrome.tabs.has(tabId)).toBe(false);
  });
});

describe("tab groups", () => {
  it("opens agents' tabs in the background in a named group per session, each session in its own color", async () => {
    chrome.addTab({ id: 1, active: true });
    const { ws, control } = await startPaired(await createDaemonKey());

    const a = await request(ws, {
      method: "createTab",
      params: {
        url: "https://a.example/",
        session: { id: "task-1", name: "task-1", clientName: "Claude Code" },
      },
    });
    const b = await request(ws, {
      method: "createTab",
      params: {
        session: { id: "task-2", name: "task-2", clientName: "Cursor" },
      },
    });
    const a2 = await request(ws, {
      method: "createTab",
      params: {
        session: { id: "task-1", name: "task-1", clientName: "Claude Code" },
      },
    });
    const tabA = chrome.tabs.get((a.result as { tabId: number }).tabId)!;
    const tabB = chrome.tabs.get((b.result as { tabId: number }).tabId)!;
    const tabA2 = chrome.tabs.get((a2.result as { tabId: number }).tabId)!;

    expect(tabA.active).toBe(false);
    expect(tabB.url).toBe("about:blank");
    expect(tabA2.groupId).toBe(tabA.groupId);
    expect(chrome.groups.get(tabA.groupId)).toMatchObject({
      title: "task-1",
      color: "blue",
    });
    expect(chrome.groups.get(tabB.groupId)).toMatchObject({
      title: "task-2",
      color: "red",
    });
    // The extension's own grouping isn't a user's drag
    expect(events(ws, "tabAssigned")).toEqual([]);
    const state = await vi.waitFor(async () => {
      const state = await latestState(ws);
      expect(state.tabs).toHaveLength(4);
      return state;
    });
    expect(state.tabs.find((tab) => tab.tabId === tabB.id)).toMatchObject({
      sessionId: "task-2",
      origin: "ai",
    });

    const view = await control.getView();
    expect(view.sessions).toHaveLength(2);
    expect(view.sessions[0]).toMatchObject({
      id: "task-1",
      name: "task-1",
      clientName: "Claude Code",
      color: "blue",
    });
    expect(view.sessions[0].tabs.map((t) => t.origin)).toEqual(["ai", "ai"]);
  });

  it("reports tabs the user drags into a session's group or out of it, marking user drags as user origin", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    const created = await request(ws, {
      method: "createTab",
      params: { session: { id: "task-1", name: "task-1" } },
    });
    const aiTabId = (created.result as { tabId: number }).tabId;
    const [groupId] = chrome.groups.keys();

    await chrome.dragTab(1, groupId);
    await vi.waitFor(() =>
      expect(events(ws, "tabAssigned")).toEqual([
        { tabId: 1, sessionId: "task-1" },
      ]),
    );
    await vi.waitFor(async () =>
      expect(
        (await latestState(ws)).tabs.find((t) => t.tabId === 1),
      ).toMatchObject({ sessionId: "task-1", origin: "user" }),
    );

    // Dragging an AI tab out clears its AI origin; dragging it back marks it "user"
    await chrome.dragTab(aiTabId, -1);
    await vi.waitFor(() =>
      expect(events(ws, "tabAssigned")).toEqual([
        { tabId: 1, sessionId: "task-1" },
        { tabId: aiTabId, sessionId: null },
      ]),
    );
    await chrome.dragTab(aiTabId, groupId);
    await vi.waitFor(async () =>
      expect(
        (await latestState(ws)).tabs.find((t) => t.tabId === aiTabId),
      ).toMatchObject({ sessionId: "task-1", origin: "user" }),
    );

    await chrome.dragTab(1, -1);
    // A group that isn't a session's is the user's own
    chrome.groups.set(999, { id: 999, windowId: 1 });
    await chrome.dragTab(1, 999);
    await vi.waitFor(() => expect(events(ws, "tabAssigned")).toHaveLength(4));
  });

  it("only assigns pinned tabs, since grouping unpins them, and keeps them assigned", async () => {
    chrome.addTab({ id: 1, pinned: true });
    const { ws } = await startPaired(await createDaemonKey());

    await request(ws, {
      method: "groupTab",
      params: {
        tabId: 1,
        session: { id: "task-1", name: "task-1" },
        origin: "user",
      },
    });
    expect(chrome.tabs.get(1)).toMatchObject({ pinned: true, groupId: -1 });
    await vi.waitFor(async () =>
      expect((await latestState(ws)).tabs[0]).toMatchObject({
        tabId: 1,
        sessionId: "task-1",
        origin: "user",
      }),
    );
    await chrome.updateTab(1, { title: "Changed" });
    expect(events(ws, "tabAssigned")).toEqual([]);

    await request(ws, {
      method: "groupTab",
      params: { tabId: 1, session: null },
    });
    await vi.waitFor(async () =>
      expect((await latestState(ws)).tabs[0].sessionId).toBeUndefined(),
    );
  });

  it("gives every session a different color while Chrome's 9 last", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    for (let i = 0; i < 9; i++) {
      await request(ws, {
        method: "createTab",
        params: { session: { id: `task-${i + 1}`, name: `task-${i + 1}` } },
      });
    }
    const colors = [...chrome.groups.values()].map((group) => group.color);
    expect(new Set(colors).size).toBe(9);
  });

  it("puts tabs that an agent's AI page opens in its group with origin ai, while user-dragged openers produce origin user", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    const created = await request(ws, {
      method: "createTab",
      params: {
        url: "https://shop.example/",
        session: { id: "task-1", name: "task-1" },
      },
    });
    const openerId = (created.result as { tabId: number }).tabId;
    await request(ws, { method: "attach", params: { tabId: openerId } });

    const popupWindowId = chrome.addPopupWindow();
    chrome.addTab({
      id: 50,
      windowId: popupWindowId,
      url: "https://pay.example/",
    });
    await fakeBrowser.webNavigation.onCreatedNavigationTarget.trigger({
      sourceTabId: openerId,
      sourceProcessId: 1,
      sourceFrameId: 0,
      tabId: 50,
      url: "https://pay.example/",
      timeStamp: 0,
    });

    await vi.waitFor(() =>
      expect(events(ws, "tabOpened")).toEqual([
        {
          tabId: 50,
          openerTabId: openerId,
          url: "https://pay.example/",
          origin: "ai",
        },
      ]),
    );
    const popupTab = chrome.tabs.get(50)!;
    expect(chrome.windows.get(popupTab.windowId)?.type).toBe("normal");
    expect(popupTab.groupId).toBe(chrome.tabs.get(openerId)!.groupId);
    expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);

    // A user-dragged tab in the same session opening a child tab yields origin: "user"
    await chrome.dragTab(1, chrome.tabs.get(openerId)!.groupId);
    await vi.waitFor(() => expect(events(ws, "tabAssigned")).toHaveLength(1));
    chrome.addTab({ id: 51, url: "https://docs.example/" });
    await fakeBrowser.webNavigation.onCreatedNavigationTarget.trigger({
      sourceTabId: 1,
      sourceProcessId: 1,
      sourceFrameId: 0,
      tabId: 51,
      url: "https://docs.example/",
      timeStamp: 0,
    });
    await vi.waitFor(() => expect(events(ws, "tabOpened")).toHaveLength(2));
    expect(events(ws, "tabOpened")[1]).toEqual({
      tabId: 51,
      openerTabId: 1,
      url: "https://docs.example/",
      origin: "user",
    });
  });

  it("doesn't report tabs that the user's own tabs open", async () => {
    chrome.addTab({ id: 1 });
    chrome.addTab({ id: 2 });
    const { ws } = await startPaired(await createDaemonKey());
    await fakeBrowser.webNavigation.onCreatedNavigationTarget.trigger({
      sourceTabId: 1,
      sourceProcessId: 1,
      sourceFrameId: 0,
      tabId: 2,
      url: "https://example.com/",
      timeStamp: 0,
    });
    expect(events(ws, "tabOpened")).toEqual([]);
  });
});

describe("the badge", () => {
  it("counts attached tabs in the color of the session that acted last, and is empty when none are", async () => {
    chrome.addTab({ id: 1 });
    chrome.addTab({ id: 2 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, {
      method: "createTab",
      params: { session: { id: "task-1", name: "task-1" } },
    });
    await request(ws, {
      method: "createTab",
      params: { session: { id: "task-2", name: "task-2" } },
    });

    await request(ws, { method: "attach", params: { tabId: 1 } });
    await request(ws, { method: "attach", params: { tabId: 2 } });
    await request(ws, { method: "activity", params: { sessionId: "task-2" } });
    await vi.waitFor(async () => expect(await badgeText()).toBe("2"));
    expect(await fakeBrowser.action.getBadgeBackgroundColor({})).toEqual(
      hexToRgba(TAB_GROUP_HEX.red),
    );

    await request(ws, { method: "detach", params: { tabId: 1 } });
    await vi.waitFor(async () => expect(await badgeText()).toBe("1"));
    await request(ws, { method: "detach", params: { tabId: 2 } });
    await vi.waitFor(async () => expect(await badgeText()).toBe(""));
    expect(chrome.attached.size).toBe(0);
    // Detaches the daemon asked for aren't reported back
    expect(events(ws, "detached")).toEqual([]);
  });

  it('shows "!" when a 0.1.x server answers on 9009', async () => {
    const { control } = await start({ 9009: "legacy" });
    const old = await vi.waitFor(() => {
      const ws = FakeWebSocket.latest("localhost:9009");
      if (!ws) {
        throw new Error("Not yet");
      }
      return ws;
    });
    old.open();
    await vi.waitFor(async () => expect(await badgeText()).toBe("!"));
    expect((await control.getView()).legacyServer).toBe(true);
  });
});

describe("hooks", () => {
  it("passes connecting and pairing to onEvent, and each activity to onActivity", async () => {
    const onEvent = vi.fn();
    const onActivity = vi.fn();
    const { ws } = await startPaired(await createDaemonKey(), {
      onEvent,
      onActivity,
    });

    expect(onEvent).toHaveBeenCalledWith(
      "daemon connected",
      expect.objectContaining({ paired: false }),
    );
    expect(onEvent).toHaveBeenCalledWith("daemon paired", undefined);
    await request(ws, { method: "activity", params: { sessionId: "task-1" } });
    expect(onActivity).toHaveBeenCalledOnce();
  });

  it("stays connected when onEvent throws, and answers activity when onActivity fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { control, ws } = await startPaired(await createDaemonKey(), {
      onEvent: () => {
        throw new Error("Analytics are down");
      },
      onActivity: async () => {
        throw new Error("Storage is full");
      },
    });

    expect((await control.getView()).connection).toMatchObject({
      state: "connected",
      pairing: "paired",
    });
    const response = await request(ws, {
      method: "activity",
      params: { sessionId: "task-1" },
    });
    expect(response).not.toHaveProperty("error");
  });
});

describe("cleanupSession and cleanupPolicy", () => {
  it("exposes cleanupPolicy only when paired, syncs updates, and safely cleans up mixed sessions", async () => {
    chrome.addTab({ id: 1, url: "https://user.example/" });
    const key = await createDaemonKey();
    const { ws, control } = await start();
    await welcome(ws, key);

    await vi.waitFor(async () => {
      const status = await connectionStatusItem.getValue();
      if (status.state !== "connected") {
        throw new Error("Not connected");
      }
      return status;
    });
    expect(await latestState(ws)).not.toHaveProperty("cleanupPolicy");

    await control.allow(key.publicKey);
    await vi.waitFor(async () =>
      expect((await latestState(ws)).cleanupPolicy).toEqual({
        onSessionEnd: "close-ai-tabs",
        idleTimeoutMinutes: 30,
      }),
    );

    await control.setCleanupPolicy({
      onSessionEnd: "ungroup-only",
      idleTimeoutMinutes: 15,
    });
    expect((await latestState(ws)).cleanupPolicy).toEqual({
      onSessionEnd: "ungroup-only",
      idleTimeoutMinutes: 15,
    });
    expect((await control.getView()).cleanupPolicy).toEqual({
      onSessionEnd: "ungroup-only",
      idleTimeoutMinutes: 15,
    });

    await control.setCleanupPolicy({
      onSessionEnd: "close-ai-tabs",
      idleTimeoutMinutes: 30,
    });
    const created = await request(ws, {
      method: "createTab",
      params: {
        url: "https://ai.example/",
        session: { id: "task-1", name: "task-1" },
      },
    });
    const aiTabId = (created.result as { tabId: number }).tabId;
    await request(ws, {
      method: "groupTab",
      params: {
        tabId: 1,
        session: { id: "task-1", name: "task-1" },
        origin: "user",
      },
    });
    await request(ws, { method: "attach", params: { tabId: 1 } });
    await request(ws, { method: "attach", params: { tabId: aiTabId } });

    const cleanupRes = await request(ws, {
      method: "cleanupSession",
      params: { sessionId: "task-1", reason: "ended" },
    });
    expect(cleanupRes.result).toEqual({
      closedTabIds: [aiTabId],
      ungroupedTabIds: [1],
    });
    expect(chrome.tabs.has(aiTabId)).toBe(false);
    expect(chrome.tabs.has(1)).toBe(true);
    expect(chrome.tabs.get(1)!.groupId).toBe(-1);
    expect(chrome.attached.size).toBe(0);
    expect((await control.getView()).sessions).toEqual([]);
  });

  it("refuses closeTab on pre-existing or user-dragged tabs, while allowing it on AI-opened tabs", async () => {
    chrome.addTab({ id: 1, url: "https://user-existing.example/" });
    chrome.addTab({ id: 2, url: "https://user-dragged.example/" });
    const { ws } = await startPaired(await createDaemonKey());

    const created = await request(ws, {
      method: "createTab",
      params: {
        url: "https://ai.example/",
        session: { id: "task-1", name: "task-1" },
      },
    });
    const aiTabId = (created.result as { tabId: number }).tabId;
    const groupId = chrome.tabs.get(aiTabId)!.groupId;

    // Pre-existing user tab (unrecorded)
    expect(
      (await request(ws, { method: "closeTab", params: { tabId: 1 } })).error,
    ).toMatch(/only AI-opened tabs can be closed/);
    expect(chrome.tabs.has(1)).toBe(true);

    // User-dragged tab inside the session group (origin === "user")
    await chrome.dragTab(2, groupId);
    await vi.waitFor(() => expect(events(ws, "tabAssigned")).toHaveLength(1));
    expect(
      (await request(ws, { method: "closeTab", params: { tabId: 2 } })).error,
    ).toMatch(/only AI-opened tabs can be closed/);
    expect(chrome.tabs.has(2)).toBe(true);

    // AI-opened tab CAN be closed
    expect(
      (await request(ws, { method: "closeTab", params: { tabId: aiTabId } }))
        .error,
    ).toBeUndefined();
    expect(chrome.tabs.has(aiTabId)).toBe(false);
  });

  it("refuses cleanupSession while paused", async () => {
    const { ws, control } = await startPaired(await createDaemonKey());
    await control.stop();
    const res = await request(ws, {
      method: "cleanupSession",
      params: { sessionId: "task-1", reason: "ended" },
    });
    expect(res.error).toBe(PAUSED_MESSAGE);
  });

  it("exposes daemonVersion in BrowserControlView for connected, updateServer, and updateExtension states", async () => {
    const { control } = await start({});
    control.connection.stop();
    await vi.waitFor(async () =>
      expect(await connectionStatusItem.getValue()).toEqual({
        state: "searching",
      }),
    );
    expect((await control.getView()).daemonVersion).toBeUndefined();

    await connectionStatusItem.setValue({
      state: "updateServer",
      daemonVersion: "2.5.0",
    });
    expect((await control.getView()).daemonVersion).toBe("2.5.0");

    await connectionStatusItem.setValue({
      state: "updateExtension",
      daemonVersion: "3.0.0",
    });
    expect((await control.getView()).daemonVersion).toBe("3.0.0");

    await connectionStatusItem.setValue({
      state: "connected",
      port: 9010,
      daemonVersion: "2.6.0",
      publicKey: "key",
      pairing: "paired",
    });
    expect((await control.getView()).daemonVersion).toBe("2.6.0");

    await connectionStatusItem.setValue({ state: "untrusted" });
    expect((await control.getView()).daemonVersion).toBeUndefined();
  });
});

describe("the custom port", () => {
  it("reconnects on the port the user sets, and goes back to the default ports when cleared", async () => {
    const { control, ws } = await start({ 9010: "daemon", 9123: "daemon" });
    expect((await control.getView()).relayPort).toBeNull();

    await control.setRelayPort(9123);
    expect((await control.getView()).relayPort).toBe(9123);
    await vi.waitFor(() => expect(ws.readyState).toBe(FakeWebSocket.CLOSED));
    // After the first retry delay (1 s)
    await vi.waitFor(
      () => expect(FakeWebSocket.latest("9123/extension")).toBeDefined(),
      { timeout: 4000 },
    );

    await control.setRelayPort(null);
    expect((await control.getView()).relayPort).toBeNull();
  });

  it("refuses ports the daemon can't use", async () => {
    const { control } = await start({});
    for (const port of [0, 80, 1023, 9009, 65536, 1.5, Number.NaN]) {
      await expect(control.setRelayPort(port)).rejects.toThrow("Invalid port");
    }
    expect((await control.getView()).relayPort).toBeNull();
  });
});

describe("Stop and Resume", () => {
  it("detaches every tab, refuses agents and keeps tabs open until Resume, across a service worker restart", async () => {
    chrome.addTab({ id: 1 });
    chrome.addTab({ id: 2 });
    const key = await createDaemonKey();
    const { ws, control } = await startPaired(key);
    await request(ws, { method: "attach", params: { tabId: 1 } });
    await request(ws, { method: "attach", params: { tabId: 2 } });

    await control.stop();
    expect(chrome.attached.size).toBe(0);
    expect(chrome.tabs.size).toBe(2);
    expect(await badgeText()).toBe("");
    expect((await latestState(ws)).paused).toBe(true);
    expect(events(ws, "detached")).toEqual([
      { tabId: 1, reason: "paused" },
      { tabId: 2, reason: "paused" },
    ]);
    for (const req of [
      { method: "attach", params: { tabId: 1 } },
      {
        method: "createTab",
        params: { session: { id: "task-1", name: "task-1" } },
      },
      { method: "activateTab", params: { tabId: 1 } },
    ] as ExtensionRequest[]) {
      expect((await request(ws, req)).error).toBe(PAUSED_MESSAGE);
    }

    // The service worker restarts: paused comes back from storage.session
    stopListeners.forEach((stop) => stop());
    stopListeners = [];
    const restarted = await start();
    expect(restarted.ws.messages("hello")[0].state.paused).toBe(true);
    await welcome(restarted.ws, key);
    expect(
      (await request(restarted.ws, { method: "attach", params: { tabId: 1 } }))
        .error,
    ).toBe(PAUSED_MESSAGE);

    await restarted.control.resume();
    expect(await pausedItem.getValue()).toBe(false);
    expect((await latestState(restarted.ws)).paused).toBe(false);
    expect(
      await request(restarted.ws, { method: "attach", params: { tabId: 1 } }),
    ).toMatchObject({ result: { targetInfo: { targetId: "target-1" } } });
  });

  it("pauses when the user clicks Cancel on Chrome's debugging bar", async () => {
    chrome.addTab({ id: 1 });
    const { ws } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });

    chrome.attached.delete(1);
    await chrome.debugger.onDetach.trigger({ tabId: 1 }, "canceled_by_user");
    await vi.waitFor(async () =>
      expect(await pausedItem.getValue()).toBe(true),
    );
    expect(events(ws, "detached")).toContainEqual({
      tabId: 1,
      reason: "canceled_by_user",
    });
    await vi.waitFor(async () =>
      expect((await latestState(ws)).paused).toBe(true),
    );
  });
});

describe("the connection status", () => {
  it("doesn't show a connection from before the service worker restarted", async () => {
    await connectionStatusItem.setValue({
      state: "connected",
      port: 9010,
      daemonVersion: "2.0.0",
      publicKey: "key",
      code: "482 913",
      pairing: "paired",
    });
    await start({});
    await vi.waitFor(async () =>
      expect(await connectionStatusItem.getValue()).toEqual({
        state: "searching",
      }),
    );
  });
});

function hexToRgba(hex: string) {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255, 255];
}

describe("this browser profile (several browsers on one daemon)", () => {
  /** The service worker stops, so the next `start()` is a restart */
  function stopServiceWorker() {
    stopListeners.forEach((stop) => stop());
    stopListeners = [];
  }

  it("sends the same browserId and instanceId in every hello, across service worker restarts", async () => {
    const { ws, control } = await start();
    const [hello] = ws.messages("hello");
    expect(isValidBrowserId(hello.browserId)).toBe(true);
    expect(isValidInstanceId(hello.instanceId)).toBe(true);
    expect(await browserIdItem.getValue()).toBe(hello.browserId);
    expect(await instanceIdItem.getValue()).toBe(hello.instanceId);
    expect((await control.getView()).instanceId).toBe(hello.instanceId);

    stopServiceWorker();
    const again = await start();
    expect(again.ws.messages("hello")[0].browserId).toBe(hello.browserId);
    expect(again.ws.messages("hello")[0].instanceId).toBe(hello.instanceId);
  });

  it("replaces a stored browserId or instanceId that isn't valid", async () => {
    await browserIdItem.setValue("not an id");
    await instanceIdItem.setValue("bad-id");
    const { ws } = await start();
    const { browserId, instanceId } = ws.messages("hello")[0];
    expect(isValidBrowserId(browserId)).toBe(true);
    expect(isValidInstanceId(instanceId)).toBe(true);
    expect(await browserIdItem.getValue()).toBe(browserId);
    expect(await instanceIdItem.getValue()).toBe(instanceId);
  });

  it("sends the label in state, at once when it changes", async () => {
    const key = await createDaemonKey();
    const { ws, control } = await startPaired(key);
    expect(await latestState(ws)).not.toHaveProperty("label");

    const sent = events(ws, "state").length;
    await control.setLabel("  Work  ");
    // Not debounced: sent before `setLabel()` resolves
    expect(events(ws, "state")).toHaveLength(sent + 1);
    expect(await latestState(ws)).toMatchObject({ label: "Work" });
    expect((await control.getView()).label).toBe("Work");

    await control.setLabel("x".repeat(60));
    expect((await latestState(ws)).label).toBe("x".repeat(40));

    // Kept across restarts, and sent once the daemon proved its key
    stopServiceWorker();
    const again = await start();
    expect(again.ws.messages("hello")[0].state).not.toHaveProperty("label");
    await welcome(again.ws, key);
    await vi.waitFor(async () =>
      expect((await latestState(again.ws)).label).toBe("x".repeat(40)),
    );

    // Empty unsets it
    await again.control.setLabel("   ");
    expect(await latestState(again.ws)).not.toHaveProperty("label");
    expect((await again.control.getView()).label).toBeNull();
  });

  it("sends neither the label nor focus before the user allowed the daemon's key", async () => {
    chrome.addTab({ id: 1 });
    await lastFocusedAtItem.setValue(1000);
    const { ws, control } = await start();
    await control.setLabel("Personal");
    expect(ws.messages("hello")[0].state).toEqual({
      tabs: [],
      paused: false,
      pairing: "pending",
    });
    const key = await createDaemonKey();
    await welcome(ws, key);
    await vi.waitFor(async () =>
      expect(await connectionStatusItem.getValue()).toMatchObject({
        pairing: "pending",
      }),
    );
    await control.setLabel("Work");
    expect(await latestState(ws)).toEqual({
      tabs: [],
      paused: false,
      pairing: "pending",
    });

    await control.allow(key.publicKey);
    expect(await latestState(ws)).toMatchObject({
      label: "Work",
      lastFocusedAt: 1000,
    });
  });

  it("reports when a window of this profile gained focus, and keeps it across restarts", async () => {
    const { ws } = await startPaired(await createDaemonKey());
    expect(await latestState(ws)).not.toHaveProperty("lastFocusedAt");

    const before = Date.now();
    await fakeBrowser.windows.onFocusChanged.trigger(1);
    await vi.waitFor(async () =>
      expect((await latestState(ws)).lastFocusedAt).toBeGreaterThanOrEqual(
        before,
      ),
    );
    const { lastFocusedAt } = await latestState(ws);

    stopServiceWorker();
    const again = await startPaired(await createDaemonKey());
    expect((await latestState(again.ws)).lastFocusedAt).toBe(lastFocusedAt);
  });

  it("keeps the latest focus when focus events finish out of order", async () => {
    await startPaired(await createDaemonKey());
    const later = Date.now() + 60_000;
    await lastFocusedAtItem.setValue(later);
    await fakeBrowser.windows.onFocusChanged.trigger(1);
    expect(await lastFocusedAtItem.getValue()).toBe(later);
  });

  it("ignores focus leaving the browser and windows it doesn't expose", async () => {
    const { ws } = await startPaired(await createDaemonKey());
    const incognito = chrome.addIncognitoWindow();
    const popup = chrome.addPopupWindow();

    // WINDOW_ID_NONE, an incognito window without access, a popup, a window that's gone
    for (const windowId of [-1, incognito, popup, 999]) {
      await fakeBrowser.windows.onFocusChanged.trigger(windowId);
    }
    expect(await lastFocusedAtItem.getValue()).toBeNull();

    chrome.setIncognitoAccess(true);
    await fakeBrowser.windows.onFocusChanged.trigger(incognito);
    await vi.waitFor(async () =>
      expect(await latestState(ws)).toHaveProperty("lastFocusedAt"),
    );
  });

  it("gathers focus changes into one state, and connects for none", async () => {
    const { ws } = await startPaired(await createDaemonKey());
    await latestState(ws);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const sent = events(ws, "state").length;
    const sockets = FakeWebSocket.instances.length;

    for (let i = 0; i < 5; i++) {
      await fakeBrowser.windows.onFocusChanged.trigger(1);
    }
    await vi.waitFor(() => expect(events(ws, "state")).toHaveLength(sent + 1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(events(ws, "state")).toHaveLength(sent + 1);
    expect(FakeWebSocket.instances).toHaveLength(sockets);
  });
});

describe("MV3 resilience, debugger recovery, background protection & diagnostics", () => {
  it("announces all new capabilities in hello and serves getDiagnostics even while paused", async () => {
    chrome.addTab({ id: 1, url: "https://diag.example/" });
    const key = await createDaemonKey();
    const { ws, control } = await startPaired(key);

    const [hello] = ws.messages("hello");
    expect(hello.capabilities).toEqual(
      expect.arrayContaining([
        NATIVE_TAB_OPS_CAPABILITY,
        NATIVE_CAPTURE_CAPABILITY,
        DIAGNOSTICS_CAPABILITY,
        BG_PROTECT_CAPABILITY,
        DEFAULT_INSTANCE_CAPABILITY,
      ]),
    );

    await request(ws, { method: "attach", params: { tabId: 1 } });
    const diagRes = await request(ws, {
      method: "getDiagnostics",
      params: { maxEvents: 10 },
    });
    expect(diagRes.error).toBeUndefined();
    const diag = diagRes.result as ExtensionDiagnostics;
    expect(diag.protocolVersion).toBe(2);
    expect(isValidInstanceId(diag.instanceId)).toBe(true);
    expect(diag.attachedTabIds).toEqual([1]);
    expect(diag.wsConnectedAt).toBeTypeOf("number");
    expect(diag.recentEvents.length).toBeGreaterThan(0);
    expect(diag.recentEvents.length).toBeLessThanOrEqual(10);
    expect(diag.recentEvents.some((e) => e.type === "debugger_attach")).toBe(
      true,
    );

    // Still readable while paused so `browsermcp doctor` works after Stop
    await control.stop();
    const pausedDiag = await request(ws, {
      method: "getDiagnostics",
      params: {},
    });
    expect(pausedDiag.error).toBeUndefined();
    expect((pausedDiag.result as ExtensionDiagnostics).attachedTabIds).toEqual(
      [],
    );
  });

  it("ensures watchdog alarm idempotently without resetting an existing 0.5m alarm", async () => {
    const createSpy = vi.spyOn(fakeBrowser.alarms, "create");
    await ensureWatchdogAlarm();
    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(createSpy).toHaveBeenCalledWith(WATCHDOG_ALARM, {
      periodInMinutes: 0.5,
    });

    // Second call finds the existing 0.5m alarm and does NOT re-create it
    await ensureWatchdogAlarm();
    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it("recovers live persisted chrome.debugger sessions across SW restart without detaching, and detaches unresponsive ones", async () => {
    chrome.addTab({ id: 1, url: "https://live.example/" });
    chrome.addTab({ id: 2, url: "https://hung.example/" });
    // Simulate sessions left attached in Chrome before an MV3 SW restart
    chrome.attached.add(1);
    chrome.attached.add(2);
    await attachedTabIdsItem.setValue([1, 2]);

    const origSend = chrome.debugger.sendCommand.getMockImplementation()!;
    chrome.debugger.sendCommand.mockImplementation(
      async (target, method, params) => {
        if (target.tabId === 2 && method === "Page.getLayoutMetrics") {
          return new Promise<never>(() => {});
        }
        return origSend(target, method, params);
      },
    );

    const key = await createDaemonKey();
    const { control, ws } = await startPaired(key, {
      recoverProbeTimeoutMs: 60,
    });

    await vi.waitFor(() => {
      expect(control.debugger.isAttached(1)).toBe(true);
      expect(chrome.attached.has(1)).toBe(true);
      expect(chrome.attached.has(2)).toBe(false);
    });
    // Tab 1 was seamlessly adopted without calling attach() or detach() on it
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 2 });

    // Stale CDP domains from the pre-restart Playwright session were reset on recovered tab 1
    const resetMethodsForTab1 = chrome.debugger.sendCommand.mock.calls
      .filter(([target]) => target.tabId === 1)
      .map(([, method, params]) => ({ method, params }));
    expect(resetMethodsForTab1).toEqual(
      expect.arrayContaining([
        {
          method: "Emulation.setFocusEmulationEnabled",
          params: { enabled: false },
        },
        { method: "Runtime.disable", params: undefined },
        { method: "Page.disable", params: undefined },
        { method: "DOM.disable", params: undefined },
        { method: "Network.disable", params: undefined },
        { method: "Log.disable", params: undefined },
      ]),
    );

    // Attaching to already-recovered tab 1 returns target info without flashing Chrome's bar
    const res = await request(ws, { method: "attach", params: { tabId: 1 } });
    expect(res.error).toBeUndefined();
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("recovers from stale 'Another debugger is already attached' via single detach, but reports DevTools occupancy when detach says not attached", async () => {
    chrome.addTab({ id: 1, url: "https://stale.example/" });
    chrome.addTab({ id: 2, url: "https://devtools.example/" });
    const { ws } = await startPaired(await createDaemonKey());

    // Case 1: Chrome reports already attached for our own stale session -> detach succeeds -> reattach succeeds
    chrome.attached.add(1);
    const res1 = await request(ws, { method: "attach", params: { tabId: 1 } });
    expect(res1.error).toBeUndefined();
    expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: 1 });
    expect(chrome.attached.has(1)).toBe(true);

    // Case 2: User DevTools holds tab 2 -> attach throws already attached, detach throws not attached -> clear user error
    chrome.debugger.attach.mockRejectedValueOnce(
      new Error("Another debugger is already attached"),
    );
    const res2 = await request(ws, { method: "attach", params: { tabId: 2 } });
    expect(res2.error).toMatch(
      /DevTools or another debugger is already attached/i,
    );
    expect(chrome.attached.has(2)).toBe(false);
  });

  it("rejects in-flight CDP commands immediately on onDetach, updates tabId on tabs.onReplaced, and handles releaseTabDebugger", async () => {
    chrome.addTab({ id: 1, url: "https://inflight.example/" });
    chrome.addTab({ id: 2, url: "https://replace.example/" });
    const { ws, control } = await startPaired(await createDaemonKey());

    await request(ws, { method: "attach", params: { tabId: 1 } });
    chrome.debugger.sendCommand.mockImplementationOnce(
      () => new Promise<never>(() => {}),
    );
    const pending = request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "Page.captureScreenshot" },
    });
    await vi.waitFor(() =>
      expect(chrome.debugger.sendCommand).toHaveBeenCalledWith(
        { tabId: 1 },
        "Page.captureScreenshot",
        undefined,
      ),
    );

    chrome.attached.delete(1);
    await chrome.debugger.onDetach.trigger({ tabId: 1 }, "target_closed");
    expect((await pending).error).toMatch(/detached from tab 1/i);

    // tabs.onReplaced migrates debugger attachment
    await request(ws, { method: "attach", params: { tabId: 2 } });
    await (
      fakeBrowser.tabs.onReplaced as unknown as {
        trigger: (addedTabId: number, removedTabId: number) => Promise<unknown>;
      }
    ).trigger(22, 2);
    expect(control.debugger.isAttached(2)).toBe(false);
    expect(control.debugger.isAttached(22)).toBe(true);

    // releaseTabDebugger detaches attached tab and returns false when already detached
    const rel1 = await request(ws, {
      method: "releaseTabDebugger",
      params: { tabId: 22, reason: "idle-auto-detach" },
    });
    expect(rel1.result).toEqual({
      tabId: 22,
      detached: true,
    } satisfies ReleaseTabDebuggerResult);
    expect(control.debugger.isAttached(22)).toBe(false);

    const rel2 = await request(ws, {
      method: "releaseTabDebugger",
      params: { tabId: 22 },
    });
    expect(rel2.result).toEqual({
      tabId: 22,
      detached: false,
    } satisfies ReleaseTabDebuggerResult);
  });

  it("handles protectTab RPC and exposes autoDiscardable/frozen on ExposedTab", async () => {
    chrome.addTab({
      id: 1,
      url: "https://bg.example/",
      active: false,
      frozen: true,
    });
    const { ws } = await startPaired(await createDaemonKey());

    const res = await request(ws, {
      method: "protectTab",
      params: { tabId: 1 },
    });
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({
      tabId: 1,
      autoDiscardable: false,
      discarded: false,
      frozen: true,
      active: false,
      windowState: "normal",
    } satisfies ProtectTabResult);

    await vi.waitFor(async () =>
      expect(
        (await latestState(ws)).tabs.find((t) => t.tabId === 1),
      ).toMatchObject({
        tabId: 1,
        autoDiscardable: false,
        frozen: true,
      }),
    );
  });

  it("protects _blank tabs opened by background managed tabs and immediately restores stolen user focus", async () => {
    chrome.addTab({
      id: 1,
      url: "https://user-reading.example/",
      active: true,
    });
    const { ws } = await startPaired(await createDaemonKey());

    const created = await request(ws, {
      method: "createTab",
      params: {
        url: "https://ai-bg.example/",
        session: { id: "task-1", name: "task-1" },
      },
    });
    const openerId = (created.result as { tabId: number }).tabId;

    // User tab 1 is active; now the background AI tab triggers a _blank tab that steals focus
    chrome.tabs.get(1)!.active = false;
    chrome.addTab({
      id: 60,
      url: "https://blank-child.example/",
      active: true,
    });
    await fakeBrowser.tabs.onActivated.trigger({ tabId: 60, windowId: 1 });
    await fakeBrowser.webNavigation.onCreatedNavigationTarget.trigger({
      sourceTabId: openerId,
      sourceProcessId: 1,
      sourceFrameId: 0,
      tabId: 60,
      url: "https://blank-child.example/",
      timeStamp: 0,
    });

    await vi.waitFor(() => {
      expect(chrome.tabs.get(60)?.autoDiscardable).toBe(false);
      expect(chrome.tabs.get(60)?.groupId).toBe(
        chrome.tabs.get(openerId)?.groupId,
      );
      // User's original active tab 1 was immediately restored
      expect(chrome.tabs.get(1)?.active).toBe(true);
    });
  });

  it("triggers throttled event-driven reconnect on tab activation when disconnected and not paused", async () => {
    const fetch = createFakeFetch({});
    const control = new BrowserControl({
      fetch,
      WebSocket: FakeWebSocket as unknown as typeof WebSocket,
    });
    stopListeners.push(control.start());
    await vi.waitFor(() => expect(fetch.calls.length).toBeGreaterThan(0));

    // Daemon comes online while extension is waiting on retry timer
    fetch.ports[9010] = "daemon";
    await fakeBrowser.tabs.onActivated.trigger({ tabId: 1, windowId: 1 });
    await vi.waitFor(() =>
      expect(FakeWebSocket.latest("9010/extension")).toBeDefined(),
    );
  });

  it("syncs global default instance on welcome, updates on daemon broadcast across instances, and sends set_default_instance", async () => {
    await instanceIdItem.setValue("instance-aaa111");
    const key = await createDaemonKey();
    const { control, ws } = await start();

    const initialDefault: DefaultInstanceState = {
      defaultInstanceId: "instance-aaa111",
      defaultBrowserName: "Work Chrome",
      defaultOnline: true,
      updatedAt: 1000,
      connectedInstances: [
        { instanceId: "instance-aaa111", name: "Work Chrome", isDefault: true },
        { instanceId: "instance-bbb222", name: "Chrome 2", isDefault: false },
      ],
    };

    await welcome(ws, key, { defaultInstance: initialDefault });
    await vi.waitFor(async () =>
      expect(await connectionStatusItem.getValue()).toMatchObject({
        state: "connected",
        pairing: "pending",
      }),
    );

    // Must not allow changing global default before pairing
    await expect(control.setDefaultInstance("instance-aaa111")).rejects.toThrow(
      /Not connected to a paired/i,
    );
    expect(ws.messages("set_default_instance")).toEqual([]);

    await control.allow(key.publicKey);
    expect(control.defaultInstance).toEqual(initialDefault);
    expect((await control.getView()).defaultInstance).toEqual(initialDefault);

    // Another browser B becomes default -> daemon broadcasts `default_instance`
    const switchedToB: DefaultInstanceState = {
      defaultInstanceId: "instance-bbb222",
      defaultBrowserName: "Chrome 2",
      defaultOnline: true,
      updatedAt: 2000,
      connectedInstances: [
        {
          instanceId: "instance-aaa111",
          name: "Work Chrome",
          isDefault: false,
        },
        { instanceId: "instance-bbb222", name: "Chrome 2", isDefault: true },
      ],
    };
    ws.receive({ type: "default_instance", ...switchedToB });
    await vi.waitFor(() =>
      expect(control.defaultInstance).toEqual(switchedToB),
    );
    expect((await control.getView()).defaultInstance).toEqual(switchedToB);

    // User clicks "Set as default" on browser A -> sends `{ type: "set_default_instance", instanceId: "instance-aaa111" }`
    await control.setDefaultInstance("instance-aaa111");
    expect(ws.messages("set_default_instance")).toEqual([
      { type: "set_default_instance", instanceId: "instance-aaa111" },
    ]);
    expect(control.defaultInstance?.defaultInstanceId).toBe("instance-aaa111");

    // User clicks "Clear default" -> sends `{ type: "set_default_instance", instanceId: null }`
    await control.setDefaultInstance(null);
    expect(ws.messages("set_default_instance")).toEqual([
      { type: "set_default_instance", instanceId: "instance-aaa111" },
      { type: "set_default_instance", instanceId: null },
    ]);
    expect(control.defaultInstance?.defaultInstanceId).toBeNull();

    // Disconnect clears stale defaultInstance state
    ws.serverClose(1006);
    await vi.waitFor(() => expect(control.defaultInstance).toBeNull());
  });
});

describe("long-session resilience & Chromium hang prevention", () => {
  it("enforces tiered CDP command timeouts and trips the circuit breaker after consecutive timeouts", async () => {
    chrome.addTab({ id: 1, url: "https://hung.example/" });
    const { ws, control } = await startPaired(await createDaemonKey(), {
      defaultCdpTimeoutMs: 40,
      maxConsecutiveTimeouts: 2,
    });

    await request(ws, { method: "attach", params: { tabId: 1 } });
    // Hang DOM.getDocument twice in a row
    chrome.debugger.sendCommand.mockImplementation(async (target, method) => {
      if (method === "DOM.getDocument") {
        return new Promise<never>(() => {});
      }
      if (method === "Target.getTargetInfo") {
        return {
          targetInfo: { targetId: `target-${target.tabId}`, type: "page" },
        };
      }
      return {};
    });

    const first = await request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "DOM.getDocument" },
    });
    expect(first.error).toMatch(/DOM\.getDocument timed out after 40ms/);
    expect(control.debugger.isAttached(1)).toBe(true);

    const second = await request(ws, {
      method: "cdp",
      params: { tabId: 1, method: "DOM.getDocument" },
    });
    expect(second.error).toMatch(/DOM\.getDocument timed out after 40ms/);

    // Circuit breaker detaches the unresponsive tab automatically
    await vi.waitFor(() => expect(control.debugger.isAttached(1)).toBe(false));
    await vi.waitFor(() =>
      expect(events(ws, "detached")).toContainEqual({
        tabId: 1,
        reason: "timeout_circuit_breaker",
      }),
    );
  });

  it("resets screencast, focus emulation, ignore-input-events, and autoAttach before detaching and restores autoDiscardable: true", async () => {
    chrome.addTab({ id: 1, url: "https://reset.example/" });
    const { ws } = await startPaired(await createDaemonKey());

    await request(ws, { method: "attach", params: { tabId: 1 } });
    expect(chrome.tabs.get(1)?.autoDiscardable).toBe(false);

    chrome.debugger.sendCommand.mockClear();
    await request(ws, { method: "detach", params: { tabId: 1 } });

    const sentMethods = chrome.debugger.sendCommand.mock.calls.map(
      ([, method, params]) => [method, params],
    );
    expect(sentMethods).toContainEqual(["Page.stopScreencast", undefined]);
    expect(sentMethods).toContainEqual([
      "Emulation.setFocusEmulationEnabled",
      { enabled: false },
    ]);
    expect(sentMethods).toContainEqual([
      "Input.setIgnoreInputEvents",
      { ignore: false },
    ]);
    expect(sentMethods).toContainEqual([
      "Target.setAutoAttach",
      { autoAttach: false, waitForDebuggerOnStart: false },
    ]);
    expect(chrome.tabs.get(1)?.autoDiscardable).toBe(true);
  });

  it("auto-detaches idle debugger sessions on the extension side and evicts LRU tabs beyond maxAttachedTabs", async () => {
    chrome.addTab({ id: 1, url: "https://one.example/" });
    chrome.addTab({ id: 2, url: "https://two.example/" });
    chrome.addTab({ id: 3, url: "https://three.example/" });
    const { ws, control } = await startPaired(await createDaemonKey(), {
      maxAttachedTabs: 2,
      idleDetachMs: 120,
    });

    await request(ws, { method: "attach", params: { tabId: 1 } });
    await new Promise((r) => setTimeout(r, 15));
    await request(ws, { method: "attach", params: { tabId: 2 } });
    expect(control.debugger.attachedTabIds.size).toBe(2);

    // Attaching a 3rd tab evicts least-recently-used tab 1
    await request(ws, { method: "attach", params: { tabId: 3 } });
    expect(control.debugger.isAttached(1)).toBe(false);
    expect(control.debugger.isAttached(2)).toBe(true);
    expect(control.debugger.isAttached(3)).toBe(true);
    expect(events(ws, "detached")).toContainEqual({
      tabId: 1,
      reason: "max_attached_evicted",
    });

    // After idleDetachMs with no CDP commands, remaining tabs auto-detach
    await vi.waitFor(
      () => expect(control.debugger.attachedTabIds.size).toBe(0),
      { timeout: 1000 },
    );
    expect(events(ws, "detached")).toContainEqual({
      tabId: 2,
      reason: "idle_timeout",
    });
    expect(events(ws, "detached")).toContainEqual({
      tabId: 3,
      reason: "idle_timeout",
    });
  });

  it("does not silently swallow chrome-extension:// errors on detach() and runs bounded frame removal", async () => {
    chrome.addTab({ id: 1, url: "https://ubo.example/" });
    const { ws, control } = await startPaired(await createDaemonKey());
    await request(ws, { method: "attach", params: { tabId: 1 } });

    const blockedErr = new Error(
      "Cannot access a chrome-extension:// URL of different extension",
    );
    chrome.debugger.detach.mockRejectedValueOnce(blockedErr);
    const executeScript = vi.fn(async () => [
      {
        result: {
          removed: 1,
          iframes: 1,
          shadowRoots: 0,
          hasDom: true,
          schemes: [],
        },
      },
    ]);
    Object.assign(fakeBrowser.scripting, { executeScript });

    const released = await control.debugger.detachChecked(1);
    expect(released).toBe(true);
    expect(executeScript).toHaveBeenCalledTimes(1);
    expect(chrome.attached.has(1)).toBe(false);
  });

  it("caches getExposureRules and deduplicates identical state broadcasts", async () => {
    chrome.addTab({ id: 1, url: "https://cache.example/", title: "Same" });
    const fileSpy = vi.spyOn(
      fakeBrowser.extension,
      "isAllowedFileSchemeAccess",
    );
    const { ws } = await startPaired(await createDaemonKey(), {
      exposureRulesCacheTtlMs: 30_000,
    });
    await latestState(ws);
    const initialFileCalls = fileSpy.mock.calls.length;
    const initialStateCount = events(ws, "state").length;

    // Repeated no-op tab updates with identical title should not re-query exposure rules or send duplicate state events
    await chrome.updateTab(1, { title: "Same" });
    await chrome.updateTab(1, { title: "Same" });
    await new Promise((r) => setTimeout(r, 450));

    expect(fileSpy.mock.calls.length).toBe(initialFileCalls);
    expect(events(ws, "state").length).toBe(initialStateCount);
  });

  it("protectTab(autoDiscardable: true) restores only extension-protected tabs and preserves user-configured non-discardable tabs", async () => {
    chrome.addTab({
      id: 1,
      url: "https://ext-protected.example/",
      autoDiscardable: true,
    });
    chrome.addTab({
      id: 2,
      url: "https://user-protected.example/",
      autoDiscardable: false,
    });
    const { ws } = await startPaired(await createDaemonKey());

    // Extension sets tab 1 to autoDiscardable: false -> restoring to true succeeds
    await request(ws, {
      method: "protectTab",
      params: { tabId: 1, autoDiscardable: false },
    });
    expect(chrome.tabs.get(1)?.autoDiscardable).toBe(false);
    const restored = await request(ws, {
      method: "protectTab",
      params: { tabId: 1, autoDiscardable: true },
    });
    expect((restored.result as ProtectTabResult).autoDiscardable).toBe(true);
    expect(chrome.tabs.get(1)?.autoDiscardable).toBe(true);

    // Tab 2 was ALREADY autoDiscardable: false before extension touched it -> protectTab(true) preserves false
    await request(ws, {
      method: "protectTab",
      params: { tabId: 2, autoDiscardable: false },
    });
    const preserved = await request(ws, {
      method: "protectTab",
      params: { tabId: 2, autoDiscardable: true },
    });
    expect((preserved.result as ProtectTabResult).autoDiscardable).toBe(false);
    expect(chrome.tabs.get(2)?.autoDiscardable).toBe(false);
  });
});
