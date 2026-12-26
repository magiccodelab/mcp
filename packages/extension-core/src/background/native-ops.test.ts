import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Browser } from "wxt/browser";
import { fakeBrowser } from "wxt/testing/fake-browser";

import {
  type ExtensionRequest,
  NATIVE_TAB_OPS_CAPABILITY,
  type NativeCaptureVisibleTabResult,
  type NativeCapturedNetworkEntry,
  type NativeDomQuietState,
  type NativeTabInfo,
} from "@browsermcp/protocol";

import { connectionStatusItem } from "../storage";
import {
  BrowserControl,
  type BrowserControlOptions,
  PAUSED_MESSAGE,
} from "./browser-control";
import { type FakeChrome, installFakeChrome } from "./fake-chrome.test-helper";
import {
  type DaemonKey,
  FakeWebSocket,
  createDaemonKey,
  createFakeFetch,
  welcome,
} from "./fake-daemon.test-helper";
import { matchesUrlPattern } from "./native-ops";

let chrome: FakeChrome;
let stopListeners: (() => void)[] = [];
let nextRequestId = 1;

async function startPaired(key: DaemonKey, options?: BrowserControlOptions) {
  const control = new BrowserControl({
    fetch: createFakeFetch({ 9010: "daemon" }),
    WebSocket: FakeWebSocket as unknown as typeof WebSocket,
    inputTimeoutMs: 300,
    ...options,
  });
  stopListeners.push(control.start());
  const ws = await vi.waitFor(() => {
    const socket = FakeWebSocket.latest("9010/extension");
    if (!socket || socket.readyState === FakeWebSocket.CLOSED) {
      throw new Error("Not connecting yet");
    }
    return socket;
  });
  ws.open();
  await vi.waitFor(() => expect(ws.messages("hello")).toHaveLength(1));
  await welcome(ws, key);
  await vi.waitFor(async () =>
    expect(await connectionStatusItem.getValue()).toMatchObject({
      state: "connected",
      pairing: "pending",
    }),
  );
  await control.allow(key.publicKey);
  return { control, ws };
}

async function request(ws: FakeWebSocket, req: ExtensionRequest) {
  const id = nextRequestId++;
  ws.receive({ type: "request", id, ...req });
  return vi.waitFor(() => {
    const response = ws.messages("response").find((r) => r.id === id);
    if (!response) {
      throw new Error("No response yet");
    }
    return response;
  });
}

beforeEach(() => {
  fakeBrowser.reset();
  FakeWebSocket.reset();
  chrome = installFakeChrome();
});

afterEach(() => {
  stopListeners.forEach((stop) => stop());
  stopListeners = [];
  vi.restoreAllMocks();
});

describe("matchesUrlPattern", () => {
  it("supports substring, wildcard, regex, and catch-all patterns", () => {
    expect(
      matchesUrlPattern(
        "https://api.m.jd.com/client.action?functionId=pc_detailpage_wareBusiness&sku=123",
        "pc_detailpage_wareBusiness",
      ),
    ).toBe(true);
    expect(
      matchesUrlPattern(
        "https://api.m.jd.com/client.action?functionId=unionSearchGoods",
        "*api.m.jd.com*unionSearchGoods*",
      ),
    ).toBe(true);
    expect(
      matchesUrlPattern(
        "https://api.m.jd.com/client.action?functionId=getCommentListPage",
        "/getCommentListPage|unionSearchGoods/",
      ),
    ).toBe(true);
    expect(matchesUrlPattern("https://item.jd.com/100.html", "*")).toBe(true);
    expect(
      matchesUrlPattern("https://item.jd.com/100.html", "unionSearchGoods"),
    ).toBe(false);
  });
});

