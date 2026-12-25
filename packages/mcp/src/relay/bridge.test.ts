import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";

import type {
  ExtensionEvent,
  ExtensionRequestMap,
  ExtensionRequestMethod,
} from "@browsermcp/protocol";

import {
  CdpBridge,
  type CdpMessage,
  DEFAULT_NETWORK_BUFFER_LIMITS,
} from "@/relay/bridge";
import type { ExtensionConnection } from "@/relay/extension-connection";

type Sent = {
  method: ExtensionRequestMethod;
  params: Record<string, unknown>;
  answer(result: unknown): void;
  fail(message: string): void;
};

/** The extension side, in memory: requests wait in `sent` until the test answers them (or `auto` does) */
class FakeExtensionConnection {
  sent: Sent[] = [];
  open = true;
  state = {
    tabs: [
      {
        tabId: 1,
        windowId: 1,
        url: "https://example.com/",
        title: "Example",
        active: false,
        pinned: false,
        attached: true,
      },
    ],
    paused: false,
    pairing: "paired" as const,
  };
  hello = {
    browser: {
      name: "Chrome",
      version: "146.0.1.2",
      userAgent: "Mozilla/5.0 Chrome/146",
    },
  };
  auto: ((method: string, params: Record<string, unknown>) => unknown) | null =
    (method, params) => {
      if (method === "attach") {
        return {
          targetInfo: {
            targetId: `TARGET-${params.tabId}`,
            type: "page",
            title: "",
            url: "https://example.com/",
            attached: true,
            canAccessOpener: false,
            browserContextId: "CONTEXT",
          },
        };
      }
      return method === "cdp" ? {} : undefined;
    };

  send<M extends ExtensionRequestMethod>(
    method: M,
    params: ExtensionRequestMap[M]["params"],
    callback: (error: Error | null, result?: unknown) => void,
  ) {
    const sent: Sent = {
      method,
      params: params as Record<string, unknown>,
      answer: (result) => callback(null, result),
      fail: (message) => callback(new Error(message)),
    };
    this.sent.push(sent);
    if (this.auto) {
      const result = this.auto(method, sent.params);
      if (result !== "manual") {
        queueMicrotask(() => sent.answer(result));
      }
    }
  }

  request(method: ExtensionRequestMethod, params: unknown) {
    return new Promise((resolve, reject) =>
      this.send(method, params as never, (error, result) =>
        error ? reject(error) : resolve(result),
      ),
    );
  }

  cdpSent(method?: string) {
    return this.sent
      .filter((sent) => sent.method === "cdp")
      .filter((sent) => !method || sent.params.method === method);
  }
}

/** Playwright's side: a socket whose outgoing frames the test reads */
class FakeCdpClient extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  received: CdpMessage[] = [];
  private nextId = 1;

  send(data: string) {
    this.received.push(JSON.parse(data));
  }

  close() {
    this.readyState = 3;
    this.emit("close");
  }

  sendCommand(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ) {
    const id = this.nextId++;
    this.emit(
      "message",
      Buffer.from(JSON.stringify({ id, method, params, sessionId })),
    );
    return id;
  }

  command(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ) {
    const id = this.sendCommand(method, params, sessionId);
    return vi.waitUntil(
      () => this.received.find((message) => message.id === id),
      {
        timeout: 3000,
      },
    );
  }

  events(method: string) {
    return this.received.filter((message) => message.method === method);
  }
}

let extension: FakeExtensionConnection;
let client: FakeCdpClient;
let bridge: CdpBridge;
let released: { tabId: number; reason: string }[];

beforeEach(() => {
  extension = new FakeExtensionConnection();
  client = new FakeCdpClient();
  released = [];
  bridge = new CdpBridge({
    log: () => {},
    extension: () => extension as unknown as ExtensionConnection,
    onReleased: (tabId, reason) => released.push({ tabId, reason }),
    reattachDelayMs: 10,
  });
  bridge.attachClient(client as unknown as WebSocket);
});

function event(event: ExtensionEvent) {
  bridge.onExtensionEvent(event);
}

function cdpEvent(
  tabId: number,
  method: string,
  params: unknown = {},
  sessionId?: string,
) {
  event({ type: "cdpEvent", data: { tabId, method, params, sessionId } });
}

async function claimAndConnect(tabId = 1) {
  await bridge.claim(tabId);
  await client.command("Target.setAutoAttach", {
    autoAttach: true,
    waitForDebuggerOnStart: true,
    flatten: true,
  });
  return client.events("Target.attachedToTarget").at(-1)!.params!
    .sessionId as string;
}

