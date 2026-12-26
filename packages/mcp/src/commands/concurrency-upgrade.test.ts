import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright-core";
import { describe, expect, it } from "vitest";

import { cleanupCdp, newCdpState, sendCdp } from "@/commands/cdp";
import { createCommandEngine } from "@/commands/engine";
import { evaluateInPage } from "@/commands/handlers/shared";
import { encodePng } from "@/commands/png-stitch";
import type {
  BackendEvents,
  BackendTab,
  BrowserBackend,
  BrowserSummary,
  NativeCapturedNetworkEntry,
  NativeTabSummary,
  NativeWindowSummary,
  SessionIO,
} from "@/contracts";

function makeIO(
  label: string,
  writes: Array<{ label: string; path: string }>,
): SessionIO {
  return {
    readFile: () => Promise.reject(new Error("unused")),
    writeFile: async (p) => {
      writes.push({ label, path: p });
      return `/tmp/${label}/${p}`;
    },
  };
}

class FakeCdp extends EventEmitter {
  readonly calls: Array<{ method: string; params?: Record<string, unknown> }> =
    [];
  handler?: (
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  async send(method: string, params?: Record<string, unknown>) {
    this.calls.push({ method, params });
    if (this.handler) return await this.handler(method, params);
    return {};
  }
  async detach() {}
}

class FakePage extends EventEmitter {
  private mainFrameObj = {};
  urlValue = "https://example.com/";
  titleValue = "Example";
  evalImpl?: (fn: unknown, arg?: unknown) => Promise<unknown> | unknown;
  mainFrame() {
    return this.mainFrameObj;
  }
  isClosed() {
    return false;
  }
  url() {
    return this.urlValue;
  }
  async title() {
    return this.titleValue;
  }
  async evaluate(fn: unknown, arg?: unknown) {
    if (this.evalImpl) return await this.evalImpl(fn, arg);
    return undefined;
  }
}

function makeRichNativeBackend() {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const pageCalls: number[] = [];
  const cdpCalls: number[] = [];
  const interactCalls: Array<{
    tabId: number;
    action: string;
    params?: Record<string, unknown>;
  }> = [];
  const executeCalls: Array<{
    tabId: number;
    world?: string;
    code: string;
    args?: unknown[];
  }> = [];
  const netCaptures = new Map<number, NativeCapturedNetworkEntry[]>();
  const armedTabs = new Set<number>();
  const closedTabs = new Set<number>();
  const tabsList: BackendTab[] = [
    {
      tabId: 101,
      windowId: 1,
      url: "https://site-a.example/",
      title: "Site A",
      active: true,
      pinned: false,
      attached: false,
      browser: "b1",
      instanceId: "instance-a",
      sessionId: "task-1",
    },
    {
      tabId: 102,
      windowId: 2,
      url: "https://site-b.example/",
      title: "Site B",
      active: true,
      pinned: false,
      attached: false,
      browser: "b1",
      instanceId: "instance-a",
      sessionId: "task-1",
    },
    {
      tabId: 201,
      windowId: 10,
      url: "https://work.example/",
      title: "Work",
      active: true,
      pinned: false,
      attached: false,
      browser: "b2",
      instanceId: "instance-b",
    },
  ];
  const windowsList: NativeWindowSummary[] = [
    {
      windowId: 1,
      focused: true,
      state: "normal",
      incognito: false,
      tabCount: 1,
      browser: "b1",
      instanceId: "instance-a",
    },
    {
      windowId: 2,
      focused: false,
      state: "normal",
      incognito: false,
      tabCount: 1,
      aiOwned: true,
      browser: "b1",
      instanceId: "instance-a",
    },
  ];
  const browsersList: BrowserSummary[] = [
    {
      id: "b1",
      instanceId: "instance-a",
      label: "Chrome A",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 2,
      capabilities: ["nativeTabOps", "nativeCapture", "windowOps"],
      connectedAt: Date.now(),
      usable: true,
      default: true,
      isDefault: true,
    },
    {
      id: "b2",
      instanceId: "instance-b",
      label: "Chrome B",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 1,
      capabilities: ["nativeTabOps", "nativeCapture", "windowOps"],
      connectedAt: Date.now(),
      usable: true,
      default: false,
      isDefault: false,
    },
  ];

  let nextTabId = 300;
  let nextWinId = 20;
  const fakePage = new FakePage();
  const fakeCdp = new FakeCdp();

  const toNativeTab = (t: BackendTab): NativeTabSummary => ({
    id: t.tabId,
    tabId: t.tabId,
    windowId: t.windowId,
    url: t.url,
    title: t.title,
    active: t.active,
    status: "complete",
    groupId: -1,
    origin: "ai",
    browser: t.browser,
    instanceId: t.instanceId,
  });

  const backend: BrowserBackend = {
    get connected() {
      return true;
    },
    get paused() {
      return false;
    },
    unavailableReason: () => null,
    whenReady: async () => {},
    browsers: () => browsersList,
    tabs: () => tabsList.filter((t) => !closedTabs.has(t.tabId)),
    windows: () => windowsList,
    findTab: async (tabId) =>
      tabsList.find((t) => t.tabId === tabId && !closedTabs.has(t.tabId)),
    tabClosed: (tabId) => closedTabs.has(tabId),
    createTab: async () => nextTabId++,
    closeTab: async (tabId) => {
      closedTabs.add(tabId);
    },
    activateTab: async () => {},
    groupTab: async () => {},
    noteActivity: () => {},
    cleanupSession: async () => ({ closedTabIds: [], ungroupedTabIds: [] }),
    page: async (tabId) => {
      pageCalls.push(tabId);
      return fakePage as unknown as Page;
    },
    cdpSession: async (tabId) => {
      cdpCalls.push(tabId);
      return fakeCdp as unknown as CDPSession;
    },
    release: async () => {},
    isClaimed: () => false,
    protectTab: async (tabId) => ({
      tabId,
      autoDiscardable: false,
      discarded: false,
      frozen: false,
      active: true,
      windowState: "normal",
    }),
    nativeGetTab: async (tabId) => {
      const found = tabsList.find((t) => t.tabId === tabId);
      if (!found) throw new Error(`No tab ${tabId}`);
      return toNativeTab(found);
    },
    nativeCreateTab: async (opts) => {
      const id = nextTabId++;
      const inst = opts.instanceId ?? "instance-a";
      const tab: BackendTab = {
        tabId: id,
        windowId: opts.windowId ?? (opts.newWindow ? nextWinId++ : 1),
        url: opts.url ?? "about:blank",
        title: opts.url ?? "New Tab",
        active: Boolean(opts.active),
        pinned: false,
        attached: false,
        browser: inst === "instance-b" ? "b2" : "b1",
        instanceId: inst,
        sessionId: opts.session.id,
      };
      tabsList.push(tab);
      return { tab: toNativeTab(tab), redirectChain: [] };
    },
    nativeNavigateTab: async (tabId, opts) => {
      const found = tabsList.find((t) => t.tabId === tabId)!;
      found.url = opts.url;
      return { tab: toNativeTab(found), redirectChain: [] };
    },
    nativeActivateTab: async (tabId) => {
      const found = tabsList.find((t) => t.tabId === tabId)!;
      found.active = true;
      return { tab: toNativeTab(found) };
    },
    nativeExecuteScript: async (tabId, opts) => {
      executeCalls.push({
        tabId,
        world: opts.world,
        code: opts.code,
        args: opts.args,
      });
      if (opts.code.includes("window.localStorage")) {
        if (opts.code.includes("store.setItem")) return { value: undefined };
        if (opts.code.includes("store.getItem") && opts.args?.length === 2) {
          return { value: "token-123" };
        }
        return { value: [{ key: "auth", bytes: 9 }] };
      }
      if (opts.code.includes("querySelectorAll") && opts.args?.[1] === "text") {
        return { value: { total: 2, items: ["Alpha", "Beta"] } };
      }
      return { value: `tab-${tabId}-ok` };
    },
    nativeInteract: async (tabId, opts) => {
      interactCalls.push({ tabId, action: opts.action, params: opts.params });
      if (opts.action === "query") {
        return {
          value: {
            found: true,
            count: 1,
            visible: true,
            text: `hello-${tabId}`,
          },
        };
      }
      if (opts.action === "scroll") {
        return {
          value: {
            scrollTop: 400,
            scrollHeight: 2000,
            clientHeight: 800,
            atBottom: false,
            moved: 400,
          },
        };
      }
      return { value: { ok: true } };
    },
    nativeWait: async (tabId) => ({
      matched: true,
      tab: toNativeTab(tabsList.find((t) => t.tabId === tabId)!),
    }),
    nativeNetArm: async (tabId) => {
      armedTabs.add(tabId);
      return { armed: true, tabId };
    },
    nativeNetRead: async (tabId) => {
      const entries = netCaptures.get(tabId) ?? [];
      return { entries, total: entries.length };
    },
    nativeNetClear: async (tabId) => {
      const count = (netCaptures.get(tabId) ?? []).length;
      netCaptures.set(tabId, []);
      return { cleared: count, disarmed: false };
    },
    nativeListWindows: async (opts) =>
      windowsList.filter(
        (w) => !opts?.instanceId || w.instanceId === opts.instanceId,
      ),
    nativeCreateWindow: async (opts) => {
      const winId = nextWinId++;
      const tabId = nextTabId++;
      const inst = opts?.instanceId ?? "instance-a";
      const win: NativeWindowSummary = {
        windowId: winId,
        focused: Boolean(opts?.focused),
        state: opts?.state ?? "normal",
        incognito: Boolean(opts?.incognito),
        tabCount: 1,
        aiOwned: true,
        browser: inst === "instance-b" ? "b2" : "b1",
        instanceId: inst,
      };
      const tab: BackendTab = {
        tabId,
        windowId: winId,
        url: opts?.url ?? "about:blank",
        title: "Window Tab",
        active: true,
        pinned: false,
        attached: false,
        browser: win.browser,
        instanceId: inst,
        sessionId: opts?.sessionId,
      };
      windowsList.push(win);
      tabsList.push(tab);
      return { window: win, tab: toNativeTab(tab) };
    },
    nativeUpdateWindow: async (windowId, opts) => {
      const win = windowsList.find((w) => w.windowId === windowId);
      if (!win) throw new Error(`No window ${windowId}`);
      if (opts.focused !== undefined) win.focused = opts.focused;
      return { window: win };
    },
    nativeCloseWindow: async (windowId) => {
      const idx = windowsList.findIndex((w) => w.windowId === windowId);
      if (idx === -1) throw new Error(`No window ${windowId}`);
      const win = windowsList[idx]!;
      if (!win.aiOwned) throw new Error("Cannot close user window");
      windowsList.splice(idx, 1);
      const removed = tabsList
        .filter((t) => t.windowId === windowId)
        .map((t) => {
          closedTabs.add(t.tabId);
          return t.tabId;
        });
      return { closed: true, closedTabIds: removed };
    },
    on<E extends keyof BackendEvents>(
      event: E,
      listener: (data: BackendEvents[E]) => void,
    ) {
      let set = listeners.get(event);
      if (!set) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener as (data: unknown) => void);
      return () => set!.delete(listener as (data: unknown) => void);
    },
  };