describe("nativeTabOps zero-debugger channel", () => {
  it("announces nativeTabOps in hello.capabilities and gates requests on pairing and Stop", async () => {
    const key = await createDaemonKey();
    const { control, ws } = await startPaired(key);

    const [hello] = ws.messages("hello");
    expect(hello.capabilities).toContain(NATIVE_TAB_OPS_CAPABILITY);

    await control.stop();
    const pausedRes = await request(ws, {
      method: "nativeListTabs",
      params: {},
    });
    expect(pausedRes.error).toBe(PAUSED_MESSAGE);

    await control.resume();
    const okRes = await request(ws, {
      method: "nativeListTabs",
      params: {},
    });
    expect(okRes.error).toBeUndefined();
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("creates background AI tabs with optional groupColor, lists/gets/activates them, and refuses closing user tabs", async () => {
    const userTab = chrome.addTab({
      id: 10,
      url: "https://example.com/user",
      title: "User Tab",
      active: true,
    });
    chrome.addTab({
      id: 11,
      url: "chrome://settings",
      title: "Settings",
    });

    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    // Create AI tab in background with custom color
    const createRes = await request(ws, {
      method: "nativeCreateTab",
      params: {
        url: "https://item.jd.com/100012345.html",
        session: { id: "bzhan-jd", name: "京东采集" },
        groupColor: "orange",
        waitUntil: "complete",
      },
    });
    expect(createRes.error).toBeUndefined();
    const created = createRes.result as {
      tab: NativeTabInfo;
      redirectChain: string[];
    };
    expect(created.tab.active).toBe(false);
    expect(created.tab.origin).toBe("ai");
    expect(created.tab.sessionId).toBe("bzhan-jd");
    expect(created.tab.url).toBe("https://item.jd.com/100012345.html");
    expect(created.redirectChain).toContain(
      "https://item.jd.com/100012345.html",
    );
    expect(chrome.groups.get(created.tab.groupId)?.color).toBe("orange");
    expect(chrome.groups.get(created.tab.groupId)?.title).toBe("京东采集");

    // nativeListTabs exposes normal web tabs and filters out chrome:// pages
    const listAll = await request(ws, {
      method: "nativeListTabs",
      params: {},
    });
    const allTabs = (listAll.result as { tabs: NativeTabInfo[] }).tabs;
    expect(allTabs.map((t) => t.id)).toEqual([userTab.id, created.tab.id]);
    expect(allTabs.find((t) => t.id === userTab.id)?.origin).toBe("user");
    expect(allTabs.find((t) => t.id === created.tab.id)?.origin).toBe("ai");

    // Filter by sessionId
    const listSession = await request(ws, {
      method: "nativeListTabs",
      params: { sessionId: "bzhan-jd" },
    });
    expect(
      (listSession.result as { tabs: NativeTabInfo[] }).tabs.map((t) => t.id),
    ).toEqual([created.tab.id]);

    // nativeGetTab
    const getRes = await request(ws, {
      method: "nativeGetTab",
      params: { tabId: created.tab.id },
    });
    expect((getRes.result as { tab: NativeTabInfo }).tab.id).toBe(
      created.tab.id,
    );

    // nativeActivateTab
    const windowsUpdateSpy = vi.spyOn(fakeBrowser.windows, "update");
    const activateRes = await request(ws, {
      method: "nativeActivateTab",
      params: { tabId: created.tab.id, focusWindow: true },
    });
    expect((activateRes.result as { tab: NativeTabInfo }).tab.active).toBe(
      true,
    );
    expect(windowsUpdateSpy).toHaveBeenCalledWith(1, { focused: true });

    // Hard safety invariant: nativeCloseTab MUST refuse closing a user tab
    const closeUserRes = await request(ws, {
      method: "nativeCloseTab",
      params: { tabId: userTab.id },
    });
    expect(closeUserRes.error).toMatch(/only AI-opened tabs can be closed/i);
    expect(chrome.tabs.has(userTab.id)).toBe(true);

    // Closing the AI tab succeeds
    const closeAiRes = await request(ws, {
      method: "nativeCloseTab",
      params: { tabId: created.tab.id },
    });
    expect(closeAiRes.error).toBeUndefined();
    expect(closeAiRes.result).toEqual({ closed: true });
    expect(chrome.tabs.has(created.tab.id)).toBe(false);

    // ZERO chrome.debugger calls
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it("tracks redirectChain on nativeNavigateTab and rejects browser-internal URLs", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    const createRes = await request(ws, {
      method: "nativeCreateTab",
      params: {
        session: { id: "bzhan-union", name: "京东联盟" },
        waitUntil: "none",
      },
    });
    const tabId = (createRes.result as { tab: NativeTabInfo }).tab.id;

    // Disallowed chrome:// URL is refused
    const badNav = await request(ws, {
      method: "nativeNavigateTab",
      params: { tabId, url: "chrome://extensions" },
    });
    expect(badNav.error).toMatch(/can't open/i);

    // Simulate multi-hop redirect b23.tv -> u.jd.com -> item.jd.com
    vi.spyOn(fakeBrowser.tabs, "update").mockImplementation(
      async (id, update) => {
        const tab = chrome.tabs.get(id!)!;
        tab.url = update.url ?? tab.url;
        tab.status = "loading";
        setTimeout(async () => {
          await fakeBrowser.webNavigation.onCommitted.trigger({
            tabId: id!,
            frameId: 0,
            parentFrameId: -1,
            url: "https://u.jd.com/jump123",
            timeStamp: Date.now(),
            transitionType: "link",
            transitionQualifiers: ["server_redirect"],
            processId: 1,
            documentId: "doc-1",
            documentLifecycle: "active",
            frameType: "outermost_frame",
          });
          tab.url = "https://item.jd.com/10008888.html";
          tab.status = "complete";
          await fakeBrowser.tabs.onUpdated.trigger(
            id!,
            { url: tab.url, status: "complete" },
            { ...tab } as unknown as Browser.tabs.Tab,
          );
        }, 10);
        return { ...tab } as unknown as Browser.tabs.Tab;
      },
    );

    const navRes = await request(ws, {
      method: "nativeNavigateTab",
      params: {
        tabId,
        url: "https://b23.tv/mall/abc",
        waitUntil: "complete",
        timeoutMs: 3000,
      },
    });
    expect(navRes.error).toBeUndefined();
    const navData = navRes.result as {
      tab: NativeTabInfo;
      redirectChain: string[];
    };
    expect(navData.tab.url).toBe("https://item.jd.com/10008888.html");
    expect(navData.redirectChain).toEqual([
      "https://b23.tv/mall/abc",
      "https://u.jd.com/jump123",
      "https://item.jd.com/10008888.html",
    ]);

    // nativeReloadTab works cleanly
    const reloadRes = await request(ws, {
      method: "nativeReloadTab",
      params: { tabId, waitUntil: "complete", timeoutMs: 3000 },
    });
    expect(reloadRes.error).toBeUndefined();
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("executes scripts in MAIN world with args and supports expressions, functions, and statement blocks", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    const tab = chrome.addTab({ id: 42, url: "https://item.jd.com/42.html" });
    const executeSpy = vi
      .spyOn(fakeBrowser.scripting, "executeScript")
      .mockImplementation(async (injection) => {
        const fn = (
          injection as {
            func: (...fnArgs: unknown[]) => Promise<unknown> | unknown;
            args?: unknown[];
          }
        ).func;
        const args = (injection as { args?: unknown[] }).args ?? [];
        const result = await fn(...args);
        return [{ result, frameId: 0, documentId: "doc-1" }];
      });

    // Arrow function with args
    const fnRes = await request(ws, {
      method: "nativeExecuteScript",
      params: {
        tabId: tab.id,
        code: "async (a, b) => ({ sum: a + b })",
        args: [19, 23],
      },
    });
    expect(fnRes.error).toBeUndefined();
    expect(fnRes.result).toEqual({ value: { sum: 42 } });
    expect(executeSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        target: { tabId: tab.id },
        world: "MAIN",
      }),
    );

    // Statement block fallback using args array
    const blockRes = await request(ws, {
      method: "nativeExecuteScript",
      params: {
        tabId: tab.id,
        code: "const [sku] = args; return { sku };",
        args: ["1000999"],
      },
    });
    expect(blockRes.error).toBeUndefined();
    expect(blockRes.result).toEqual({ value: { sku: "1000999" } });

    // Runtime error surfaces cleanly
    const errRes = await request(ws, {
      method: "nativeExecuteScript",
      params: {
        tabId: tab.id,
        code: "() => { throw new Error('boom-jd'); }",
      },
    });
    expect(errRes.error).toBe("boom-jd");

    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("runs CSP-immune nativeInteract actions (query, scroll, click, input, fetch) without eval or debugger", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 55,
      url: "https://union.jd.com/proManager/index",
    });

    const recordedWorlds: string[] = [];
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          world?: string;
          func: (...fnArgs: unknown[]) => Promise<unknown> | unknown;
          args?: unknown[];
        };
        recordedWorlds.push(spec.world ?? "ISOLATED");
        // Verify fetch runs in MAIN world and DOM actions run in ISOLATED world
        if (spec.world === "MAIN") {
          const origFetch = globalThis.fetch;
          vi.stubGlobal("window", {
            fetch: vi.fn(async () => ({
              ok: true,
              status: 200,
              statusText: "OK",
              url: "https://api.m.jd.com/union",
              headers: new Headers({ "content-type": "application/json" }),
              text: async () => JSON.stringify({ code: 200, data: [1, 2] }),
            })),
          });
          try {
            const result = await spec.func(...(spec.args ?? []));
            return [{ result, frameId: 0, documentId: "doc-1" }];
          } finally {
            vi.stubGlobal("fetch", origFetch);
            vi.unstubAllGlobals();
          }
        }
        return [
          {
            result: { ok: true, value: { stubbed: true, args: spec.args } },
            frameId: 0,
            documentId: "doc-1",
          },
        ];
      },
    );

    const queryRes = await request(ws, {
      method: "nativeInteract",
      params: {
        tabId: tab.id,
        action: "query",
        params: { selector: "h1" },
      },
    });
    expect(queryRes.error).toBeUndefined();

    const fetchRes = await request(ws, {
      method: "nativeInteract",
      params: {
        tabId: tab.id,
        action: "fetch",
        params: {
          url: "https://api.m.jd.com/union",
          responseType: "json",
        },
      },
    });
    expect(fetchRes.error).toBeUndefined();
    expect(fetchRes.result).toEqual({
      value: {
        ok: true,
        status: 200,
        statusText: "OK",
        url: "https://api.m.jd.com/union",
        contentType: "application/json",
        body: { code: 200, data: [1, 2] },
      },
    });

    expect(recordedWorlds).toEqual(["ISOLATED", "MAIN"]);
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("arms passive per-tab network capture before navigation, ignores unarmed tabs and forged messages, supports consume/truncate/disarm, and satisfies nativeWait(netCaptureMatch)", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    const unarmedUserTab = chrome.addTab({
      id: 70,
      url: "https://user-private.example.com/",
    });

    const injections: Array<{
      tabId: number;
      world?: string;
      injectImmediately?: boolean;
      args?: unknown[];
    }> = [];
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          target: { tabId: number };
          world?: string;
          injectImmediately?: boolean;
          args?: unknown[];
        };
        injections.push({
          tabId: spec.target.tabId,
          world: spec.world,
          injectImmediately: spec.injectImmediately,
          args: spec.args,
        });
        return [{ result: undefined, frameId: 0, documentId: "doc-1" }];
      },
    );

    // Pre-arm via nativeCreateTab with netCapture (opens about:blank -> arms -> navigates)
    const createRes = await request(ws, {
      method: "nativeCreateTab",
      params: {
        url: "https://item.jd.com/1000555.html",
        session: { id: "bzhan-jd", name: "京东采集" },
        waitUntil: "complete",
        netCapture: {
          urlPatterns: ["pc_detailpage_wareBusiness"],
          maxEntries: 2,
          maxBodyBytes: 1024,
        },
      },
    });
    expect(createRes.error).toBeUndefined();
    const aiTabId = (createRes.result as { tab: NativeTabInfo }).tab.id;

    // Simulate navigation commit on BOTH the armed AI tab and an unarmed user tab
    await fakeBrowser.webNavigation.onCommitted.trigger({
      tabId: unarmedUserTab.id,
      frameId: 0,
      parentFrameId: -1,
      url: unarmedUserTab.url,
      timeStamp: Date.now(),
      transitionType: "link",
      transitionQualifiers: [],
      processId: 1,
      documentId: "doc-u",
      documentLifecycle: "active",
      frameType: "outermost_frame",
    });
    await fakeBrowser.webNavigation.onCommitted.trigger({
      tabId: aiTabId,
      frameId: 0,
      parentFrameId: -1,
      url: "https://item.jd.com/1000555.html",
      timeStamp: Date.now(),
      transitionType: "link",
      transitionQualifiers: [],
      processId: 1,
      documentId: "doc-a",
      documentLifecycle: "active",
      frameType: "outermost_frame",
    });

    await vi.waitFor(() => {
      const aiInjections = injections.filter((i) => i.tabId === aiTabId);
      expect(aiInjections.length).toBeGreaterThanOrEqual(2);
    });

    // Unarmed user tab was NEVER touched
    expect(injections.some((i) => i.tabId === unarmedUserTab.id)).toBe(false);

    // Extract the randomized per-tab runtime token passed to ISOLATED bridge
    const isolatedCall = injections.find(
      (i) => i.tabId === aiTabId && i.world === "ISOLATED",
    )!;
    expect(isolatedCall.injectImmediately).toBe(true);
    const [isolatedCtrlEvent, dataChannel, runtimeMsgType, sessionToken] =
      isolatedCall.args as [string, string, string, string, boolean];
    expect(isolatedCtrlEvent).not.toContain("browsermcp");
    expect(dataChannel).not.toContain("browsermcp");

    const mainCall = injections.find(
      (i) => i.tabId === aiTabId && i.world === "MAIN",
    )!;
    expect(mainCall.injectImmediately).toBe(true);
    const [mainCtrlEvent] = mainCall.args as [string];
    expect(mainCtrlEvent).not.toContain("browsermcp");

    // Forged message with wrong token is rejected
    await fakeBrowser.runtime.onMessage.trigger(
      {
        type: runtimeMsgType,
        token: "forged-token",
        entry: {
          url: "https://api.m.jd.com/client.action?functionId=pc_detailpage_wareBusiness",
          method: "GET",
          status: 200,
          contentType: "application/json",
          body: '{"fake":true}',
          truncated: false,
          timestamp: Date.now(),
        },
      },
      {
        id: fakeBrowser.runtime.id,
        tab: { id: aiTabId } as Browser.tabs.Tab,
      },
      () => {},
    );

    const afterForged = await request(ws, {
      method: "nativeNetRead",
      params: { tabId: aiTabId },
    });
    expect(
      (afterForged.result as { entries: NativeCapturedNetworkEntry[] }).entries,
    ).toHaveLength(0);

    // Valid captured entry with body > maxBodyBytes (1024) gets truncated
    const bigBody = "A".repeat(2000);
    await fakeBrowser.runtime.onMessage.trigger(
      {
        type: runtimeMsgType,
        token: sessionToken,
        entry: {
          url: "https://api.m.jd.com/client.action?functionId=pc_detailpage_wareBusiness&sku=1000555",
          method: "GET",
          status: 200,
          contentType: "application/json",
          body: bigBody,
          truncated: false,
          timestamp: 123456,
        },
      },
      {
        id: fakeBrowser.runtime.id,
        tab: { id: aiTabId } as Browser.tabs.Tab,
      },
      () => {},
    );

    // nativeWait with netCaptureMatch resolves immediately with matched capture
    const waitRes = await request(ws, {
      method: "nativeWait",
      params: {
        tabId: aiTabId,
        urlIncludes: "item.jd.com/1000555",
        netCaptureMatch: "pc_detailpage_wareBusiness",
        timeoutMs: 2000,
      },
    });
    expect(waitRes.error).toBeUndefined();
    const waitData = waitRes.result as {
      matched: boolean;
      tab: NativeTabInfo;
      capture?: NativeCapturedNetworkEntry;
    };
    expect(waitData.matched).toBe(true);
    expect(waitData.capture?.index).toBe(1);
    expect(waitData.capture?.truncated).toBe(true);
    expect(waitData.capture?.body.length).toBe(1024);

    // nativeNetRead with consume: true returns and drains entries
    const readRes = await request(ws, {
      method: "nativeNetRead",
      params: {
        tabId: aiTabId,
        pattern: "pc_detailpage_wareBusiness",
        consume: true,
      },
    });
    const readData = readRes.result as {
      entries: NativeCapturedNetworkEntry[];
      total: number;
    };
    expect(readData.entries).toHaveLength(1);
    expect(readData.total).toBe(1);

    const readAfterConsume = await request(ws, {
      method: "nativeNetRead",
      params: { tabId: aiTabId },
    });
    expect(
      (readAfterConsume.result as { entries: NativeCapturedNetworkEntry[] })
        .entries,
    ).toHaveLength(0);

    // nativeNetClear with disarm: true sends disarm=true to MAIN and ISOLATED worlds
    const beforeDisarmCount = injections.length;
    const clearRes = await request(ws, {
      method: "nativeNetClear",
      params: { tabId: aiTabId, disarm: true },
    });
    expect(clearRes.error).toBeUndefined();
    expect(clearRes.result).toEqual({ cleared: 0, disarmed: true });

    const disarmInjections = injections.slice(beforeDisarmCount);
    expect(
      disarmInjections.some((i) => i.world === "MAIN" && i.args?.[4] === true),
    ).toBe(true);
    expect(
      disarmInjections.some(
        (i) => i.world === "ISOLATED" && i.args?.[4] === true,
      ),
    ).toBe(true);

    // Still zero chrome.debugger calls across the whole lifecycle
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
    expect(chrome.debugger.sendCommand).not.toHaveBeenCalled();
  });

  it("times out cleanly in nativeWait when condition is never met", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 88,
      url: "https://passport.jd.com/new/login.aspx",
    });

    const waitRes = await request(ws, {
      method: "nativeWait",
      params: {
        tabId: tab.id,
        urlIncludes: "item.jd.com",
        timeoutMs: 180,
        pollMs: 50,
      },
    });
    expect(waitRes.error).toMatch(/Timed out/i);
    expect(waitRes.error).toContain("passport.jd.com");
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("MAIN-world passive net observer captures fetch/XHR read-only, leaves zero window globals, stays idempotent on re-arm, and restores originals on disarm", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 99,
      url: "https://union.jd.com/proManager/index",
    });

    const target = new EventTarget();
    const posted: unknown[] = [];
    const origFetch = vi.fn(async (input: string) => ({
      ok: true,
      status: 200,
      url: input,
      headers: new Headers({ "content-type": "application/json" }),
      clone() {
        return {
          text: async () => JSON.stringify({ ok: true, sku: "10001" }),
        };
      },
    }));

    class FakeXHR extends EventTarget {
      responseURL = "";
      status = 200;
      responseType = "";
      responseText = '{"xhr":true}';
      response: unknown = undefined;
      #url = "";
      open(_method: string, url: string) {
        this.#url = url;
      }
      send() {
        this.responseURL = this.#url;
        this.dispatchEvent(new Event("loadend"));
      }
      getResponseHeader(name: string) {
        return name.toLowerCase() === "content-type"
          ? "application/json"
          : null;
      }
    }

    const fakeWindow: Record<string, unknown> = {
      location: {
        href: "https://union.jd.com/proManager/index",
        origin: "https://union.jd.com",
      },
      fetch: origFetch,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      postMessage: (data: unknown) => {
        posted.push(data);
        target.dispatchEvent(
          Object.assign(new Event("message"), {
            source: fakeWindow,
            data,
          }),
        );
      },
    };

    const windowKeysBefore = Object.getOwnPropertyNames(fakeWindow).sort();
    const windowSymbolsBefore = Object.getOwnPropertySymbols(fakeWindow);
    const origXhrOpen = FakeXHR.prototype.open;
    const origXhrSend = FakeXHR.prototype.send;

    const sentToBackground: unknown[] = [];
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("XMLHttpRequest", FakeXHR);
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: (msg: unknown) => {
          sentToBackground.push(msg);
          void fakeBrowser.runtime.onMessage.trigger(
            msg,
            {
              id: fakeBrowser.runtime.id,
              tab: { id: tab.id } as Browser.tabs.Tab,
            },
            () => {},
          );
        },
      },
    });

    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        const result = await spec.func(...(spec.args ?? []));
        return [{ result, frameId: 0, documentId: "doc-99" }];
      },
    );

    try {
      // Arm twice to prove idempotency (no double wrapping or duplicate events)
      await request(ws, {
        method: "nativeNetArm",
        params: {
          tabId: tab.id,
          config: { urlPatterns: ["unionSearchGoods", "getCommentListPage"] },
        },
      });
      await request(ws, {
        method: "nativeNetArm",
        params: {
          tabId: tab.id,
          config: { urlPatterns: ["unionSearchGoods", "getCommentListPage"] },
        },
      });

      // Zero new properties or symbols added to window!
      expect(Object.getOwnPropertyNames(fakeWindow).sort()).toEqual(
        windowKeysBefore,
      );
      expect(Object.getOwnPropertySymbols(fakeWindow)).toEqual(
        windowSymbolsBefore,
      );

      // Fire a matching fetch and a non-matching fetch
      const matchedRes = await (fakeWindow.fetch as typeof origFetch)(
        "https://api.m.jd.com/client.action?functionId=unionSearchGoods",
      );
      expect(matchedRes.status).toBe(200);
      await (fakeWindow.fetch as typeof origFetch)(
        "https://static.jd.com/logo.png",
      );

      // Fire a matching XHR and confirm no custom own properties are added to XHR
      const xhr = new FakeXHR();
      const xhrKeysBefore = Object.getOwnPropertyNames(xhr).sort();
      xhr.open(
        "POST",
        "https://api.m.jd.com/client.action?functionId=getCommentListPage",
      );
      xhr.send();
      expect(Object.getOwnPropertyNames(xhr).sort()).toEqual(xhrKeysBefore);

      // Wait for async clone().text() microtask
      await vi.waitFor(async () => {
        const readRes = await request(ws, {
          method: "nativeNetRead",
          params: { tabId: tab.id },
        });
        const entries = (
          readRes.result as { entries: NativeCapturedNetworkEntry[] }
        ).entries;
        expect(entries).toHaveLength(2);
      });

      const readRes = await request(ws, {
        method: "nativeNetRead",
        params: { tabId: tab.id },
      });
      const entries = (
        readRes.result as { entries: NativeCapturedNetworkEntry[] }
      ).entries;
      expect(entries.map((e) => e.method)).toEqual(["GET", "POST"]);
      expect(entries.map((e) => e.body)).toEqual([
        '{"ok":true,"sku":"10001"}',
        '{"xhr":true}',
      ]);

      // Disarm restores original fetch and XHR methods cleanly
      await request(ws, {
        method: "nativeNetClear",
        params: { tabId: tab.id, disarm: true },
      });
      expect(fakeWindow.fetch).toBe(origFetch);
      expect(FakeXHR.prototype.open).toBe(origXhrOpen);
      expect(FakeXHR.prototype.send).toBe(origXhrSend);
      expect(sentToBackground).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stages nativeCreateTab via about:blank even without netCapture so fast 302 redirects keep full redirectChain without timing out", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    vi.spyOn(fakeBrowser.tabs, "update").mockImplementation(
      async (id, update) => {
        const tab = chrome.tabs.get(id!)!;
        tab.url = update.url ?? tab.url;
        tab.status = "loading";
        setTimeout(async () => {
          await fakeBrowser.webNavigation.onCommitted.trigger({
            tabId: id!,
            frameId: 0,
            parentFrameId: -1,
            url: "https://u.jd.com/fast-hop",
            timeStamp: Date.now(),
            transitionType: "link",
            transitionQualifiers: ["server_redirect"],
            processId: 1,
            documentId: "doc-302",
            documentLifecycle: "active",
            frameType: "outermost_frame",
          });
          tab.url = "https://item.jd.com/999000.html";
          tab.status = "complete";
          await fakeBrowser.tabs.onUpdated.trigger(
            id!,
            { url: tab.url, status: "complete" },
            { ...tab } as unknown as Browser.tabs.Tab,
          );
        }, 10);
        return { ...tab } as unknown as Browser.tabs.Tab;
      },
    );

    const createRes = await request(ws, {
      method: "nativeCreateTab",
      params: {
        url: "https://b23.tv/mall/fast302",
        session: { id: "bzhan-union", name: "京东联盟" },
        waitUntil: "complete",
        timeoutMs: 2000,
      },
    });
    expect(createRes.error).toBeUndefined();
    const data = createRes.result as {
      tab: NativeTabInfo;
      redirectChain: string[];
    };
    expect(data.tab.url).toBe("https://item.jd.com/999000.html");
    expect(data.redirectChain).toEqual([
      "https://b23.tv/mall/fast302",
      "https://u.jd.com/fast-hop",
      "https://item.jd.com/999000.html",
    ]);
  });

  it("does not return prematurely from nativeReloadTab when Chrome still reports stale complete right after tabs.reload()", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 120,
      url: "https://item.jd.com/120.html",
      title: "Old Page",
      status: "complete",
    });

    let phase = "idle";
    const pendingTimers: ReturnType<typeof setTimeout>[] = [];
    vi.spyOn(fakeBrowser.tabs, "reload").mockImplementation(async (id) => {
      // Simulate real Chrome: reload() resolves while tab still shows old status === "complete"
      phase = "queued";
      pendingTimers.push(
        setTimeout(async () => {
          const t = chrome.tabs.get(id!);
          if (!t) return;
          phase = "loading";
          t.status = "loading";
          await fakeBrowser.tabs.onUpdated.trigger(id!, { status: "loading" }, {
            ...t,
          } as unknown as Browser.tabs.Tab);
        }, 25),
      );
      pendingTimers.push(
        setTimeout(async () => {
          const t = chrome.tabs.get(id!);
          if (!t) return;
          phase = "complete";
          t.title = "Reloaded Page";
          t.status = "complete";
          await fakeBrowser.tabs.onUpdated.trigger(
            id!,
            { status: "complete" },
            {
              ...t,
            } as unknown as Browser.tabs.Tab,
          );
        }, 60),
      );
    });

    try {
      const reloadRes = await request(ws, {
        method: "nativeReloadTab",
        params: { tabId: tab.id, waitUntil: "complete", timeoutMs: 2000 },
      });
      expect(reloadRes.error).toBeUndefined();
      expect(phase).toBe("complete");
      expect((reloadRes.result as { tab: NativeTabInfo }).tab.title).toBe(
        "Reloaded Page",
      );

      // Also verify waitUntil: "loading" waits until reload actually starts loading
      phase = "idle";
      const reloadLoadingRes = await request(ws, {
        method: "nativeReloadTab",
        params: { tabId: tab.id, waitUntil: "loading", timeoutMs: 2000 },
      });
      expect(reloadLoadingRes.error).toBeUndefined();
      expect(phase).toBe("loading");
    } finally {
      pendingTimers.forEach((timer) => clearTimeout(timer));
    }
  });

  it("serializes disarm behind in-flight injection, aborts remaining inject steps, and short-circuits secondary-wrapped fetch/XHR", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 130,
      url: "https://item.jd.com/130.html",
    });

    // 1. Test in-flight injection race with disarm
    let releaseFirstInject!: () => void;
    const firstInjectStarted = new Promise<void>((resolve) => {
      releaseFirstInject = resolve;
    });
    let unblockFirstInject!: () => void;
    const firstInjectGate = new Promise<void>((resolve) => {
      unblockFirstInject = resolve;
    });
    const callOrder: string[] = [];

    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as { world?: string; args?: unknown[] };
        const isDisarm = spec.args?.[4] === true;
        callOrder.push(`${spec.world}:${isDisarm ? "disarm" : "arm"}`);
        if (spec.world === "ISOLATED" && !isDisarm && callOrder.length === 1) {
          releaseFirstInject();
          await firstInjectGate;
        }
        return [{ result: undefined, frameId: 0, documentId: "doc-130" }];
      },
    );

    const armPromise = request(ws, {
      method: "nativeNetArm",
      params: { tabId: tab.id, config: { urlPatterns: ["wareBusiness"] } },
    });
    await firstInjectStarted;

    const disarmPromise = request(ws, {
      method: "nativeNetClear",
      params: { tabId: tab.id, disarm: true },
    });
    // Disarm MUST wait for the in-flight ISOLATED injection before running #disarmInTab
    await new Promise((r) => setTimeout(r, 20));
    expect(callOrder).toEqual(["ISOLATED:arm"]);

    unblockFirstInject();
    await Promise.all([armPromise, disarmPromise]);

    // MAIN:arm must have been aborted after disarm, followed strictly by disarm calls
    expect(callOrder).not.toContain("MAIN:arm");
    expect(callOrder.slice(1).sort()).toEqual([
      "ISOLATED:disarm",
      "MAIN:disarm",
    ]);

    // 2. Test secondary page wrapper after arm -> disarm short-circuits without cloning or postMessage
    vi.restoreAllMocks();
    const target = new EventTarget();
    const posted: unknown[] = [];
    const cloneSpy = vi.fn(() => ({
      text: async () => '{"shouldNotRun":true}',
    }));
    const origFetch = vi.fn(async (input: string) => ({
      ok: true,
      status: 200,
      url: input,
      headers: new Headers({ "content-type": "application/json" }),
      clone: cloneSpy,
    }));
    class FakeXHR2 extends EventTarget {
      responseURL = "";
      status = 200;
      responseType = "";
      responseText = '{"xhr":1}';
      response: unknown = undefined;
      #url = "";
      open(_m: string, url: string) {
        this.#url = url;
      }
      send() {
        this.responseURL = this.#url;
        this.dispatchEvent(new Event("loadend"));
      }
      getResponseHeader() {
        return "application/json";
      }
    }
    const fakeWindow: Record<string, unknown> = {
      location: {
        href: "https://item.jd.com/130.html",
        origin: "https://item.jd.com",
      },
      fetch: origFetch,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      postMessage: (data: unknown) => {
        posted.push(data);
      },
    };
    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("XMLHttpRequest", FakeXHR2);
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        await spec.func(...(spec.args ?? []));
        return [{ result: undefined, frameId: 0, documentId: "doc-130b" }];
      },
    );

    try {
      await request(ws, {
        method: "nativeNetArm",
        params: { tabId: tab.id, config: { urlPatterns: ["wareBusiness"] } },
      });

      // Page script wraps window.fetch and XHR.prototype.send AFTER our observer installed
      const hookedFetch = fakeWindow.fetch as typeof origFetch;
      const pageFetchWrapper = vi.fn((url: string) => hookedFetch(url));
      fakeWindow.fetch = pageFetchWrapper;
      const hookedXhrSend = FakeXHR2.prototype.send;
      const pageXhrSendWrapper = function (this: FakeXHR2) {
        return hookedXhrSend.call(this);
      };
      FakeXHR2.prototype.send = pageXhrSendWrapper;

      await request(ws, {
        method: "nativeNetClear",
        params: { tabId: tab.id, disarm: true },
      });

      // Page wrappers stay intact, and our disarmed proxies pass through silently with zero clone/postMessage
      expect(fakeWindow.fetch).toBe(pageFetchWrapper);
      expect(FakeXHR2.prototype.send).toBe(pageXhrSendWrapper);

      await (fakeWindow.fetch as typeof origFetch)(
        "https://api.m.jd.com/client.action?functionId=pc_detailpage_wareBusiness",
      );
      const xhr = new FakeXHR2();
      xhr.open(
        "GET",
        "https://api.m.jd.com/client.action?functionId=pc_detailpage_wareBusiness",
      );
      xhr.send();
      await new Promise((r) => setTimeout(r, 20));

      expect(origFetch).toHaveBeenCalledTimes(1);
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(posted).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("disarms armed native tabs during cleanupSession even with ungroup-only action", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    const calls: Array<{ tabId: number; world?: string; disarm?: unknown }> =
      [];
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          target: { tabId: number };
          world?: string;
          args?: unknown[];
        };
        calls.push({
          tabId: spec.target.tabId,
          world: spec.world,
          disarm: spec.args?.[4],
        });
        return [{ result: undefined, frameId: 0, documentId: "doc-clean" }];
      },
    );

    const createRes = await request(ws, {
      method: "nativeCreateTab",
      params: {
        url: "https://item.jd.com/140.html",
        session: { id: "bzhan-clean", name: "清理测试" },
        waitUntil: "complete",
        netCapture: { urlPatterns: ["wareBusiness"] },
      },
    });
    const aiTabId = (createRes.result as { tab: NativeTabInfo }).tab.id;

    const beforeCleanup = calls.length;
    const cleanupRes = await request(ws, {
      method: "cleanupSession",
      params: {
        sessionId: "bzhan-clean",
        reason: "ended",
        action: "ungroup-only",
      },
    });
    expect(cleanupRes.error).toBeUndefined();
    expect(cleanupRes.result).toEqual({
      closedTabIds: [],
      ungroupedTabIds: [aiTabId],
    });
    expect(chrome.tabs.has(aiTabId)).toBe(true);

    const cleanupDisarms = calls.slice(beforeCleanup);
    expect(
      cleanupDisarms.some(
        (c) => c.tabId === aiTabId && c.world === "MAIN" && c.disarm === true,
      ),
    ).toBe(true);
    expect(
      cleanupDisarms.some(
        (c) =>
          c.tabId === aiTabId && c.world === "ISOLATED" && c.disarm === true,
      ),
    ).toBe(true);
  });

  it("supports nativeCaptureVisibleTab with PNG/JPEG dimensions, serial >=550ms throttling, and structured fallback reasons", async () => {
    chrome.addTab({
      id: 10,
      url: "https://visible.example/",
      active: true,
      autoDiscardable: false,
      frozen: false,
    });
    chrome.addTab({
      id: 11,
      url: "https://background.example/",
      active: false,
    });
    chrome.addTab({
      id: 12,
      url: "https://frozen.example/",
      active: true,
      frozen: true,
    });

    const key = await createDaemonKey();
    const { ws } = await startPaired(key, { captureMinIntervalMs: 80 });

    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async () => [{ result: 2, frameId: 0, documentId: "doc-dpr" }],
    );

    // 1. Active visible tab -> PNG base64 with parsed 2x3 IHDR dimensions and DPR
    const pngRes = await request(ws, {
      method: "nativeCaptureVisibleTab",
      params: { tabId: 10, format: "png" },
    });
    expect(pngRes.error).toBeUndefined();
    const png = pngRes.result as Extract<
      NativeCaptureVisibleTabResult,
      { ok: true }
    >;
    expect(png.ok).toBe(true);
    expect(png.mimeType).toBe("image/png");
    expect(png.data).not.toContain("data:");
    expect(png.width).toBe(2);
    expect(png.height).toBe(3);
    expect(png.dpr).toBe(2);

    // 2. Concurrent captures are strictly serialized & throttled
    const samplePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAADklEQVR42mNk+M9QzwAEAAgAAf/7B1IAAAAASUVORK5CYII=";
    const sampleJpeg =
      "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
    const timestamps: number[] = [];
    vi.spyOn(fakeBrowser.tabs, "captureVisibleTab").mockImplementation(
      async (_windowId, options) => {
        timestamps.push(Date.now());
        return options?.format === "jpeg" ? sampleJpeg : samplePng;
      },
    );
    const [capA, capB] = await Promise.all([
      request(ws, {
        method: "nativeCaptureVisibleTab",
        params: { tabId: 10, format: "jpeg", quality: 80 },
      }),
      request(ws, {
        method: "nativeCaptureVisibleTab",
        params: { tabId: 10, format: "png" },
      }),
    ]);
    expect((capA.result as NativeCaptureVisibleTabResult).ok).toBe(true);
    expect((capB.result as NativeCaptureVisibleTabResult).ok).toBe(true);
    expect(timestamps).toHaveLength(2);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(70);

    // 3. Inactive or frozen tab -> tab-not-active fallback
    const bgRes = await request(ws, {
      method: "nativeCaptureVisibleTab",
      params: { tabId: 11 },
    });
    expect(bgRes.result).toMatchObject({
      ok: false,
      fallbackReason: "tab-not-active",
    });

    const frozenRes = await request(ws, {
      method: "nativeCaptureVisibleTab",
      params: { tabId: 12 },
    });
    expect(frozenRes.result).toMatchObject({
      ok: false,
      fallbackReason: "tab-not-active",
    });

    // 4. Minimized window -> window-not-visible fallback
    chrome.windows.get(1)!.state = "minimized";
    const minRes = await request(ws, {
      method: "nativeCaptureVisibleTab",
      params: { tabId: 10 },
    });
    expect(minRes.result).toMatchObject({
      ok: false,
      fallbackReason: "window-not-visible",
    });
    chrome.windows.get(1)!.state = "normal";

    // 5. Tab becomes inactive mid-capture (post-capture double-check catches race)
    vi.spyOn(fakeBrowser.tabs, "captureVisibleTab").mockImplementationOnce(
      async () => {
        chrome.tabs.get(10)!.active = false;
        return samplePng;
      },
    );
    const racedRes = await request(ws, {
      method: "nativeCaptureVisibleTab",
      params: { tabId: 10 },
    });
    expect(racedRes.result).toMatchObject({
      ok: false,
      fallbackReason: "tab-not-active",
    });
    chrome.tabs.get(10)!.active = true;

    // 6. Chrome quota error -> rate-limited fallback
    vi.spyOn(fakeBrowser.tabs, "captureVisibleTab").mockRejectedValueOnce(
      new Error(
        "This request exceeds the MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota.",
      ),
    );
    const quotaRes = await request(ws, {
      method: "nativeCaptureVisibleTab",
      params: { tabId: 10 },
    });
    expect(quotaRes.result).toMatchObject({
      ok: false,
      fallbackReason: "rate-limited",
    });
    expect(chrome.debugger.attach).not.toHaveBeenCalled();
  });

  it("supports nativeWait domQuiet for both hidden background epoch polling and visible MutationObserver settling", async () => {
    chrome.addTab({ id: 20, url: "https://spa.example/", active: false });
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    // Background tab (`document.hidden === true`): returns immediately with epoch + hidden: true
    let fakeEpoch = 5;
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async () => [
        {
          result: {
            epoch: fakeEpoch,
            hidden: true,
            settled: false,
          } satisfies NativeDomQuietState,
          frameId: 0,
          documentId: "doc-quiet",
        },
      ],
    );

    const firstPoll = await request(ws, {
      method: "nativeWait",
      params: { tabId: 20, domQuiet: { quietMs: 250 } },
    });
    expect(firstPoll.error).toBeUndefined();
    expect(firstPoll.result).toMatchObject({
      matched: false,
      domQuiet: { epoch: 5, hidden: true, settled: false },
    });

    // Host sleeps unthrottled and re-polls with `sinceEpoch: 5` -> unchanged epoch settles immediately
    const secondPoll = await request(ws, {
      method: "nativeWait",
      params: { tabId: 20, domQuiet: { quietMs: 250, sinceEpoch: 5 } },
    });
    expect(secondPoll.error).toBeUndefined();
    expect(secondPoll.result).toMatchObject({
      matched: true,
      domQuiet: { epoch: 5, hidden: true, quietForMs: 250, settled: true },
    });

    // If epoch advanced while host slept, returns matched: false with the new epoch
    fakeEpoch = 7;
    const changedPoll = await request(ws, {
      method: "nativeWait",
      params: { tabId: 20, domQuiet: { quietMs: 250, sinceEpoch: 5 } },
    });
    expect(changedPoll.result).toMatchObject({
      matched: false,
      domQuiet: { epoch: 7, hidden: true, settled: false },
    });

    // Visible tab settles in-page
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementationOnce(
      async () => [
        {
          result: {
            epoch: 7,
            hidden: false,
            quietForMs: 260,
            settled: true,
          } satisfies NativeDomQuietState,
          frameId: 0,
          documentId: "doc-quiet",
        },
      ],
    );
    const visibleRes = await request(ws, {
      method: "nativeWait",
      params: { tabId: 20, domQuiet: 250 },
    });
    expect(visibleRes.result).toMatchObject({
      matched: true,
      domQuiet: { epoch: 7, hidden: false, quietForMs: 260, settled: true },
    });
  });

  it("circuit-breaks hung executeScript calls on Edge Sleeping Tabs and exposes lifecycle fields on NativeTabInfo", async () => {
    chrome.addTab({
      id: 30,
      url: "https://sleeping.example/",
      active: false,
      autoDiscardable: false,
      frozen: true,
    });
    const key = await createDaemonKey();
    const { ws } = await startPaired(key, { scriptTimeoutMs: 120 });

    const tabInfoRes = await request(ws, {
      method: "nativeGetTab",
      params: { tabId: 30 },
    });
    expect((tabInfoRes.result as { tab: NativeTabInfo }).tab).toMatchObject({
      id: 30,
      discarded: false,
      frozen: true,
      autoDiscardable: false,
    });

    // Simulate Edge Sleeping Tab where scripting.executeScript hangs forever
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      () => new Promise(() => {}),
    );
    const hungRes = await request(ws, {
      method: "nativeExecuteScript",
      params: { tabId: 30, code: "1 + 1", world: "ISOLATED" },
    });
    expect(hungRes.error).toMatch(/timed out after 120ms/i);
  });

  it("ignores delayed about:blank complete events during nativeCreateTab until the target URL finishes loading", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    const origUpdate = fakeBrowser.tabs.update;
    vi.spyOn(fakeBrowser.tabs, "update").mockImplementation(
      async (tabId, update) => {
        if (update.url && update.url !== "about:blank") {
          const tab = chrome.tabs.get(tabId!)!;
          // Emit a stale delayed complete event for the initial about:blank stage BEFORE the real navigation commits
          setTimeout(async () => {
            await fakeBrowser.tabs.onUpdated.trigger(
              tabId!,
              { status: "complete" },
              {
                ...tab,
                url: "about:blank",
                status: "complete",
              } as unknown as Browser.tabs.Tab,
            );
            await fakeBrowser.webNavigation.onCompleted.trigger({
              tabId: tabId!,
              frameId: 0,
              parentFrameId: -1,
              url: "about:blank",
              processId: 1,
              timeStamp: Date.now(),
              documentId: "doc-blank",
              documentLifecycle: "active",
              frameType: "outermost_frame",
            });
          }, 5);

          // Real target URL starts loading and completes afterwards
          setTimeout(async () => {
            tab.url = update.url!;
            tab.status = "loading";
            await fakeBrowser.tabs.onUpdated.trigger(
              tabId!,
              { url: tab.url, status: "loading" },
              { ...tab } as unknown as Browser.tabs.Tab,
            );
            tab.status = "complete";
            tab.title = "Second page";
            await fakeBrowser.tabs.onUpdated.trigger(
              tabId!,
              { status: "complete" },
              { ...tab } as unknown as Browser.tabs.Tab,
            );
          }, 25);

          return { ...tab } as unknown as Browser.tabs.Tab;
        }
        return origUpdate(tabId!, update);
      },
    );

    const createRes = await request(ws, {
      method: "nativeCreateTab",
      params: {
        url: "https://target.example/second",
        session: { id: "task-blank-race", name: "task-blank-race" },
        waitUntil: "complete",
        timeoutMs: 3000,
      },
    });
    expect(createRes.error).toBeUndefined();
    const created = createRes.result as {
      tab: NativeTabInfo;
      redirectChain: string[];
    };
    expect(created.tab.url).toBe("https://target.example/second");
    expect(created.tab.title).toBe("Second page");
    expect(created.redirectChain).toEqual(["https://target.example/second"]);
  });

  it("deduplicates netCapture injections across tabs.onUpdated(loading) and webNavigation.onCommitted for the same navigation", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 150,
      url: "https://shop.example/start",
    });

    let currentDocId = "doc-nav-1";
    const injections: Array<{ world?: string; docId: string }> = [];
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as { world?: string };
        injections.push({ world: spec.world, docId: currentDocId });
        return [{ result: undefined, frameId: 0, documentId: currentDocId }];
      },
    );

    await request(ws, {
      method: "nativeNetArm",
      params: { tabId: tab.id, config: { urlPatterns: ["api/items"] } },
    });
    expect(injections).toHaveLength(2);
    injections.length = 0;

    // Simulate a single navigation firing BOTH tabs.onUpdated(loading) and webNavigation.onCommitted for the same documentId
    currentDocId = "doc-nav-2";
    tab.url = "https://shop.example/item/2";
    tab.status = "loading";
    await Promise.all([
      fakeBrowser.tabs.onUpdated.trigger(
        tab.id,
        { status: "loading", url: tab.url },
        { ...tab } as unknown as Browser.tabs.Tab,
      ),
      fakeBrowser.webNavigation.onCommitted.trigger({
        tabId: tab.id,
        frameId: 0,
        parentFrameId: -1,
        url: tab.url,
        timeStamp: Date.now(),
        transitionType: "link",
        transitionQualifiers: [],
        processId: 1,
        documentId: "doc-nav-2",
        documentLifecycle: "active",
        frameType: "outermost_frame",
      }),
    ]);

    await vi.waitFor(() => expect(injections).toHaveLength(2));
    // Wait briefly to confirm no second duplicate round fires (must stay 2, never 4)
    await new Promise((r) => setTimeout(r, 30));
    expect(injections).toHaveLength(2);

    // Reverse order: onCommitted first for doc-nav-3, then tabs.onUpdated(loading) for the same URL
    injections.length = 0;
    currentDocId = "doc-nav-3";
    tab.url = "https://shop.example/item/3";
    await fakeBrowser.webNavigation.onCommitted.trigger({
      tabId: tab.id,
      frameId: 0,
      parentFrameId: -1,
      url: tab.url,
      timeStamp: Date.now(),
      transitionType: "link",
      transitionQualifiers: [],
      processId: 1,
      documentId: "doc-nav-3",
      documentLifecycle: "active",
      frameType: "outermost_frame",
    });
    await vi.waitFor(() => expect(injections).toHaveLength(2));

    await fakeBrowser.tabs.onUpdated.trigger(
      tab.id,
      { status: "loading", url: tab.url },
      { ...tab } as unknown as Browser.tabs.Tab,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(injections).toHaveLength(2);

    // After status === "complete", a real reload of the same URL still injects cleanly
    injections.length = 0;
    tab.status = "complete";
    await fakeBrowser.tabs.onUpdated.trigger(tab.id, { status: "complete" }, {
      ...tab,
    } as unknown as Browser.tabs.Tab);
    currentDocId = "doc-nav-4";
    tab.status = "loading";
    await fakeBrowser.tabs.onUpdated.trigger(tab.id, { status: "loading" }, {
      ...tab,
    } as unknown as Browser.tabs.Tab);
    await vi.waitFor(() => expect(injections).toHaveLength(2));
  });

  it("skips SSE/binary/oversized fetch responses without cloning, enforces bounded ReadableStream reading with immediate cancel, truncates UTF-8 by byte limit, and cancels active readers on disarm", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 151,
      url: "https://chat.example/app",
    });

    const target = new EventTarget();
    const sseCloneSpy = vi.fn();
    const videoCloneSpy = vi.fn();
    const oversizedCloneSpy = vi.fn();
    const boundedCancelSpy = vi.fn(async () => {});
    const pendingReaderCancelSpy = vi.fn(async () => {});
    let boundedChunksRead = 0;

    const encoder = new TextEncoder();
    const origFetch = vi.fn(async (input: string) => {
      if (input.includes("/sse")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          url: input,
          headers: new Headers({ "content-type": "text/event-stream" }),
          clone: sseCloneSpy,
        };
      }
      if (input.includes("/video")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          url: input,
          headers: new Headers({ "content-type": "video/mp4" }),
          clone: videoCloneSpy,
        };
      }
      if (input.includes("/huge")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          url: input,
          headers: new Headers({
            "content-type": "application/json",
            "content-length": String(50 * 1024 * 1024),
          }),
          clone: oversizedCloneSpy,
        };
      }
      if (input.includes("/bounded-stream")) {
        // Multi-byte UTF-8 chunks totaling > 1024 bytes; reader must cancel as soon as 1024 bytes are reached
        const chunks = [
          encoder.encode("测".repeat(200)), // 600 bytes
          encoder.encode("试".repeat(200)), // +600 = 1200 bytes (> 1024 limit)
          encoder.encode("永不应读取".repeat(200)),
        ];
        return {
          ok: true,
          status: 200,
          type: "basic",
          url: input,
          headers: new Headers({ "content-type": "application/json" }),
          clone() {
            return {
              body: {
                getReader() {
                  return {
                    read: async () => {
                      if (boundedChunksRead >= chunks.length) {
                        return { done: true, value: undefined };
                      }
                      const value = chunks[boundedChunksRead++];
                      return { done: false, value };
                    },
                    cancel: boundedCancelSpy,
                    releaseLock: () => {},
                  };
                },
              },
            };
          },
        };
      }
      if (input.includes("/hanging-stream")) {
        return {
          ok: true,
          status: 200,
          type: "basic",
          url: input,
          headers: new Headers({ "content-type": "application/json" }),
          clone() {
            return {
              body: {
                getReader() {
                  return {
                    read: () => new Promise(() => {}),
                    cancel: pendingReaderCancelSpy,
                    releaseLock: () => {},
                  };
                },
              },
            };
          },
        };
      }
      throw new Error(`Unexpected URL: ${input}`);
    });

    class FakeXHR3 extends EventTarget {
      responseURL = "";
      status = 200;
      responseType = "";
      responseText = "";
      response: unknown = undefined;
      open() {}
      send() {}
      getResponseHeader() {
        return null;
      }
    }

    const posted: Array<{
      [key: string]: { body: string; truncated: boolean };
    }> = [];
    const fakeWindow: Record<string, unknown> = {
      location: {
        href: "https://chat.example/app",
        origin: "https://chat.example",
      },
      fetch: origFetch,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      postMessage: (data: unknown) => {
        posted.push(
          data as { [key: string]: { body: string; truncated: boolean } },
        );
        target.dispatchEvent(
          Object.assign(new Event("message"), {
            source: fakeWindow,
            data,
          }),
        );
      },
    };

    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("XMLHttpRequest", FakeXHR3);
    vi.stubGlobal("chrome", {
      runtime: {
        sendMessage: (msg: unknown) => {
          void fakeBrowser.runtime.onMessage.trigger(
            msg,
            {
              id: fakeBrowser.runtime.id,
              tab: { id: tab.id } as Browser.tabs.Tab,
            },
            () => {},
          );
        },
      },
    });
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        await spec.func(...(spec.args ?? []));
        return [{ result: undefined, frameId: 0, documentId: "doc-151" }];
      },
    );

    try {
      await request(ws, {
        method: "nativeNetArm",
        params: {
          tabId: tab.id,
          config: { urlPatterns: ["*"], maxBodyBytes: 1024 },
        },
      });

      const hookedFetch = fakeWindow.fetch as typeof origFetch;
      await hookedFetch("https://chat.example/api/sse");
      await hookedFetch("https://chat.example/media/video");
      await hookedFetch("https://chat.example/files/huge");
      await hookedFetch("https://chat.example/api/bounded-stream");
      await hookedFetch("https://chat.example/api/hanging-stream");

      await vi.waitFor(() => {
        expect(boundedCancelSpy).toHaveBeenCalledTimes(1);
        expect(posted).toHaveLength(1);
      });

      // SSE, video, and oversized Content-Length responses must NEVER be cloned
      expect(sseCloneSpy).not.toHaveBeenCalled();
      expect(videoCloneSpy).not.toHaveBeenCalled();
      expect(oversizedCloneSpy).not.toHaveBeenCalled();

      // Bounded stream stopped at chunk 2 and never read chunk 3
      expect(boundedChunksRead).toBe(2);

      // UTF-8 byte length of the posted payload body strictly <= 1024 bytes even for 3-byte CJK chars
      const payloadEntry = Object.values(posted[0]!)[0]!;
      expect(payloadEntry.truncated).toBe(true);
      expect(encoder.encode(payloadEntry.body).byteLength).toBeLessThanOrEqual(
        1024,
      );

      // Disarming must cancel any still-pending stream readers cleanly
      await request(ws, {
        method: "nativeNetClear",
        params: { tabId: tab.id, disarm: true },
      });
      expect(pendingReaderCancelSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("handles non-writable window.fetch (e.g. hardened by uBlock Origin) gracefully on install and disarm without leaking listeners", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 152,
      url: "https://hardened.example/",
    });

    const target = new EventTarget();
    const removeSpy = vi.spyOn(target, "removeEventListener");
    const lockedFetch = vi.fn();
    class FakeXHR4 extends EventTarget {
      open() {}
      send() {}
    }

    const fakeWindow: Record<string, unknown> = {
      location: {
        href: "https://hardened.example/",
        origin: "https://hardened.example",
      },
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
      postMessage: () => {},
    };
    Object.defineProperty(fakeWindow, "fetch", {
      value: lockedFetch,
      writable: false,
      configurable: false,
    });

    vi.stubGlobal("window", fakeWindow);
    vi.stubGlobal("XMLHttpRequest", FakeXHR4);
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        await spec.func(...(spec.args ?? []));
        return [{ result: undefined, frameId: 0, documentId: "doc-152" }];
      },
    );

    try {
      const armRes = await request(ws, {
        method: "nativeNetArm",
        params: { tabId: tab.id, config: { urlPatterns: ["api"] } },
      });
      expect(armRes.error).toBeUndefined();
      expect(fakeWindow.fetch).toBe(lockedFetch);

      const disarmRes = await request(ws, {
        method: "nativeNetClear",
        params: { tabId: tab.id, disarm: true },
      });
      expect(disarmRes.error).toBeUndefined();
      expect(removeSpy).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("runs nativeWait DOM checks without touching innerText (zero forced reflow) and skips script/hidden text", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 153,
      url: "https://spa.example/wait-dom",
    });

    const innerTextSpy = vi.fn(() => {
      throw new Error(
        "innerText must not be accessed during nativeWait polling",
      );
    });

    // Minimal DOM tree with a <script> node, a [hidden] node, and a visible text node
    const rootNode = { nodeType: 1, tagName: "BODY", parentNode: null };
    const scriptEl = {
      nodeType: 1,
      tagName: "SCRIPT",
      parentNode: rootNode,
      hasAttribute: () => false,
    };
    const hiddenEl = {
      nodeType: 1,
      tagName: "DIV",
      parentNode: rootNode,
      hasAttribute: (attr: string) => attr === "hidden",
    };
    const visibleEl = {
      nodeType: 1,
      tagName: "DIV",
      parentNode: rootNode,
      hasAttribute: () => false,
    };
    const textNodes = [
      {
        nodeType: 3,
        nodeValue: "const secret = 'Loading...';",
        parentNode: scriptEl,
      },
      { nodeType: 3, nodeValue: "Hidden Spinner", parentNode: hiddenEl },
      { nodeType: 3, nodeValue: "Order Ready", parentNode: visibleEl },
    ];
    const fakeBody = Object.assign(rootNode, {
      textContent: textNodes.map((n) => n.nodeValue).join(""),
    });
    Object.defineProperty(fakeBody, "innerText", { get: innerTextSpy });

    vi.stubGlobal("document", {
      body: fakeBody,
      documentElement: fakeBody,
      querySelector: (sel: string) => (sel === "#ok" ? visibleEl : null),
      createTreeWalker: () => {
        let idx = 0;
        return {
          nextNode: () => textNodes[idx++] ?? null,
        };
      },
    });

    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        const result = await spec.func(...(spec.args ?? []));
        return [{ result, frameId: 0, documentId: "doc-153" }];
      },
    );

    try {
      // Visible text matches, while <script> "Loading..." and [hidden] "Hidden Spinner" are treated as gone
      const okRes = await request(ws, {
        method: "nativeWait",
        params: {
          tabId: tab.id,
          selector: "#ok",
          text: "Order Ready",
          goneText: "Loading...",
          timeoutMs: 1000,
        },
      });
      expect(okRes.error).toBeUndefined();
      expect((okRes.result as { matched: boolean }).matched).toBe(true);
      expect(innerTextSpy).not.toHaveBeenCalled();

      const hiddenGoneRes = await request(ws, {
        method: "nativeWait",
        params: {
          tabId: tab.id,
          goneText: "Hidden Spinner",
          timeoutMs: 1000,
        },
      });
      expect(hiddenGoneRes.error).toBeUndefined();
      expect((hiddenGoneRes.result as { matched: boolean }).matched).toBe(true);
      expect(innerTextSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("probeDomQuietInTab omits attributes:true, throttles mutation bursts, and disconnects cleanly on pagehide/hard-lifetime", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 154,
      url: "https://spa.example/quiet-probe",
    });

    const target = new EventTarget();
    const observeCalls: Array<MutationObserverInit | undefined> = [];
    const disconnectSpy = vi.fn();
    let triggerMutation: () => void = () => {};
    const scheduledTimeouts: Array<{ ms: number; cb: () => void }> = [];
    const origSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi
      .spyOn(globalThis, "setTimeout")
      .mockImplementation(((
        handler: TimerHandler,
        timeout?: number,
        ...args: unknown[]
      ) => {
        if (typeof handler === "function" && typeof timeout === "number") {
          scheduledTimeouts.push({ ms: timeout, cb: handler as () => void });
        }
        return origSetTimeout(handler, timeout, ...args);
      }) as typeof setTimeout);

    class FakeMutationObserver {
      #cb: MutationCallback;
      constructor(cb: MutationCallback) {
        this.#cb = cb;
      }
      observe(_node: Node, options?: MutationObserverInit) {
        observeCalls.push(options);
        triggerMutation = () =>
          this.#cb([], this as unknown as MutationObserver);
      }
      disconnect() {
        disconnectSpy();
      }
      takeRecords() {
        return [];
      }
    }

    const fakeDoc = Object.assign(new EventTarget(), {
      hidden: false,
      documentElement: {} as Element,
      querySelector: () => null,
    });
    const fakeWin = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      dispatchEvent: target.dispatchEvent.bind(target),
    };

    vi.stubGlobal("MutationObserver", FakeMutationObserver);
    vi.stubGlobal("document", fakeDoc);
    vi.stubGlobal("window", fakeWin);

    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        const result = await spec.func(...(spec.args ?? []));
        return [{ result, frameId: 0, documentId: "doc-154" }];
      },
    );

    try {
      const waitPromise = request(ws, {
        method: "nativeWait",
        params: {
          tabId: tab.id,
          domQuiet: { quietMs: 80 },
          timeoutMs: 2000,
        },
      });

      // Wait for observer installation, then fire a burst of 20 rapid mutations
      await vi.waitFor(() => expect(observeCalls.length).toBeGreaterThan(0));
      for (let i = 0; i < 20; i++) {
        triggerMutation();
      }

      const res = await waitPromise;
      expect(res.error).toBeUndefined();
      expect(res.result).toMatchObject({
        matched: true,
        domQuiet: {
          hidden: false,
          settled: true,
        },
      });
      // Must NOT observe `attributes: true`
      expect(observeCalls[0]).toEqual({
        childList: true,
        subtree: true,
        characterData: true,
      });

      // Absolute hard-lifetime self-destruct timer (120s) is registered and tears down observer cleanly
      const hardTimerEntry = scheduledTimeouts.find((t) => t.ms === 120_000);
      expect(hardTimerEntry).toBeDefined();
      const disconnectsBefore = disconnectSpy.mock.calls.length;
      hardTimerEntry!.cb();
      expect(disconnectSpy.mock.calls.length).toBe(disconnectsBefore + 1);
      // Repeated teardown (e.g. subsequent pagehide) is idempotent
      target.dispatchEvent(new Event("pagehide"));
      expect(disconnectSpy.mock.calls.length).toBe(disconnectsBefore + 1);
    } finally {
      setTimeoutSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("supports outerHtml, noTruncate, and truncated/totalLength metadata in nativeInteract(query)", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 155,
      url: "https://example.com/large",
    });

    const largeInner = "a".repeat(60_000);
    const largeOuter = `<div id="large-export">${largeInner}</div>`;
    const fakeEl = {
      tagName: "DIV",
      innerText: "hi",
      textContent: "hi",
      innerHTML: largeInner,
      outerHTML: largeOuter,
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 40 }),
      getAttribute: () => null,
    };
    vi.stubGlobal("window", {
      location: { href: tab.url },
      innerWidth: 1200,
      innerHeight: 800,
      getComputedStyle: () => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
      }),
    });
    vi.stubGlobal("document", {
      title: "Large",
      readyState: "complete",
      body: { innerText: "hi" },
      documentElement: {
        outerHTML: largeOuter,
        scrollTop: 0,
        scrollHeight: 40,
      },
      scrollingElement: { scrollTop: 0, scrollHeight: 40 },
      querySelectorAll: (sel: string) =>
        sel === "#large-export" ? [fakeEl] : [],
    });
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        const result = await spec.func(...(spec.args ?? []));
        return [{ result, frameId: 0, documentId: "doc-155" }];
      },
    );

    try {
      const capped = await request(ws, {
        method: "nativeInteract",
        params: {
          tabId: tab.id,
          action: "query",
          params: { selector: "#large-export", outerHtml: true },
        },
      });
      expect(capped.error).toBeUndefined();
      const cappedVal = (capped.result as { value: Record<string, unknown> })
        .value;
      expect(String(cappedVal.html).length).toBe(50_000);
      expect(cappedVal.truncated).toBe(true);
      expect(cappedVal.totalLength).toBe(largeOuter.length);

      const full = await request(ws, {
        method: "nativeInteract",
        params: {
          tabId: tab.id,
          action: "query",
          params: {
            selector: "#large-export",
            outerHtml: true,
            noTruncate: true,
          },
        },
      });
      expect(full.error).toBeUndefined();
      const fullVal = (full.result as { value: Record<string, unknown> }).value;
      expect(fullVal.html).toBe(largeOuter);
      expect(fullVal.truncated).toBeUndefined();
      expect(fullVal.totalLength).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not report false-positive truncation on attr queries when innerText is large, and records truncatedFields", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 157,
      url: "https://example.com/big-attr-container",
    });

    const hugeText = "t".repeat(60_000);
    const fakeEl = {
      tagName: "SECTION",
      innerText: hugeText,
      textContent: hugeText,
      innerHTML: `<span>${hugeText}</span>`,
      outerHTML: `<section data-id="abc"><span>${hugeText}</span></section>`,
      value: "short-val",
      getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 40 }),
      getAttribute: (name: string) => (name === "data-id" ? "abc" : null),
    };
    vi.stubGlobal("window", {
      location: { href: tab.url },
      innerWidth: 1200,
      innerHeight: 800,
      getComputedStyle: () => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
      }),
    });
    vi.stubGlobal("document", {
      title: "Big",
      readyState: "complete",
      body: { innerText: hugeText },
      documentElement: {
        outerHTML: fakeEl.outerHTML,
        scrollTop: 0,
        scrollHeight: 40,
      },
      scrollingElement: { scrollTop: 0, scrollHeight: 40 },
      querySelectorAll: (sel: string) =>
        sel === "#big-section" ? [fakeEl] : [],
    });
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        const result = await spec.func(...(spec.args ?? []));
        return [{ result, frameId: 0, documentId: "doc-157" }];
      },
    );

    try {
      const attrRes = await request(ws, {
        method: "nativeInteract",
        params: {
          tabId: tab.id,
          action: "query",
          params: { selector: "#big-section", attr: "data-id" },
        },
      });
      expect(attrRes.error).toBeUndefined();
      const attrVal = (attrRes.result as { value: Record<string, unknown> })
        .value;
      expect(attrVal.attr).toBe("abc");
      expect(attrVal.truncated).toBeUndefined();
      expect(attrVal.totalLength).toBeUndefined();
      expect(attrVal.truncatedFields).toEqual({ text: hugeText.length });

      const textRes = await request(ws, {
        method: "nativeInteract",
        params: {
          tabId: tab.id,
          action: "query",
          params: { selector: "#big-section" },
        },
      });
      expect(textRes.error).toBeUndefined();
      const textVal = (textRes.result as { value: Record<string, unknown> })
        .value;
      expect(textVal.truncated).toBe(true);
      expect(textVal.totalLength).toBe(hugeText.length);
      expect(textVal.truncatedFields).toEqual({ text: hugeText.length });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("checks CSS visibility in nativeWait selector and text checks without accessing innerText", async () => {
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);
    const tab = chrome.addTab({
      id: 156,
      url: "https://spa.example/css-visibility",
    });

    const innerTextSpy = vi.fn(() => {
      throw new Error("innerText must not be accessed");
    });
    const styleByEl = new WeakMap<
      object,
      { display: string; visibility: string; opacity: string }
    >();
    const rootNode = { nodeType: 1, tagName: "BODY", parentNode: null };
    const hiddenModal = {
      nodeType: 1,
      tagName: "DIV",
      parentNode: rootNode,
      hasAttribute: () => false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 0, height: 0 }),
    };
    const displayNoneEl = {
      nodeType: 1,
      tagName: "DIV",
      parentNode: rootNode,
      hasAttribute: () => false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 100, height: 20 }),
    };
    styleByEl.set(displayNoneEl, {
      display: "none",
      visibility: "visible",
      opacity: "1",
    });
    const visibleModal = {
      nodeType: 1,
      tagName: "DIV",
      parentNode: rootNode,
      hasAttribute: () => false,
      getAttribute: () => null,
      getBoundingClientRect: () => ({ width: 320, height: 180 }),
    };
    styleByEl.set(visibleModal, {
      display: "block",
      visibility: "visible",
      opacity: "1",
    });
    const textNodes = [
      {
        nodeType: 3,
        nodeValue: "Invisible Loading",
        parentNode: displayNoneEl,
      },
      { nodeType: 3, nodeValue: "Visible Done", parentNode: visibleModal },
    ];
    const fakeBody = Object.assign(rootNode, {
      textContent: textNodes.map((n) => n.nodeValue).join(""),
    });
    Object.defineProperty(fakeBody, "innerText", { get: innerTextSpy });

    vi.stubGlobal("window", {
      getComputedStyle: (el: object) =>
        styleByEl.get(el) ?? {
          display: "block",
          visibility: "visible",
          opacity: "1",
        },
    });
    vi.stubGlobal("document", {
      body: fakeBody,
      documentElement: fakeBody,
      querySelectorAll: (sel: string) => {
        if (sel === ".hidden-only") return [hiddenModal];
        if (sel === ".mixed") return [hiddenModal, visibleModal];
        return [];
      },
      createTreeWalker: () => {
        let idx = 0;
        return { nextNode: () => textNodes[idx++] ?? null };
      },
    });
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        const result = await spec.func(...(spec.args ?? []));
        return [{ result, frameId: 0, documentId: "doc-156" }];
      },
    );

    try {
      const hiddenOnly = await request(ws, {
        method: "nativeWait",
        params: {
          tabId: tab.id,
          selector: ".hidden-only",
          timeoutMs: 120,
          pollMs: 50,
        },
      });
      expect(hiddenOnly.error).toMatch(/Timed out/i);

      const okRes = await request(ws, {
        method: "nativeWait",
        params: {
          tabId: tab.id,
          selector: ".mixed",
          text: "Visible Done",
          goneText: "Invisible Loading",
          timeoutMs: 500,
        },
      });
      expect(okRes.error).toBeUndefined();
      expect((okRes.result as { matched: boolean }).matched).toBe(true);
      expect(innerTextSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("supports native window & group ops (list/create/update/close) and protects windows containing user tabs", async () => {
    chrome.addTab({
      id: 1,
      windowId: 1,
      url: "https://user-home.example/",
      active: true,
    });
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    // 1. nativeCreateWindow opens a background normal AI window with optional session group
    const createdWinRes = await request(ws, {
      method: "nativeCreateWindow",
      params: {
        url: "https://worker-a.example/",
        sessionId: "task-win",
        groupTitle: "task-win",
        groupColor: "purple",
      },
    });
    expect(createdWinRes.error).toBeUndefined();
    const createdWin = createdWinRes.result as {
      window: {
        windowId: number;
        focused: boolean;
        state: string;
        aiOwned?: boolean;
      };
      tab?: { id: number; windowId: number; origin: string; groupId: number };
    };
    expect(createdWin.window.focused).toBe(false);
    expect(createdWin.window.state).toBe("normal");
    expect(createdWin.window.aiOwned).toBe(true);
    expect(createdWin.tab?.origin).toBe("ai");
    expect(createdWin.tab?.windowId).toBe(createdWin.window.windowId);

    // 2. nativeListWindows & nativeListGroups report the new window & group
    const listWins = (
      await request(ws, {
        method: "nativeListWindows",
        params: { populateTabs: true },
      })
    ).result as {
      windows: Array<{
        windowId: number;
        aiOwned?: boolean;
        tabIds?: number[];
      }>;
    };
    expect(listWins.windows.map((w) => w.windowId)).toContain(
      createdWin.window.windowId,
    );
    expect(
      listWins.windows.find((w) => w.windowId === createdWin.window.windowId)
        ?.aiOwned,
    ).toBe(true);

    const listGroups = (
      await request(ws, {
        method: "nativeListGroups",
        params: { windowId: createdWin.window.windowId },
      })
    ).result as {
      groups: Array<{
        groupId: number;
        title: string;
        color: string;
        tabIds: number[];
      }>;
    };
    expect(listGroups.groups).toHaveLength(1);
    expect(listGroups.groups[0]!.title).toBe("task-win");

    // 3. nativeUpdateGroup updates title, color, collapsed
    const updatedGroup = (
      await request(ws, {
        method: "nativeUpdateGroup",
        params: {
          groupId: listGroups.groups[0]!.groupId,
          title: "renamed-win",
          color: "cyan",
          collapsed: true,
        },
      })
    ).result as { group: { title: string; color: string; collapsed: boolean } };
    expect(updatedGroup.group).toMatchObject({
      title: "renamed-win",
      color: "cyan",
      collapsed: true,
    });

    // 4. nativeUpdateWindow updates window geometry/state
    const updatedWin = (
      await request(ws, {
        method: "nativeUpdateWindow",
        params: {
          windowId: createdWin.window.windowId,
          width: 1280,
          height: 800,
        },
      })
    ).result as { window: { width?: number; height?: number } };
    expect(updatedWin.window.width).toBe(1280);
    expect(updatedWin.window.height).toBe(800);

    // 5. nativeCloseWindow refuses to close window 1 because it contains a user tab
    const refusedClose = await request(ws, {
      method: "nativeCloseWindow",
      params: { windowId: 1 },
    });
    expect(refusedClose.error).toMatch(/user-owned tab/i);
    expect((refusedClose as { errorCode?: string }).errorCode).toBe(
      "USER_WINDOW_PROTECTED",
    );
    expect(chrome.windows.has(1)).toBe(true);

    // 6. nativeCloseWindow succeeds on the pure-AI window
    const closedRes = await request(ws, {
      method: "nativeCloseWindow",
      params: { windowId: createdWin.window.windowId },
    });
    expect(closedRes.error).toBeUndefined();
    expect(closedRes.result).toMatchObject({ closed: true });
    expect(chrome.windows.has(createdWin.window.windowId)).toBe(false);
  });

  it("captures two different windows concurrently without cross-window serialization and defaults nativeActivateTab focusWindow to false", async () => {
    const win2 = await fakeBrowser.windows.create({
      url: "https://win2.example/",
      focused: false,
      state: "normal",
    });
    const win2Id = win2!.id!;
    const tab1 = chrome.addTab({
      id: 210,
      windowId: 1,
      url: "https://win1.example/",
      active: true,
    });
    const tab2Id = win2!.tabs![0]!.id!;

    const key = await createDaemonKey();
    const { ws } = await startPaired(key, { captureMinIntervalMs: 120 });

    // nativeActivateTab defaults focusWindow to false (no windows.update({ focused: true }))
    const winUpdateSpy = vi.spyOn(fakeBrowser.windows, "update");
    await request(ws, {
      method: "nativeActivateTab",
      params: { tabId: tab2Id },
    });
    expect(winUpdateSpy).not.toHaveBeenCalled();

    // Slow DPR script on tab1 MUST NOT block tab2's captureVisibleTab in window 2
    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (inj) => {
        const target = (inj as { target: { tabId: number } }).target;
        if (target.tabId === tab1.id) {
          await new Promise((r) => setTimeout(r, 80));
        }
        return [{ result: 2, frameId: 0, documentId: `doc-${target.tabId}` }];
      },
    );

    const captureStarts: Array<{ windowId: number | undefined; at: number }> =
      [];
    vi.spyOn(fakeBrowser.tabs, "captureVisibleTab").mockImplementation(
      async (windowId) => {
        captureStarts.push({ windowId, at: Date.now() });
        return "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAYAAAC56t6BAAAADklEQVR42mNk+M9QzwAEAAgAAf/7B1IAAAAASUVORK5CYII=";
      },
    );

    const [res1, res2] = await Promise.all([
      request(ws, {
        method: "nativeCaptureVisibleTab",
        params: { tabId: tab1.id },
      }),
      request(ws, {
        method: "nativeCaptureVisibleTab",
        params: { tabId: tab2Id },
      }),
    ]);
    expect((res1.result as NativeCaptureVisibleTabResult).ok).toBe(true);
    expect((res2.result as NativeCaptureVisibleTabResult).ok).toBe(true);
    expect(captureStarts).toHaveLength(2);
    // Both windows captured within a burst (< 80ms apart), NOT delayed by 120ms serial lock!
    expect(Math.abs(captureStarts[1]!.at - captureStarts[0]!.at)).toBeLessThan(
      80,
    );
    expect(new Set(captureStarts.map((s) => s.windowId))).toEqual(
      new Set([1, win2Id]),
    );
  });

  it("aborts in-flight nativeWait immediately when a cancel frame arrives from the daemon", async () => {
    const tab = chrome.addTab({ id: 310, url: "https://waiting.example/" });
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    const reqId = 9876;
    ws.receive({
      type: "request",
      id: reqId,
      method: "nativeWait",
      params: {
        tabId: tab.id,
        urlIncludes: "never-matches",
        timeoutMs: 30_000,
        pollMs: 500,
      },
    });
    await new Promise((r) => setTimeout(r, 30));

    // Send cancel frame
    ws.receive({ type: "cancel", id: reqId, reason: "caller aborted" });

    const response = await vi.waitFor(() => {
      const found = ws
        .messages("response")
        .find((m) => (m as { id?: number }).id === reqId);
      if (!found) throw new Error("not yet");
      return found as { id: number; error?: string; errorCode?: string };
    });
    expect(response.error).toMatch(/caller aborted/i);
    expect(response.errorCode).toBe("CANCELLED");
  });

  it("skips Chrome-throttled page timers in hidden background tabs and emits realistic click/input events", async () => {
    const tab = chrome.addTab({
      id: 320,
      url: "https://bg-interact.example/",
      active: false,
    });
    const key = await createDaemonKey();
    const { ws } = await startPaired(key);

    const dispatchedEvents: Array<{
      type: string;
      screenX?: number;
      screenY?: number;
      detail?: number;
      code?: string;
    }> = [];
    const scrollToCalls: number[] = [];

    class FakeHTMLElement {
      tagName = "INPUT";
      value = "";
      isContentEditable = false;
      form = null;
      scrollIntoView() {}
      focus() {}
      getBoundingClientRect() {
        return {
          left: 100,
          top: 200,
          right: 200,
          bottom: 240,
          width: 100,
          height: 40,
          x: 100,
          y: 200,
        };
      }
      dispatchEvent(
        ev: Event & {
          screenX?: number;
          screenY?: number;
          detail?: number;
          code?: string;
        },
      ) {
        dispatchedEvents.push({
          type: ev.type,
          ...(ev.screenX !== undefined && { screenX: ev.screenX }),
          ...(ev.screenY !== undefined && { screenY: ev.screenY }),
          ...(ev.detail !== undefined && { detail: ev.detail }),
          ...(ev.code !== undefined && { code: ev.code }),
        });
        return true;
      }
    }
    const targetEl = new FakeHTMLElement();
    const rootEl = { scrollTop: 0, scrollHeight: 3000, clientHeight: 800 };
    class FakeUIEvent {
      type: string;
      screenX?: number;
      screenY?: number;
      detail?: number;
      code?: string;
      constructor(type: string, init: Record<string, unknown> = {}) {
        this.type = type;
        Object.assign(this, init);
      }
    }

    vi.stubGlobal("MouseEvent", FakeUIEvent);
    vi.stubGlobal("PointerEvent", FakeUIEvent);
    vi.stubGlobal("InputEvent", FakeUIEvent);
    vi.stubGlobal("KeyboardEvent", FakeUIEvent);
    vi.stubGlobal("HTMLElement", FakeHTMLElement);
    vi.stubGlobal("HTMLInputElement", FakeHTMLElement);
    vi.stubGlobal("HTMLTextAreaElement", class {});
    vi.stubGlobal("document", {
      hidden: true,
      scrollingElement: rootEl,
      documentElement: rootEl,
      querySelector: () => targetEl,
      querySelectorAll: () => [targetEl],
    });
    vi.stubGlobal("window", {
      screenX: 50,
      screenY: 30,
      outerHeight: 900,
      innerHeight: 800,
      innerWidth: 1200,
      scrollX: 0,
      scrollTo: (_x: number, y: number) => {
        rootEl.scrollTop = y;
        scrollToCalls.push(y);
      },
      getComputedStyle: () => ({
        display: "block",
        visibility: "visible",
        opacity: "1",
      }),
    });

    vi.spyOn(fakeBrowser.scripting, "executeScript").mockImplementation(
      async (injection) => {
        const spec = injection as {
          func: (...args: unknown[]) => unknown;
          args?: unknown[];
        };
        const result = await spec.func(...(spec.args ?? []));
        return [{ result, frameId: 0, documentId: "doc-320" }];
      },
    );

    try {
      const t0 = Date.now();
      const scrollRes = await request(ws, {
        method: "nativeInteract",
        params: {
          tabId: tab.id,
          action: "scroll",
          params: { toBottom: true, maxScrolls: 5 },
        },
      });
      expect(scrollRes.error).toBeUndefined();
      expect(scrollToCalls.length).toBeGreaterThan(0);

      const clickRes = await request(ws, {
        method: "nativeInteract",
        params: {
          tabId: tab.id,
          action: "click",
          params: { selector: "input" },
        },
      });
      expect(clickRes.error).toBeUndefined();
      const clickEv = dispatchedEvents.find((e) => e.type === "click");
      expect(clickEv?.detail).toBe(1);
      // screenX includes window.screenX (50) + clientX (~150) => >= 190
      expect(clickEv?.screenX).toBeGreaterThanOrEqual(190);
      // screenY includes window.screenY (30) + chromeOffset (100) + clientY (~220) => >= 340
      expect(clickEv?.screenY).toBeGreaterThanOrEqual(340);

      const inputRes = await request(ws, {
        method: "nativeInteract",
        params: {
          tabId: tab.id,
          action: "input",
          params: { selector: "input", value: "hello world 1234567890" },
        },
      });
      expect(inputRes.error).toBeUndefined();
      expect(targetEl.value).toBe("hello world 1234567890");
      expect(dispatchedEvents.some((e) => e.type === "beforeinput")).toBe(true);
      // All 3 interactions in hidden background tab completed fast (< 500ms), never throttled!
      expect(Date.now() - t0).toBeLessThan(500);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