describe("CdpBridge", () => {
  it("answers Browser.getVersion with the extension's browser", async () => {
    const response = await client.command("Browser.getVersion");
    expect(response.result).toMatchObject({
      product: "Chrome/146.0.1.2",
      userAgent: "Mozilla/5.0 Chrome/146",
    });
  });

  it("announces claimed tabs before replying to setAutoAttach, and only them", async () => {
    await bridge.claim(1);
    const response = await client.command("Target.setAutoAttach", {
      autoAttach: true,
    });
    const announceIndex = client.received.findIndex(
      (message) => message.method === "Target.attachedToTarget",
    );
    expect(announceIndex).toBeGreaterThanOrEqual(0);
    expect(announceIndex).toBeLessThan(client.received.indexOf(response));
    expect(client.events("Target.attachedToTarget")[0]!.params).toMatchObject({
      targetInfo: {
        targetId: "TARGET-1",
        type: "page",
        browserContextId: "CONTEXT",
      },
      waitingForDebugger: false,
    });

    // Tabs claimed later are announced right away
    await bridge.claim(2);
    expect(client.events("Target.attachedToTarget")).toHaveLength(2);
    const { result } = await client.command("Target.getTargets");
    expect(
      (result as { targetInfos: { targetId: string }[] }).targetInfos.map(
        (info) => info.targetId,
      ),
    ).toEqual(["TARGET-1", "TARGET-2"]);
    expect(
      extension.sent.filter((sent) => sent.method === "attach"),
    ).toHaveLength(2);
  });

  it("claims once when asked twice at the same time", async () => {
    await Promise.all([bridge.claim(1), bridge.claim(1)]);
    expect(
      extension.sent.filter((sent) => sent.method === "attach"),
    ).toHaveLength(1);
    expect(bridge.isClaimed(1)).toBe(true);
    expect(bridge.targetId(1)).toBe("TARGET-1");
  });

  it("holds Runtime.enable until the Page.getFrameTree reply is delivered", async () => {
    const sessionId = await claimAndConnect();
    extension.auto = () => "manual";
    void client.command("Page.getFrameTree", {}, sessionId);
    const runtime = client.command("Runtime.enable", {}, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(extension.cdpSent().map((sent) => sent.params.method)).toEqual([
      "Page.getFrameTree",
    ]);

    extension.cdpSent("Page.getFrameTree")[0]!.answer({ frameTree: {} });
    await vi.waitUntil(() => extension.cdpSent("Runtime.enable").length === 1);
    extension.cdpSent("Runtime.enable")[0]!.answer({});
    await runtime;
    const order = client.received
      .filter((message) => message.id !== undefined)
      .map((message) => message.id);
    expect(order.slice(-2)).toEqual([2, 3]);
  });

  it("relays responses before events the extension sent after them", async () => {
    const sessionId = await claimAndConnect();
    extension.auto = () => "manual";
    const navigate = client.command(
      "Page.navigate",
      { url: "https://a.example" },
      sessionId,
    );
    extension.cdpSent("Page.navigate")[0]!.answer({ frameId: "F" });
    cdpEvent(1, "Page.frameNavigated", { frame: { id: "F" } });
    await navigate;
    const navigateIndex = client.received.findIndex(
      (message) => (message.result as { frameId?: string })?.frameId === "F",
    );
    expect(navigateIndex).toBeLessThan(
      client.received.findIndex(
        (message) => message.method === "Page.frameNavigated",
      ),
    );
  });

  it("counts domain enables per session, so a raw session can't disable Playwright's", async () => {
    const primary = await claimAndConnect();
    await client.command("Network.enable", {}, primary);
    const { result } = await client.command("Target.attachToTarget", {
      targetId: "TARGET-1",
      flatten: true,
    });
    const raw = (result as { sessionId: string }).sessionId;
    expect(raw).not.toBe(primary);
    // No attachedToTarget for it: Playwright would see a duplicate page
    expect(client.events("Target.attachedToTarget")).toHaveLength(1);

    await client.command("Network.enable", {}, raw);
    await client.command("Fetch.enable", {}, raw);
    cdpEvent(1, "Network.requestWillBeSent", { requestId: "1" });
    cdpEvent(1, "Fetch.requestPaused", { requestId: "2" });
    cdpEvent(1, "Page.loadEventFired", {});
    const sessionsOf = (method: string) =>
      client.events(method).map((message) => message.sessionId);
    expect(sessionsOf("Network.requestWillBeSent").sort()).toEqual(
      [primary, raw].sort(),
    );
    expect(sessionsOf("Fetch.requestPaused")).toEqual([raw]);
    expect(sessionsOf("Page.loadEventFired")).toEqual([primary]);

    const disable = await client.command("Network.disable", {}, raw);
    expect(disable.error).toBeUndefined();
    expect(extension.cdpSent("Network.disable")).toHaveLength(0);

    // Detaching the raw session turns off what only it enabled
    await client.command("Target.detachFromTarget", { sessionId: raw });
    expect(client.events("Target.detachedFromTarget")[0]!.params).toEqual({
      sessionId: raw,
      targetId: "TARGET-1",
    });
    expect(extension.cdpSent("Fetch.disable")).toHaveLength(1);
    expect(extension.cdpSent("Network.disable")).toHaveLength(0);

    // Playwright's session still gets Network events, and its disable goes through
    cdpEvent(1, "Network.requestWillBeSent", { requestId: "3" });
    expect(sessionsOf("Network.requestWillBeSent").at(-1)).toBe(primary);
    await client.command("Network.disable", {}, primary);
    expect(extension.cdpSent("Network.disable")).toHaveLength(1);
  });

  it("passes child sessions through", async () => {
    const primary = await claimAndConnect();
    cdpEvent(1, "Target.attachedToTarget", {
      sessionId: "CHILD",
      targetInfo: { targetId: "IFRAME", type: "iframe" },
    });
    expect(client.events("Target.attachedToTarget").at(-1)!.sessionId).toBe(
      primary,
    );

    await client.command("Runtime.evaluate", { expression: "1" }, "CHILD");
    expect(extension.cdpSent("Runtime.evaluate")[0]!.params).toMatchObject({
      tabId: 1,
      sessionId: "CHILD",
    });
    cdpEvent(1, "Runtime.consoleAPICalled", {}, "CHILD");
    expect(client.events("Runtime.consoleAPICalled")[0]!.sessionId).toBe(
      "CHILD",
    );
  });

  it("asks the page for a frame while an Input command waits, until it's answered", async () => {
    const sessionId = await claimAndConnect();
    extension.auto = (method, params) =>
      method === "cdp" && params.method === "Input.dispatchMouseEvent"
        ? "manual"
        : {};
    const nudges = () =>
      extension
        .cdpSent("Runtime.evaluate")
        .filter((sent) =>
          String(
            (sent.params.params as { expression?: string })?.expression,
          ).includes("requestAnimationFrame"),
        );
    const move = client.command(
      "Input.dispatchMouseEvent",
      { type: "mouseMoved", x: 1, y: 1 },
      sessionId,
    );
    await vi.waitUntil(() => nudges().length >= 2, { timeout: 2000 });
    expect(nudges()[0]!.params).toMatchObject({ tabId: 1 });
    extension.cdpSent("Input.dispatchMouseEvent")[0]!.answer({});
    await move;
    const count = nudges().length;
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(nudges()).toHaveLength(count);

    // A command answered at once asks for nothing
    extension.auto = () => ({});
    await client.command("Input.insertText", { text: "a" }, sessionId);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(nudges()).toHaveLength(count);
  });

  it("shares frame requests between inputs and waits for a slow frame request to finish", async () => {
    const primary = await claimAndConnect();
    const raw = (
      await client.command("Target.attachToTarget", {
        targetId: "TARGET-1",
        flatten: true,
      })
    ).result as { sessionId: string };
    extension.auto = () => "manual";
    vi.useFakeTimers();
    try {
      const first = client.sendCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved" },
        primary,
      );
      const second = client.sendCommand(
        "Input.dispatchMouseEvent",
        { type: "mousePressed" },
        raw.sessionId,
      );
      const inputs = extension.cdpSent("Input.dispatchMouseEvent");
      expect(inputs).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(499);
      expect(extension.cdpSent("Runtime.evaluate")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1501);
      expect(extension.cdpSent("Runtime.evaluate")).toHaveLength(1);

      inputs[0]!.answer({});
      extension
        .cdpSent("Runtime.evaluate")[0]!
        .fail("Execution context was destroyed");
      await vi.advanceTimersByTimeAsync(500);
      expect(extension.cdpSent("Runtime.evaluate")).toHaveLength(2);

      inputs[1]!.answer({});
      await vi.advanceTimersByTimeAsync(500);
      expect(client.received.find(({ id }) => id === first)).toMatchObject({
        result: {},
      });
      expect(client.received.find(({ id }) => id === second)).toMatchObject({
        result: {},
      });

      // A new input to the same tab shares the outstanding request too.
      const third = client.sendCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseReleased" },
        primary,
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(extension.cdpSent("Runtime.evaluate")).toHaveLength(2);
      extension.cdpSent("Runtime.evaluate")[1]!.answer({});
      await vi.advanceTimersByTimeAsync(500);
      expect(extension.cdpSent("Runtime.evaluate")).toHaveLength(3);
      extension.cdpSent("Input.dispatchMouseEvent")[2]!.answer({});
      extension.cdpSent("Runtime.evaluate")[2]!.answer({});
      await vi.advanceTimersByTimeAsync(500);
      expect(client.received.find(({ id }) => id === third)).toMatchObject({
        result: {},
      });
      expect(extension.cdpSent("Runtime.evaluate")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops frame requests for a detached child session while the main tab still gets them", async () => {
    const primary = await claimAndConnect();
    cdpEvent(1, "Target.attachedToTarget", {
      sessionId: "CHILD",
      targetInfo: { targetId: "IFRAME", type: "iframe" },
    });
    extension.auto = (method, params) =>
      method === "cdp" && params.method === "Input.dispatchMouseEvent"
        ? "manual"
        : {};
    vi.useFakeTimers();
    try {
      const main = client.sendCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved" },
        primary,
      );
      const child = client.sendCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved" },
        "CHILD",
      );
      const nudgeSessions = () =>
        extension
          .cdpSent("Runtime.evaluate")
          .map(({ params }) => params.sessionId);
      await vi.advanceTimersByTimeAsync(500);
      expect(nudgeSessions()).toEqual([undefined, "CHILD"]);

      cdpEvent(1, "Target.detachedFromTarget", { sessionId: "CHILD" });
      await vi.advanceTimersByTimeAsync(500);
      expect(nudgeSessions()).toEqual([undefined, "CHILD", undefined]);

      event({
        type: "detached",
        data: { tabId: 1, reason: "canceled_by_user" },
      });
      await vi.advanceTimersByTimeAsync(500);
      expect(nudgeSessions()).toEqual([undefined, "CHILD", undefined]);
      const [mainInput, childInput] = extension.cdpSent(
        "Input.dispatchMouseEvent",
      );
      mainInput!.fail("Target closed");
      childInput!.fail("Session closed");
      await vi.advanceTimersByTimeAsync(50);
      expect(
        client.received.find(({ id }) => id === main)?.error?.message,
      ).toBe("Target closed");
      expect(
        client.received.find(({ id }) => id === child)?.error?.message,
      ).toBe("Session closed");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the detach arrive before a command that failed with 'Detached while handling command'", async () => {
    const sessionId = await claimAndConnect();
    extension.auto = () => "manual";
    const evaluate = client.command("Runtime.evaluate", {}, sessionId);
    extension
      .cdpSent("Runtime.evaluate")[0]!
      .fail("Detached while handling command.");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(client.received.some((message) => message.error)).toBe(false);
    extension.auto = null;
    event({ type: "detached", data: { tabId: 1, reason: "canceled_by_user" } });
    const response = await evaluate;
    expect(response.error?.message).toMatch(/Detached/);
    expect(
      client.received.findIndex(
        (message) => message.method === "Target.detachedFromTarget",
      ),
    ).toBeLessThan(client.received.indexOf(response));
  });

  it("re-attaches after a detach other than canceled_by_user, as a new target", async () => {
    const first = await claimAndConnect();
    event({ type: "detached", data: { tabId: 1, reason: "target_closed" } });
    expect(
      client.events("Target.detachedFromTarget")[0]!.params!.sessionId,
    ).toBe(first);
    expect(bridge.isClaimed(1)).toBe(true);
    await vi.waitUntil(
      () => client.events("Target.attachedToTarget").length === 2,
    );
    const second = client.events("Target.attachedToTarget")[1]!.params!
      .sessionId;
    expect(second).not.toBe(first);
    expect(released).toEqual([]);

    // A second detach within the cooldown releases the tab
    event({ type: "detached", data: { tabId: 1, reason: "target_closed" } });
    expect(released).toEqual([{ tabId: 1, reason: "target_closed" }]);
    expect(bridge.isClaimed(1)).toBe(false);
  });

  it("releases on canceled_by_user and not_allowed without re-attaching", async () => {
    await claimAndConnect(1);
    await bridge.claim(2);
    event({ type: "detached", data: { tabId: 1, reason: "canceled_by_user" } });
    event({
      type: "detached",
      data: { tabId: 2, reason: "not_allowed" },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(released).toEqual([
      { tabId: 1, reason: "canceled_by_user" },
      { tabId: 2, reason: "not_allowed" },
    ]);
    expect(
      extension.sent.filter((sent) => sent.method === "attach"),
    ).toHaveLength(2);
  });

  it("releases tabs on pause and when they close", async () => {
    await claimAndConnect(1);
    await bridge.claim(2);
    const tab = (tabId: number) => ({
      tabId,
      windowId: 1,
      url: "",
      title: "",
      active: false,
      pinned: false,
      attached: true,
    });
    event({
      type: "state",
      data: { tabs: [tab(1)], paused: false, pairing: "paired" },
    });
    expect(released).toEqual([{ tabId: 2, reason: "closed" }]);
    event({
      type: "state",
      data: { tabs: [tab(1)], paused: true, pairing: "paired" },
    });
    expect(released.at(-1)).toEqual({ tabId: 1, reason: "paused" });
    expect(bridge.claimedTabs()).toEqual([]);
  });

  it("detaches the debugger on release", async () => {
    const sessionId = await claimAndConnect();
    await bridge.release(1);
    expect(
      client.events("Target.detachedFromTarget")[0]!.params!.sessionId,
    ).toBe(sessionId);
    expect(extension.sent.at(-1)).toMatchObject({
      method: "detach",
      params: { tabId: 1 },
    });
    expect(released).toEqual([]);
  });

  it("refuses to create targets itself", async () => {
    const response = await client.command("Target.createTarget", {
      url: "about:blank",
    });
    expect(response.error?.message).toMatch(/isn't supported/);
  });

  it("strips Playwright's default Emulation.setEmulatedMedia on primary session while forwarding explicit or raw-session overrides", async () => {
    const primary = await claimAndConnect();
    const res = await client.command(
      "Emulation.setEmulatedMedia",
      { media: "screen", features: [] },
      primary,
    );
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    expect(extension.cdpSent("Emulation.setEmulatedMedia")).toHaveLength(0);

    // Explicitly marked call passes through with internal marker stripped
    await client.command(
      "Emulation.setEmulatedMedia",
      { media: "print", __browsermcpExplicit: true },
      primary,
    );
    expect(extension.cdpSent("Emulation.setEmulatedMedia")).toHaveLength(1);
    expect(
      extension.cdpSent("Emulation.setEmulatedMedia")[0]!.params.params,
    ).toEqual({ media: "print" });

    // Raw secondary CDP session (e.g. `cdp Emulation.setEmulatedMedia`) also passes through
    const { result } = await client.command("Target.attachToTarget", {
      targetId: "TARGET-1",
      flatten: true,
    });
    const raw = (result as { sessionId: string }).sessionId;
    await client.command("Emulation.setEmulatedMedia", { media: "print" }, raw);
    expect(extension.cdpSent("Emulation.setEmulatedMedia")).toHaveLength(2);
  });

  it("intercepts Page.bringToFront on managed background tabs to avoid stealing user focus", async () => {
    const primary = await claimAndConnect();
    const res = await client.command("Page.bringToFront", {}, primary);
    expect(res.error).toBeUndefined();
    expect(res.result).toEqual({});
    expect(extension.cdpSent("Page.bringToFront")).toHaveLength(0);

    // Explicit flag allows forwarding if ever requested intentionally
    await client.command(
      "Page.bringToFront",
      { __browsermcpExplicit: true },
      primary,
    );
    expect(extension.cdpSent("Page.bringToFront")).toHaveLength(1);
    expect(extension.cdpSent("Page.bringToFront")[0]!.params.params).toEqual(
      {},
    );
  });

  it("routes Page.startScreencast, Page.stopScreencast, and Page.screencastFrame to the requesting CDP session even without Page.enable", async () => {
    const primary = await claimAndConnect();
    await client.command("Page.enable", {}, primary);
    const { result } = await client.command("Target.attachToTarget", {
      targetId: "TARGET-1",
      flatten: true,
    });
    const raw = (result as { sessionId: string }).sessionId;

    await client.command(
      "Page.startScreencast",
      { format: "jpeg", quality: 1, maxWidth: 16, maxHeight: 16 },
      raw,
    );
    expect(extension.cdpSent("Page.startScreencast")).toHaveLength(1);

    cdpEvent(1, "Page.screencastFrame", {
      data: "AAAA",
      sessionId: 7,
      metadata: {},
    });
    const frames = client.events("Page.screencastFrame");
    expect(frames).toHaveLength(1);
    expect(frames[0]!.sessionId).toBe(raw);

    await client.command("Page.stopScreencast", {}, raw);
    expect(extension.cdpSent("Page.stopScreencast")).toHaveLength(1);
  });

  it("fails fast on in-flight CDP commands and queued Runtime.enable when the extension disconnects", async () => {
    const primary = await claimAndConnect();
    extension.auto = () => "manual";

    const frameTree = client.command("Page.getFrameTree", {}, primary);
    const runtimeEnable = client.command("Runtime.enable", {}, primary);
    await new Promise((resolve) => setTimeout(resolve, 10));

    extension.open = false;
    bridge.releaseAll("disconnected");

    const [ftRes, rtRes] = await Promise.all([frameTree, runtimeEnable]);
    expect(ftRes.error?.message).toMatch(/disconnected/i);
    expect(rtRes.error?.message).toMatch(/disconnected/i);
    expect(released).toEqual([{ tabId: 1, reason: "disconnected" }]);
  });

  it("cleans up and forwards Target.detachFromTarget for child sessions on root commands", async () => {
    await claimAndConnect();
    cdpEvent(1, "Target.attachedToTarget", {
      sessionId: "CHILD-1",
      targetInfo: {
        targetId: "IFRAME-1",
        type: "iframe",
        url: "https://child.example/",
      },
    });

    const detachRes = await client.command("Target.detachFromTarget", {
      sessionId: "CHILD-1",
    });
    expect(detachRes.error).toBeUndefined();
    expect(extension.cdpSent("Target.detachFromTarget")).toHaveLength(1);
    expect(extension.cdpSent("Target.detachFromTarget")[0]!.params).toEqual({
      tabId: 1,
      method: "Target.detachFromTarget",
      params: { sessionId: "CHILD-1" },
    });

    // Subsequent commands targeting the detached child session fail cleanly instead of leaking
    const afterDetach = await client.command(
      "Runtime.evaluate",
      { expression: "1" },
      "CHILD-1",
    );
    expect(afterDetach.error?.message).toMatch(
      /Session with given id not found/,
    );
  });

  it("immediately unfreezes then serially detaches chrome-extension:// child targets and filters their subsequent events", async () => {
    await claimAndConnect();
    const beforeAttached = client.events("Target.attachedToTarget").length;
    extension.auto = () => "manual";

    cdpEvent(1, "Target.attachedToTarget", {
      sessionId: "UBO-CHILD",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "UBO-IFRAME",
        type: "iframe",
        url: "chrome-extension://cjpalhdlnbpafiamejdnhcphjbkeiagm/web_accessible_resources/noopframe.html",
      },
    });

    // Not exposed to Playwright
    expect(client.events("Target.attachedToTarget")).toHaveLength(
      beforeAttached,
    );
    // Unfreeze runs first; detach waits until unfreeze settles (serial ordering)
    expect(extension.cdpSent("Runtime.runIfWaitingForDebugger")).toHaveLength(
      1,
    );
    expect(
      extension.cdpSent("Runtime.runIfWaitingForDebugger")[0]!.params,
    ).toMatchObject({ tabId: 1, sessionId: "UBO-CHILD" });
    expect(extension.cdpSent("Target.detachFromTarget")).toHaveLength(0);

    extension.cdpSent("Runtime.runIfWaitingForDebugger")[0]!.answer({});
    expect(extension.cdpSent("Target.detachFromTarget")).toHaveLength(1);
    expect(
      extension.cdpSent("Target.detachFromTarget")[0]!.params,
    ).toMatchObject({
      tabId: 1,
      params: { sessionId: "UBO-CHILD" },
    });

    // Orphan child events and unregistered Target.detachedFromTarget never leak to Playwright
    cdpEvent(1, "Runtime.consoleAPICalled", { type: "log" }, "UBO-CHILD");
    cdpEvent(1, "Target.detachedFromTarget", { sessionId: "UBO-CHILD" });
    expect(client.events("Runtime.consoleAPICalled")).toHaveLength(0);
    expect(client.events("Target.detachedFromTarget")).toHaveLength(0);
  });

  it("auto-unfreezes waitingForDebugger child targets when no client is ready or when the client stalls", async () => {
    // 1. Before autoAttach is enabled on the bridge, waitingForDebugger child targets are unfrozen immediately
    await bridge.claim(1);
    cdpEvent(1, "Target.attachedToTarget", {
      sessionId: "EARLY-CHILD",
      waitingForDebugger: true,
      targetInfo: {
        targetId: "EARLY-IFRAME",
        type: "iframe",
        url: "https://sub.example/",
      },
    });
    expect(extension.cdpSent("Runtime.runIfWaitingForDebugger")).toHaveLength(
      1,
    );
    expect(
      extension.cdpSent("Runtime.runIfWaitingForDebugger")[0]!.params,
    ).toMatchObject({ tabId: 1, sessionId: "EARLY-CHILD" });

    // 2. With autoAttach enabled, a safety fallback timer unfreezes stalled child targets
    vi.useFakeTimers();
    try {
      const localBridge = new CdpBridge({
        log: () => {},
        extension: () => extension as unknown as ExtensionConnection,
        onReleased: () => {},
        childUnfreezeFallbackMs: 200,
      });
      const localClient = new FakeCdpClient();
      localBridge.attachClient(localClient as unknown as WebSocket);
      await localBridge.claim(2);
      localClient.sendCommand("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: true,
        flatten: true,
      });
      await vi.advanceTimersByTimeAsync(10);

      // Child A: client never resumes -> fallback unfreezes after 200ms
      localBridge.onExtensionEvent({
        type: "cdpEvent",
        data: {
          tabId: 2,
          method: "Target.attachedToTarget",
          params: {
            sessionId: "STALLED-CHILD",
            waitingForDebugger: true,
            targetInfo: {
              targetId: "STALLED-IFRAME",
              type: "iframe",
              url: "https://stalled.example/",
            },
          },
        },
      });
      // Child B: client resumes promptly -> fallback does not double-send
      localBridge.onExtensionEvent({
        type: "cdpEvent",
        data: {
          tabId: 2,
          method: "Target.attachedToTarget",
          params: {
            sessionId: "RESUMED-CHILD",
            waitingForDebugger: true,
            targetInfo: {
              targetId: "RESUMED-IFRAME",
              type: "iframe",
              url: "https://resumed.example/",
            },
          },
        },
      });
      localClient.sendCommand(
        "Runtime.runIfWaitingForDebugger",
        {},
        "RESUMED-CHILD",
      );

      await vi.advanceTimersByTimeAsync(250);
      const unfreezes = extension
        .cdpSent("Runtime.runIfWaitingForDebugger")
        .map((sent) => sent.params.sessionId);
      expect(unfreezes.filter((id) => id === "STALLED-CHILD")).toHaveLength(1);
      expect(unfreezes.filter((id) => id === "RESUMED-CHILD")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("injects conservative default Network.enable buffer limits while preserving explicit overrides", async () => {
    const primary = await claimAndConnect();
    await client.command("Network.enable", {}, primary);
    expect(extension.cdpSent("Network.enable")[0]!.params.params).toEqual(
      DEFAULT_NETWORK_BUFFER_LIMITS,
    );

    const { result } = await client.command("Target.attachToTarget", {
      targetId: "TARGET-1",
      flatten: true,
    });
    const raw = (result as { sessionId: string }).sessionId;
    await client.command(
      "Network.enable",
      { maxTotalBufferSize: 1_048_576 },
      raw,
    );
    expect(extension.cdpSent("Network.enable")[1]!.params.params).toEqual({
      ...DEFAULT_NETWORK_BUFFER_LIMITS,
      maxTotalBufferSize: 1_048_576,
    });
  });

  it("skips redundant Page.enable RPC to Chrome when another session already enabled Page", async () => {
    const primary = await claimAndConnect();
    await client.command("Page.enable", {}, primary);
    const { result } = await client.command("Target.attachToTarget", {
      targetId: "TARGET-1",
      flatten: true,
    });
    const raw = (result as { sessionId: string }).sessionId;
    await client.command("Page.enable", {}, raw);
    expect(extension.cdpSent("Page.enable")).toHaveLength(1);

    // Events still route to both sessions that requested Page
    cdpEvent(1, "Page.javascriptDialogClosed", { result: true });
    expect(
      client
        .events("Page.javascriptDialogClosed")
        .map((m) => m.sessionId)
        .sort(),
    ).toEqual([primary, raw].sort());
  });

  it("sheds noisy CDP events under client backpressure while preserving terminal network events, screencast frames, responses, and structural events", async () => {
    const logs: string[] = [];
    const localBridge = new CdpBridge({
      log: (...args) => logs.push(args.map(String).join(" ")),
      extension: () => extension as unknown as ExtensionConnection,
      onReleased: () => {},
      clientMaxBufferedBytes: 1024,
    });
    const localClient = new FakeCdpClient();
    localBridge.attachClient(localClient as unknown as WebSocket);
    await localBridge.claim(1);
    await localClient.command("Target.setAutoAttach", {
      autoAttach: true,
      flatten: true,
    });
    const sessionId = localClient.events("Target.attachedToTarget")[0]!.params!
      .sessionId as string;

    localClient.bufferedAmount = 2048;
    localBridge.onExtensionEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Network.dataReceived",
        params: { requestId: "r1" },
      },
    });
    localBridge.onExtensionEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Runtime.consoleAPICalled",
        params: { type: "log" },
      },
    });
    // Terminal network events & ACK-throttled screencast frames MUST NEVER be dropped
    localBridge.onExtensionEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Network.loadingFinished",
        params: { requestId: "r1" },
      },
    });
    localBridge.onExtensionEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Network.loadingFailed",
        params: { requestId: "r2", errorText: "net::ERR_BLOCKED_BY_CLIENT" },
      },
    });
    localBridge.onExtensionEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Page.screencastFrame",
        params: { data: "AA==", sessionId: 1, metadata: {} },
      },
    });
    // Structural event MUST still go through even under backpressure
    localBridge.onExtensionEvent({
      type: "cdpEvent",
      data: {
        tabId: 1,
        method: "Page.frameNavigated",
        params: { frame: { id: "F1" } },
      },
    });
    // Command reply MUST still go through even under backpressure
    const res = await localClient.command("Runtime.evaluate", {}, sessionId);
    expect(res.error).toBeUndefined();
    expect(localClient.events("Network.dataReceived")).toHaveLength(0);
    expect(localClient.events("Runtime.consoleAPICalled")).toHaveLength(0);
    expect(localClient.events("Network.loadingFinished")).toHaveLength(1);
    expect(localClient.events("Network.loadingFailed")).toHaveLength(1);
    expect(localClient.events("Page.screencastFrame")).toHaveLength(1);
    expect(localClient.events("Page.frameNavigated")).toHaveLength(1);
    expect(logs.some((line) => line.includes("backpressure"))).toBe(true);
  });

  it("caps watchInputForFrame nudges so stalled Input commands do not spam Runtime.evaluate indefinitely", async () => {
    vi.useFakeTimers();
    try {
      const localBridge = new CdpBridge({
        log: () => {},
        extension: () => extension as unknown as ExtensionConnection,
        onReleased: () => {},
        maxInputFrameNudges: 3,
      });
      const localClient = new FakeCdpClient();
      localBridge.attachClient(localClient as unknown as WebSocket);
      await localBridge.claim(1);
      localClient.sendCommand("Target.setAutoAttach", {
        autoAttach: true,
        flatten: true,
      });
      await vi.advanceTimersByTimeAsync(10);
      const primary = localClient.events("Target.attachedToTarget")[0]!.params!
        .sessionId as string;

      extension.auto = (method, params) =>
        method === "cdp" && params.method === "Input.dispatchMouseEvent"
          ? "manual"
          : {};

      localClient.sendCommand(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: 5, y: 5 },
        primary,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect(extension.cdpSent("Runtime.evaluate")).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails fast on in-flight commands and stops screencast on releaseLocal, and fails unanswered commands after grace on detach", async () => {
    const primary = await claimAndConnect();
    await client.command("Page.startScreencast", { format: "jpeg" }, primary);
    extension.auto = () => "manual";

    const stuckEval = client.command("Runtime.evaluate", {}, primary);
    await new Promise((resolve) => setTimeout(resolve, 10));

    await bridge.releaseLocal(1);
    const evalRes = await stuckEval;
    expect(evalRes.error?.message).toMatch(/released/i);
    expect(extension.cdpSent("Page.stopScreencast")).toHaveLength(1);

    // Unanswered in-flight command when tab detaches fails after DETACH_GRACE_MS (1s) instead of hanging
    vi.useFakeTimers();
    try {
      extension.auto = (method) =>
        method === "attach"
          ? {
              targetInfo: {
                targetId: "TARGET-2",
                type: "page",
                title: "",
                url: "https://example.com/",
                attached: true,
                canAccessOpener: false,
                browserContextId: "CONTEXT",
              },
            }
          : "manual";
      const claimPromise = bridge.claim(2);
      await vi.advanceTimersByTimeAsync(5);
      await claimPromise;
      const session2 = client.events("Target.attachedToTarget").at(-1)!.params!
        .sessionId as string;
      const evalId = client.sendCommand("Runtime.evaluate", {}, session2);
      await vi.advanceTimersByTimeAsync(10);

      event({
        type: "detached",
        data: { tabId: 2, reason: "canceled_by_user" },
      });
      await vi.advanceTimersByTimeAsync(1050);
      expect(
        client.received.find((m) => m.id === evalId)?.error?.message,
      ).toMatch(/detached/i);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not silently auto-reattach an idle tab after reattachIdleThresholdMs", async () => {
    vi.useFakeTimers();
    try {
      const localReleased: { tabId: number; reason: string }[] = [];
      const localBridge = new CdpBridge({
        log: () => {},
        extension: () => extension as unknown as ExtensionConnection,
        onReleased: (tabId, reason) => localReleased.push({ tabId, reason }),
        reattachDelayMs: 10,
        reattachIdleThresholdMs: 5_000,
      });
      const localClient = new FakeCdpClient();
      localBridge.attachClient(localClient as unknown as WebSocket);
      const claimPromise = localBridge.claim(1);
      await vi.advanceTimersByTimeAsync(5);
      await claimPromise;
      localClient.sendCommand("Target.setAutoAttach", {
        autoAttach: true,
        flatten: true,
      });
      await vi.advanceTimersByTimeAsync(5);

      const attachesBefore = extension.sent.filter(
        (s) => s.method === "attach",
      ).length;
      // Advance past the idle threshold with no CDP activity
      await vi.advanceTimersByTimeAsync(6_000);

      localBridge.onExtensionEvent({
        type: "detached",
        data: { tabId: 1, reason: "target_closed" },
      });
      await vi.advanceTimersByTimeAsync(100);

      expect(localBridge.isClaimed(1)).toBe(false);
      expect(localReleased).toEqual([{ tabId: 1, reason: "target_closed" }]);
      expect(extension.sent.filter((s) => s.method === "attach")).toHaveLength(
        attachesBefore,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases without auto-reattaching on timeout_circuit_breaker, idle_timeout, and max_attached_evicted even while active", async () => {
    const primary1 = await claimAndConnect(1);
    await bridge.claim(2);
    await bridge.claim(3);
    const attachesBefore = extension.sent.filter(
      (s) => s.method === "attach",
    ).length;

    // Keep an in-flight command on tab 1 to prove active tabs still do not bypass NO_REATTACH_REASONS
    extension.auto = () => "manual";
    client.sendCommand("Runtime.evaluate", {}, primary1);
    await new Promise((resolve) => setTimeout(resolve, 5));

    event({
      type: "detached",
      data: { tabId: 1, reason: "timeout_circuit_breaker" },
    });
    event({
      type: "detached",
      data: { tabId: 2, reason: "idle_timeout" },
    });
    event({
      type: "detached",
      data: { tabId: 3, reason: "max_attached_evicted" },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(bridge.claimedTabs()).toEqual([]);
    expect(released).toEqual([
      { tabId: 1, reason: "timeout_circuit_breaker" },
      { tabId: 2, reason: "idle_timeout" },
      { tabId: 3, reason: "max_attached_evicted" },
    ]);
    expect(extension.sent.filter((s) => s.method === "attach")).toHaveLength(
      attachesBefore,
    );
  });
});