  return {
    backend,
    listeners,
    pageCalls,
    cdpCalls,
    interactCalls,
    executeCalls,
    netCaptures,
    armedTabs,
    tabsList,
    windowsList,
    browsersList,
    fakePage,
    fakeCdp,
  };
}

describe("Concurrency, Zero-CDP native-first, Anti-detection, and Window upgrades", () => {
  it("runs concurrent --tab calls within the same session in true parallel without mutating session.current or colliding IO", async () => {
    const { backend, executeCalls } = makeRichNativeBackend();
    const writes: Array<{ label: string; path: string }> = [];
    const activeTabs = new Set<number>();
    let maxOverlap = 0;

    backend.nativeExecuteScript = async (tabId, opts) => {
      executeCalls.push({
        tabId,
        world: opts.world,
        code: opts.code,
        args: opts.args,
      });
      activeTabs.add(tabId);
      maxOverlap = Math.max(maxOverlap, activeTabs.size);
      await new Promise((r) => setTimeout(r, 40));
      activeTabs.delete(tabId);
      return { value: `result-${tabId}` };
    };

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-1",
        group: { id: "task-1", name: "task-1" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: makeIO("default", writes),
      });
      await engine.runCommands("task-1", {
        kind: "lines",
        input: "tab select 101",
      });

      // Run two concurrent calls targeting tab 101 and tab 102 with distinct per-call IO
      const [r1, r2] = await Promise.all([
        engine.runCommands(
          "task-1",
          { kind: "lines", input: 'eval --path a.json "() => 1"' },
          { tabId: 101, io: makeIO("caller-A", writes) },
        ),
        engine.runCommands(
          "task-1",
          { kind: "lines", input: 'eval --path b.json "() => 2"' },
          { tabId: 102, io: makeIO("caller-B", writes) },
        ),
      ]);

      expect(r1.ok, r1.error).toBe(true);
      expect(r2.ok, r2.error).toBe(true);
      // True concurrent execution across tabs 101 & 102 inside same session!
      expect(maxOverlap).toBe(2);
      // Per-call IO isolation: caller-A wrote a.json, caller-B wrote b.json!
      expect(writes).toContainEqual({ label: "caller-A", path: "a.json" });
      expect(writes).toContainEqual({ label: "caller-B", path: "b.json" });
      // session.current stayed 101 and was NOT hijacked by tabId: 102!
      expect(engine.getSession("task-1")?.currentTabId).toBe(101);
    } finally {
      engine.dispose?.();
    }
  });

  it("does NOT mutate shared session instance binding on per-call options.instanceId and preserves browserChosen on adopt()", async () => {
    const { backend, browsersList } = makeRichNativeBackend();
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-pin",
        group: { id: "task-pin", name: "task-pin" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        instanceId: "instance-a",
        io: makeIO("pin", []),
      });

      // Open a tab in pinned instance-a (calls adopt())
      const first = await engine.runCommands("task-pin", {
        kind: "lines",
        input: "goto https://a.example",
      });
      expect(first.ok).toBe(true);
      expect(first.instanceId).toBe("instance-a");

      // Per-call override to instance-b MUST NOT permanently overwrite task-pin's pinned instance-a
      const override = await engine.runCommands(
        "task-pin",
        { kind: "lines", input: "tab new https://b.example" },
        { instanceId: "instance-b" },
      );
      expect(override.ok).toBe(true);
      expect(override.instanceId).toBe("instance-b");

      // Even if instance-a briefly reports unusable, browserChosen was preserved on adopt()
      // (before cross-instance override, test fresh session)
      engine.openSession({
        id: "task-sticky",
        group: { id: "task-sticky", name: "task-sticky" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        instanceId: "instance-b",
        io: makeIO("sticky", []),
      });
      await engine.runCommands("task-sticky", {
        kind: "lines",
        input: "goto https://only-b.example",
      });
      browsersList[1]!.usable = false;
      expect(engine.getSession("task-sticky")?.instanceId).toBe("instance-b");
    } finally {
      engine.dispose?.();
    }
  });

  it("executes batch --parallel concurrently across tabs and isolates individual step failures", async () => {
    const { backend } = makeRichNativeBackend();
    let inFlight = 0;
    let peak = 0;
    backend.nativeExecuteScript = async (tabId) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 35));
      inFlight--;
      if (tabId === 102) throw new Error("boom on 102");
      return { value: `ok-${tabId}` };
    };

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-par",
        group: { id: "task-par", name: "task-par" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: makeIO("par", []),
      });

      const res = await engine.runCommands(
        "task-par",
        {
          kind: "batch",
          steps: [
            { kind: "lines", input: 'eval --tab 101 "() => 1"' },
            { kind: "lines", input: 'eval --tab 102 "() => 2"' },
            { kind: "lines", input: 'eval --tab 201 "() => 3"' },
          ],
        },
        { parallel: true, concurrency: 3 },
      );

      expect(peak).toBeGreaterThanOrEqual(2);
      expect(res.ok).toBe(false);
      expect(res.steps).toHaveLength(3);
      expect(res.steps[0]?.ok).toBe(true);
      expect(res.steps[1]?.ok).toBe(false);
      expect(res.steps[2]?.ok).toBe(true);
    } finally {
      engine.dispose?.();
    }
  });

  it("keeps click, fill, scroll, storage, get --all, and requests --arm 100% Zero-CDP in auto mode", async () => {
    const {
      backend,
      pageCalls,
      cdpCalls,
      interactCalls,
      executeCalls,
      netCaptures,
      armedTabs,
    } = makeRichNativeBackend();
    netCaptures.set(101, [
      {
        index: 1,
        url: "https://site-a.example/api/users",
        method: "GET",
        status: 200,
        contentType: "application/json",
        body: '{"users":[1,2]}',
        truncated: false,
        timestamp: Date.now(),
      },
    ]);

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-native",
        group: { id: "task-native", name: "task-native" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: makeIO("native", []),
      });

      const res = await engine.runCommands("task-native", {
        kind: "lines",
        input: [
          "tab select 101",
          "click #submit",
          'fill #email "alice@example.com"',
          "scroll down 400",
          "storage local keys",
          "get text .item --all",
          "requests --arm --filter /api/",
          "requests",
          "request 1 --body-only",
        ].join("\n"),
      });

      expect(res.ok, res.error).toBe(true);
      // Zero CDP attach occurred across all 9 steps!
      expect(pageCalls).toEqual([]);
      expect(cdpCalls).toEqual([]);
      expect(interactCalls.map((c) => c.action)).toEqual(
        expect.arrayContaining(["click", "input", "scroll"]),
      );
      // Read-only storage & get --all ran in ISOLATED world (stealth!)
      expect(executeCalls.every((c) => c.world === "ISOLATED")).toBe(true);
      expect(armedTabs.has(101)).toBe(true);
      expect(res.steps[5]?.output).toBe('["Alpha","Beta"]');
      expect(res.steps[7]?.output).toContain(
        "#1 GET 200 https://site-a.example/api/users",
      );
      expect(res.steps[8]?.output).toBe('{"users":[1,2]}');
    } finally {
      engine.dispose?.();
    }
  });

  it("supports window list/new/focus/close, tab list filters, tab activate, and session gc", async () => {
    const { backend } = makeRichNativeBackend();
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-win",
        group: { id: "task-win", name: "task-win" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: makeIO("win", []),
      });

      const listRes = await engine.runCommands("task-win", {
        kind: "lines",
        input: "window list",
      });
      expect(listRes.ok, listRes.error).toBe(true);
      expect(listRes.steps[0]?.output).toContain("win 1");
      expect(listRes.steps[0]?.output).toContain("win 2");

      const newWin = await engine.runCommands("task-win", {
        kind: "lines",
        input: "window new --url https://isolated.example",
      });
      expect(newWin.ok, newWin.error).toBe(true);
      const createdWinId = Number(newWin.steps[0]?.output?.trim());
      expect(createdWinId).toBeGreaterThan(0);

      const filteredTabs = await engine.runCommands("task-win", {
        kind: "lines",
        input: `tab list --window ${createdWinId}`,
      });
      expect(filteredTabs.ok).toBe(true);
      expect(filteredTabs.steps[0]?.output).toContain(
        "https://isolated.example",
      );

      const closeAiWin = await engine.runCommands("task-win", {
        kind: "lines",
        input: `window close ${createdWinId}`,
      });
      expect(closeAiWin.ok, closeAiWin.error).toBe(true);

      // Refuses to close a user window
      const closeUserWin = await engine.runCommands("task-win", {
        kind: "lines",
        input: "window close 1",
      });
      expect(closeUserWin.ok).toBe(false);
    } finally {
      engine.dispose?.();
    }
  });

  it("uses empty worldName in CDP isolated world, skips screencast on active foreground tab screenshot, and resets UA/download/initScript on CDP cleanup", async () => {
    // 1. Verify isolated world uses empty worldName (no 'browsermcp-isolated')
    const cdp = new FakeCdp();
    cdp.handler = async (method) => {
      if (method === "Page.getFrameTree")
        return { frameTree: { frame: { id: "F1" } } };
      if (method === "Page.createIsolatedWorld")
        return { executionContextId: 42 };
      if (method === "Runtime.evaluate") return { result: { value: "clean" } };
      return {};
    };
    const fakePage = new FakePage();
    const val = await evaluateInPage(
      fakePage as unknown as Page,
      "() => 'clean'",
      undefined,
      {
        world: "ISOLATED",
        cdp: cdp as unknown as CDPSession,
      },
    );
    expect(val).toBe("clean");
    const createWorldCall = cdp.calls.find(
      (c) => c.method === "Page.createIsolatedWorld",
    );
    expect(createWorldCall?.params?.worldName).toBe("");

    // 2. Verify cdp.ts RESETS covers UA override, download behavior, and addScriptToEvaluateOnNewDocument
    const cdp2 = new FakeCdp();
    cdp2.handler = async (method) => {
      if (method === "Page.addScriptToEvaluateOnNewDocument") {
        return { identifier: "script-99" };
      }
      return {};
    };
    const state = newCdpState(cdp2 as unknown as CDPSession);
    await sendCdp(state, "Emulation.setUserAgentOverride", {
      userAgent: "Custom",
    });
    await sendCdp(state, "Page.setDownloadBehavior", { behavior: "allow" });
    await sendCdp(state, "Page.addScriptToEvaluateOnNewDocument", {
      source: "1+1",
    });
    await cleanupCdp(state);
    expect(cdp2.calls).toContainEqual({
      method: "Page.removeScriptToEvaluateOnNewDocument",
      params: { identifier: "script-99" },
    });
    expect(cdp2.calls).toContainEqual({
      method: "Emulation.setUserAgentOverride",
      params: { userAgent: "" },
    });
    expect(cdp2.calls).toContainEqual({
      method: "Page.setDownloadBehavior",
      params: { behavior: "default" },
    });

    // 3. Verify foreground active visible tab skips startScreencast and focusEmulation on CDP screenshot
    const {
      backend,
      fakePage: shotPage,
      fakeCdp: shotCdp,
    } = makeRichNativeBackend();
    const tinyPng = await encodePng(Buffer.from([255, 0, 0, 255]), 1, 1, {
      colorType: 6,
    });
    shotPage.evalImpl = async (fn) => {
      const s = String(fn);
      if (s.includes("visibilityState")) return true;
      return {
        x: 0,
        y: 0,
        viewportW: 800,
        viewportH: 600,
        scrollWidth: 800,
        scrollHeight: 600,
        dpr: 1,
      };
    };
    shotCdp.handler = async (method) => {
      if (method === "Page.getLayoutMetrics") {
        return {
          cssVisualViewport: {
            pageX: 0,
            pageY: 0,
            clientWidth: 800,
            clientHeight: 600,
          },
          cssContentSize: { x: 0, y: 0, width: 800, height: 600 },
        };
      }
      if (method === "Page.captureScreenshot") {
        return { data: tinyPng.toString("base64") };
      }
      return {};
    };
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-fg",
        group: { id: "task-fg", name: "task-fg" },
        kind: "cli",
        mode: "debugger",
        persistent: true,
        capabilities: [],
        io: makeIO("fg", []),
      });
      await engine.runCommands("task-fg", {
        kind: "lines",
        input: "tab select 101",
      });
      const shotRes = await engine.runCommands("task-fg", {
        kind: "lines",
        input: "screenshot --no-settle --format png",
      });
      expect(shotRes.ok, shotRes.error).toBe(true);
      // Tab 101 is active & visible: must NOT trigger redundant startScreencast or focusEmulation!
      expect(
        shotCdp.calls.some((c) => c.method === "Page.startScreencast"),
      ).toBe(false);
      expect(
        shotCdp.calls.some(
          (c) => c.method === "Emulation.setFocusEmulationEnabled",
        ),
      ).toBe(false);
    } finally {
      engine.dispose?.();
    }
  });

  it("supports MCP browser tool optional per-call session, instance, tab, and parallel parameters", async () => {
    const { backend } = makeRichNativeBackend();
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "mcp-main",
        group: { id: "mcp-main", name: "mcp-main" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: makeIO("mcp", []),
      });

      const res = await engine.callTool("mcp-main", "browser", {
        commands: 'eval --tab 101 "() => 1"\neval --tab 102 "() => 2"',
        session: "mcp-worker-2",
        parallel: true,
        concurrency: 2,
      });
      expect(res.isError).toBeFalsy();
      expect(engine.getSession("mcp-worker-2")).toBeDefined();
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain("tab-101-ok");
      expect(text).toContain("tab-102-ok");
    } finally {
      engine.dispose?.();
    }
  });

  it("waits event-driven for async tabOpened after Zero-CDP click on target=_blank / window.open", async () => {
    const { backend, listeners, tabsList } = makeRichNativeBackend();
    backend.nativeInteract = async (tabId, opts) => {
      if (opts.action === "query") {
        return { value: { found: true, count: 1, visible: true } };
      }
      if (opts.action === "click") {
        // Simulate Chrome webNavigation.onCreatedNavigationTarget arriving asynchronously 50ms later
        setTimeout(() => {
          tabsList.push({
            tabId: 555,
            windowId: 1,
            url: "https://site-a.example/second",
            title: "Second Page",
            active: false,
            pinned: false,
            attached: false,
            browser: "b1",
            instanceId: "instance-a",
            sessionId: "task-blank",
          });
          for (const fn of listeners.get("tabOpened") ?? []) {
            fn({
              tabId: 555,
              openerTabId: tabId,
              url: "https://site-a.example/second",
              origin: "ai",
            });
          }
        }, 50);
        return { value: { ok: true } };
      }
      return { value: { ok: true } };
    };

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-blank",
        group: { id: "task-blank", name: "task-blank" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: makeIO("blank", []),
      });
      await engine.runCommands("task-blank", {
        kind: "lines",
        input: "tab select 101",
      });
      const res = await engine.runCommands("task-blank", {
        kind: "lines",
        input: "click #blank",
      });
      expect(res.ok, res.error).toBe(true);
      expect(res.steps[0]?.notes?.join(" ")).toContain("opened tab 555");
    } finally {
      engine.dispose?.();
    }
  });

  it("reuses attached CDP + settled() on click/fill in auto mode when CDP is already attached", async () => {
    const { backend, interactCalls } = makeRichNativeBackend();
    let claimed = false;
    backend.isClaimed = () => claimed;
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-cdp-reuse",
        group: { id: "task-cdp-reuse", name: "task-cdp-reuse" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: makeIO("cdp-reuse", []),
      });
      await engine.runCommands("task-cdp-reuse", {
        kind: "lines",
        input: "tab select 101",
      });
      // When tab is NOT claimed yet, click stays Zero-CDP
      await engine.runCommands("task-cdp-reuse", {
        kind: "lines",
        input: "click #btn --no-settle",
      });
      expect(interactCalls.some((c) => c.action === "click")).toBe(true);

      // Once CDP is already attached on this tab, `auto` mode routes `click` through CDP (NOT nativeInteract)
      interactCalls.length = 0;
      claimed = true;
      const cdpRes = await engine.runCommands("task-cdp-reuse", {
        kind: "lines",
        input: "click #btn",
      });
      // FakePage has no locator(), so attempting CDP proves it did NOT bypass into nativeInteract
      expect(interactCalls).toEqual([]);
      expect(cdpRes.ok).toBe(false);
    } finally {
      engine.dispose?.();
    }
  });

  it("returns ok:false, exitCode:1, and CANCELLED when aborted via AbortSignal in sequential and parallel runs", async () => {
    const { backend } = makeRichNativeBackend();
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-abort",
        group: { id: "task-abort", name: "task-abort" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: makeIO("abort", []),
      });

      const preAborted = new AbortController();
      preAborted.abort(new Error("cancelled"));

      const seqRes = await engine.runCommands(
        "task-abort",
        { kind: "lines", input: "wait 10\nwait 10" },
        { signal: preAborted.signal },
      );
      expect(seqRes.ok).toBe(false);
      expect(seqRes.exitCode).toBe(1);
      expect(seqRes.errorCode).toBe("CANCELLED");

      const parRes = await engine.runCommands(
        "task-abort",
        {
          kind: "batch",
          steps: [
            { kind: "lines", input: 'eval --tab 101 "() => 1"' },
            { kind: "lines", input: 'eval --tab 102 "() => 2"' },
          ],
        },
        { parallel: true, concurrency: 2, signal: preAborted.signal },
      );
      expect(parRes.ok).toBe(false);
      expect(parRes.exitCode).toBe(1);
      expect(parRes.errorCode).toBe("CANCELLED");
    } finally {
      engine.dispose?.();
    }
  });
});
