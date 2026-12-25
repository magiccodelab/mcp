import { EventEmitter } from "node:events";
import type { CDPSession, Page } from "playwright-core";
import { afterEach, describe, expect, it } from "vitest";

import { isCursorHidden, runWithCursorVisibility } from "@/commands/actions";
import {
  autoDetachLimits,
  createCommandEngine,
  stepLimits,
} from "@/commands/engine";
import { evaluateInPage } from "@/commands/handlers/shared";
import { hiddenTabs } from "@/commands/hidden-tabs";
import { parseArgs, tokenize } from "@/commands/parser";
import { encodePng } from "@/commands/png-stitch";
import {
  computeScreenshotTimeoutMs,
  parseScreenshotArgs,
  SCREENSHOT_TIMEOUT_DEFAULT_MAX_MS,
  SCREENSHOT_TIMEOUT_HARD_MAX_MS,
  SCREENSHOT_TIMEOUT_MIN_MS,
} from "@/commands/screenshot-engine";
import { createTaskSession } from "@/commands/session-state";
import type {
  BackendEvents,
  BackendTab,
  BrowserBackend,
  BrowserSummary,
  NativeCaptureVisibleTabResult,
  NativeTabSummary,
  SessionIO,
} from "@/contracts";

function noopIO(
  written: Array<{ path: string; data: Buffer }> = [],
): SessionIO {
  return {
    readFile: () => Promise.reject(new Error("unused")),
    writeFile: async (p, data) => {
      written.push({ path: p, data });
      return `/tmp/${p}`;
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
    if (this.handler) {
      return await this.handler(method, params);
    }
    return {};
  }

  async detach() {}
}

class FakePage extends EventEmitter {
  private closed = false;
  private mainFrameObj = {};
  urlValue = "https://example.com/";
  titleValue = "Example";
  evalImpl?: (fn: unknown, arg?: unknown) => Promise<unknown> | unknown;

  mainFrame() {
    return this.mainFrameObj;
  }
  isClosed() {
    return this.closed;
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

const tinyPng = await encodePng(
  Buffer.from([255, 0, 0, 255, 0, 255, 0, 255]),
  2,
  1,
  {
    colorType: 6,
  },
);

function makeNativeBackend(options?: {
  captureResult?: NativeCaptureVisibleTabResult;
  executeImpl?: (
    tabId: number,
    opts: { code: string; args?: unknown[]; world?: "MAIN" | "ISOLATED" },
  ) => Promise<{ value: unknown }>;
  interactImpl?: (
    tabId: number,
    opts: { action: string; params?: Record<string, unknown> },
  ) => Promise<{ value: unknown }>;
  waitImpl?: NonNullable<BrowserBackend["nativeWait"]>;
}) {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const claimed = new Set<number>();
  const pageCalls: number[] = [];
  const cdpCalls: number[] = [];
  const releaseDebuggerCalls: Array<{ tabId: number; reason?: string }> = [];
  const protectCalls: number[] = [];
  const protectEvents: Array<{ tabId: number; autoDiscardable: boolean }> = [];
  const captureCalls: Array<{ tabId: number; format?: string }> = [];

  let currentUrl = "https://example.com/";
  let currentTitle = "Example";
  const fakePage = new FakePage();
  const fakeCdp = new FakeCdp();

  const makeTabSummary = (tabId = 101): NativeTabSummary => ({
    id: tabId,
    tabId,
    windowId: 1,
    url: currentUrl,
    title: currentTitle,
    active: true,
    status: "complete",
    groupId: 1,
    origin: "ai",
    sessionId: "task-1",
    browser: "b1",
    instanceId: "instance-abc123",
  });

  let tabs: BackendTab[] = [
    {
      browser: "b1",
      instanceId: "instance-abc123",
      tabId: 101,
      windowId: 1,
      url: currentUrl,
      title: currentTitle,
      active: true,
      pinned: false,
      sessionId: "task-1",
      origin: "ai",
      attached: false,
    },
  ];

  const syncTabs = () => {
    tabs = tabs.map((t) =>
      t.tabId === 101 ? { ...t, url: currentUrl, title: currentTitle } : t,
    );
    fakePage.urlValue = currentUrl;
    fakePage.titleValue = currentTitle;
  };

  const backend: BrowserBackend = {
    connected: true,
    paused: false,
    unavailableReason: () => null,
    browsers: (): BrowserSummary[] => [
      {
        id: "b1",
        instanceId: "instance-abc123",
        label: "Chrome",
        connected: true,
        pairing: "paired",
        paused: false,
        tabs: tabs.length,
        connectedAt: 1,
        usable: true,
        default: true,
      },
    ],
    tabs: () => tabs,
    findTab: async (id) => tabs.find((t) => t.tabId === id),
    tabClosed: (id) => !tabs.some((t) => t.tabId === id),
    createTab: async () => 101,
    closeTab: async () => {},
    activateTab: async () => {},
    groupTab: async () => {},
    noteActivity: () => {},
    cleanupSession: async () => ({ closedTabIds: [], ungroupedTabIds: [] }),
    page: async (tabId) => {
      pageCalls.push(tabId);
      claimed.add(tabId);
      return fakePage as unknown as Page;
    },
    cdpSession: async (tabId) => {
      cdpCalls.push(tabId);
      return fakeCdp as unknown as CDPSession;
    },
    release: async (tabId) => {
      claimed.delete(tabId);
    },
    releaseTabDebugger: async (tabId, opts) => {
      releaseDebuggerCalls.push({ tabId, reason: opts?.reason });
      const detached = claimed.delete(tabId);
      return { tabId, detached };
    },
    protectTab: async (tabId, opts) => {
      const autoDiscardable = opts?.autoDiscardable ?? false;
      protectCalls.push(tabId);
      protectEvents.push({ tabId, autoDiscardable });
      return {
        tabId,
        autoDiscardable,
        discarded: false,
        frozen: false,
        active: true,
        windowState: "normal",
      };
    },
    isClaimed: (tabId) => claimed.has(tabId),
    nativeCreateTab: async ({ url }) => {
      if (url) currentUrl = url;
      currentTitle = `Page for ${currentUrl}`;
      syncTabs();
      return { tab: makeTabSummary(101), redirectChain: [] };
    },
    nativeNavigateTab: async (tabId, { url }) => {
      currentUrl = url;
      currentTitle = `Navigated ${url}`;
      syncTabs();
      return { tab: makeTabSummary(tabId), redirectChain: [] };
    },
    nativeReloadTab: async (tabId) => {
      return { tab: makeTabSummary(tabId), redirectChain: [] };
    },
    nativeGetTab: async (tabId) => makeTabSummary(tabId),
    nativeExecuteScript: async (tabId, opts) => {
      if (options?.executeImpl) return options.executeImpl(tabId, opts);
      return { value: { ran: true, world: opts.world ?? "MAIN" } };
    },
    nativeInteract: async (tabId, opts) => {
      if (options?.interactImpl) return options.interactImpl(tabId, opts);
      return {
        value: {
          found: true,
          count: 1,
          text: "Hello native world",
          html: "<b>Hello</b>",
          attr: "data-ok",
          visible: true,
          rect: { x: 10, y: 20, width: 100, height: 40 },
        },
      };
    },
    nativeWait: async (tabId, opts) => {
      if (options?.waitImpl) return options.waitImpl(tabId, opts);
      return { matched: true, tab: makeTabSummary(tabId) };
    },
    nativeCaptureVisibleTab: async (tabId, opts) => {
      captureCalls.push({ tabId, format: opts?.format });
      return (
        options?.captureResult ?? {
          ok: true,
          data: tinyPng.toString("base64"),
          mimeType: "image/png",
          dpr: 2,
          width: 2,
          height: 1,
        }
      );
    },
    on<E extends keyof BackendEvents>(
      event: E,
      listener: (data: BackendEvents[E]) => void,
    ) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener as (data: unknown) => void);
      listeners.set(event, set);
      return () => set.delete(listener as (data: unknown) => void);
    },
  };

  return {
    backend,
    fakePage,
    fakeCdp,
    pageCalls,
    cdpCalls,
    releaseDebuggerCalls,
    protectCalls,
    protectEvents,
    captureCalls,
    claimed,
    emit<E extends keyof BackendEvents>(event: E, data: BackendEvents[E]) {
      for (const listener of listeners.get(event) ?? []) {
        listener(data);
      }
    },
  };
}

describe("stealth defaults & cursor visibility", () => {
  it("hides cursor overlay by default unless BROWSERMCP_SHOW_CURSOR=1 or explicit override", async () => {
    expect(isCursorHidden({})).toBe(true);
    expect(isCursorHidden({ BROWSERMCP_SHOW_CURSOR: "1" })).toBe(false);
    expect(isCursorHidden({ BROWSERMCP_SHOW_CURSOR: "true" })).toBe(false);
    expect(
      isCursorHidden({
        BROWSERMCP_SHOW_CURSOR: "1",
        BROWSERMCP_HIDE_CURSOR: "1",
      }),
    ).toBe(true);
    await runWithCursorVisibility(true, async () => {
      expect(isCursorHidden({})).toBe(false);
    });
    await runWithCursorVisibility(false, async () => {
      expect(isCursorHidden({ BROWSERMCP_SHOW_CURSOR: "1" })).toBe(true);
    });
  });

  it("defaults CLI/MCP sessions to auto mode and Open API sessions to native mode", () => {
    const mcp = createTaskSession({
      id: "task-1",
      group: { id: "task-1", name: "task-1" },
      kind: "mcp",
      persistent: false,
      capabilities: [],
      io: noopIO(),
    });
    const cli = createTaskSession({
      id: "task-2",
      group: { id: "task-2", name: "task-2" },
      kind: "cli",
      persistent: true,
      capabilities: [],
      io: noopIO(),
    });
    const api = createTaskSession({
      id: "task-3",
      group: { id: "task-3", name: "task-3" },
      kind: "api",
      persistent: true,
      capabilities: [],
      io: noopIO(),
    });
    expect(mcp.mode).toBe("auto");
    expect(cli.mode).toBe("auto");
    expect(api.mode).toBe("native");
  });
});

describe("hiddenTabs focus ref-counting & compositor wakeup", () => {
  const origFocusDelay = hiddenTabs.focusReleaseDelayMs;
  const origNudges = [...hiddenTabs.nudgeDelaysMs];
  const origScreencastMax = hiddenTabs.screencastMaxMs;
  const origCleanupTimeout = hiddenTabs.cleanupTimeoutMs;

  afterEach(() => {
    hiddenTabs.focusReleaseDelayMs = origFocusDelay;
    hiddenTabs.nudgeDelaysMs = [...origNudges];
    hiddenTabs.screencastMaxMs = origScreencastMax;
    hiddenTabs.cleanupTimeoutMs = origCleanupTimeout;
    hiddenTabs.forceHidden = false;
  });

  it("reference-counts Emulation.setFocusEmulationEnabled, re-applies on navigation, and disables after delay", async () => {
    hiddenTabs.focusReleaseDelayMs = 40;
    const page = new FakePage();
    const cdp = new FakeCdp();

    await hiddenTabs.onClaim(
      page as unknown as Page,
      cdp as unknown as CDPSession,
    );
    // Stealth: claiming a tab does NOT permanently enable focus emulation
    expect(cdp.calls).toEqual([]);
    expect(hiddenTabs.getFocusState(page as unknown as Page)).toEqual({
      refCount: 0,
      enabled: false,
    });

    await hiddenTabs.withFocusEmulation(page as unknown as Page, async () => {
      expect(cdp.calls).toEqual([
        {
          method: "Emulation.setFocusEmulationEnabled",
          params: { enabled: true },
        },
      ]);
      // Nested acquisition does not send duplicate enable or turn off early
      await hiddenTabs.withFocusEmulation(page as unknown as Page, async () => {
        expect(hiddenTabs.getFocusState(page as unknown as Page).refCount).toBe(
          2,
        );
      });
      expect(hiddenTabs.getFocusState(page as unknown as Page)).toEqual({
        refCount: 1,
        enabled: true,
      });
      // Main-frame navigation re-applies emulation while held
      page.emit("framenavigated", page.mainFrame());
      expect(cdp.calls).toHaveLength(2);
    });

    // Still enabled briefly during release grace window
    expect(hiddenTabs.getFocusState(page as unknown as Page).enabled).toBe(
      true,
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(hiddenTabs.getFocusState(page as unknown as Page).enabled).toBe(
      false,
    );
    expect(cdp.calls.at(-1)).toEqual({
      method: "Emulation.setFocusEmulationEnabled",
      params: { enabled: false },
    });
  });

  it("wraps captures in 16x16 Page.startScreencast, ACKs frames, and always stops in finally", async () => {
    const cdp = new FakeCdp();
    await expect(
      hiddenTabs.withScreencastWakeup(
        cdp as unknown as CDPSession,
        async () => {
          cdp.emit("Page.screencastFrame", { sessionId: 42 });
          throw new Error("boom");
        },
      ),
    ).rejects.toThrow("boom");

    expect(cdp.calls).toEqual([
      {
        method: "Page.startScreencast",
        params: {
          format: "jpeg",
          quality: 1,
          maxWidth: 16,
          maxHeight: 16,
          everyNthFrame: 1,
        },
      },
      { method: "Page.screencastFrameAck", params: { sessionId: 42 } },
      { method: "Page.stopScreencast", params: undefined },
    ]);
  });

  it("sends stepped same-size JPEG nudges (never 1x1 clip) and cancels remaining nudges on completion", async () => {
    hiddenTabs.nudgeDelaysMs = [30, 80, 200];
    const cdp = new FakeCdp();
    const clip = { x: 10, y: 20, width: 1200, height: 900, scale: 1 };
    let captureCount = 0;

    cdp.handler = async (method, params) => {
      if (method !== "Page.captureScreenshot") return {};
      captureCount++;
      if (captureCount === 1) {
        // Stall main capture past first nudge (30ms) but finish before 80ms nudge
        await new Promise((r) => setTimeout(r, 55));
        return { data: tinyPng.toString("base64") };
      }
      // Verify nudge never uses 1x1 clip and preserves exact main clip dimensions
      expect(params?.format).toBe("jpeg");
      expect(params?.quality).toBe(1);
      expect(params?.clip).toEqual(clip);
      expect(params?.captureBeyondViewport).toBeUndefined();
      return { data: "" };
    };

    const buf = await hiddenTabs.captureScreenshotNudged(
      cdp as unknown as CDPSession,
      {
        format: "png",
        clip,
        captureBeyondViewport: true,
        fromSurface: true,
        optimizeForSpeed: true,
      },
      1_000,
    );
    expect(buf.equals(tinyPng)).toBe(true);
    // Wait past the 80ms nudge window to verify it was cancelled
    await new Promise((r) => setTimeout(r, 60));
    expect(
      cdp.calls.filter((c) => c.method === "Page.captureScreenshot"),
    ).toHaveLength(2);
  });

  it("never stacks concurrent CopyOutputRequest nudges when the first nudge hangs, and honors AbortSignal", async () => {
    hiddenTabs.nudgeDelaysMs = [20, 40, 60];
    const cdp = new FakeCdp();
    let captureCalls = 0;

    cdp.handler = async (method) => {
      if (method !== "Page.captureScreenshot") return {};
      captureCalls++;
      // Both main and 1st nudge hang indefinitely
      return await new Promise(() => {});
    };

    const ac = new AbortController();
    const capturePromise = hiddenTabs.captureScreenshotNudged(
      cdp as unknown as CDPSession,
      { format: "png", fromSurface: true },
      5_000,
      ac.signal,
    );

    // Wait well past all 3 nudge delays (20, 40, 60ms)
    await new Promise((r) => setTimeout(r, 120));
    // Must only have 1 main + 1 serial nudge in flight (NEVER 4 concurrent requests!)
    expect(captureCalls).toBe(2);

    ac.abort();
    await expect(capturePromise).rejects.toThrow(/screenshot-aborted/);
  });

  it("auto-stops Page.startScreencast when screencastMaxMs watchdog fires and stops ACKing frames", async () => {
    hiddenTabs.screencastMaxMs = 40;
    const cdp = new FakeCdp();

    await hiddenTabs.withScreencastWakeup(
      cdp as unknown as CDPSession,
      async () => {
        cdp.emit("Page.screencastFrame", { sessionId: 1 });
        await new Promise((r) => setTimeout(r, 90));
        // Emitted after watchdog stopped screencast -> must NOT be ACKed
        cdp.emit("Page.screencastFrame", { sessionId: 2 });
      },
    );

    const acks = cdp.calls.filter(
      (c) => c.method === "Page.screencastFrameAck",
    );
    const stops = cdp.calls.filter((c) => c.method === "Page.stopScreencast");
    expect(acks).toEqual([
      { method: "Page.screencastFrameAck", params: { sessionId: 1 } },
    ]);
    expect(stops).toHaveLength(1);
  });
});

describe("screenshot budget & flag parser", () => {
  it("computes dynamic timeout budgets and clamps explicit --timeout to 120s", () => {
    expect(computeScreenshotTimeoutMs(1)).toBe(20_000);
    expect(computeScreenshotTimeoutMs(10)).toBe(47_000);
    expect(computeScreenshotTimeoutMs(40)).toBe(
      SCREENSHOT_TIMEOUT_DEFAULT_MAX_MS,
    );
    expect(computeScreenshotTimeoutMs(0)).toBeGreaterThanOrEqual(
      SCREENSHOT_TIMEOUT_MIN_MS,
    );
    expect(computeScreenshotTimeoutMs(1, 50_000)).toBe(50_000);
    expect(computeScreenshotTimeoutMs(1, 999_999)).toBe(
      SCREENSHOT_TIMEOUT_HARD_MAX_MS,
    );
  });

  it("parses all screenshot flags, infers format from path, and rejects conflicting args", () => {
    const spec = {
      full: false,
      path: true,
      format: true,
      quality: true,
      scale: true,
      "max-side": true,
      "full-res": false,
      timeout: true,
      "no-settle": false,
      "keep-sticky": false,
    };
    const parsed = parseScreenshotArgs(
      parseArgs(
        "screenshot",
        tokenize(
          "--full --path out.webp --quality 92 --scale 1.5 --max-side 1200 --full-res --timeout 45000 --no-settle --keep-sticky",
        ),
        spec,
      ),
    );
    expect(parsed).toMatchObject({
      full: true,
      path: "out.webp",
      requestedFormat: "webp",
      quality: 92,
      scale: 1.5,
      maxSide: undefined, // ignored because --full-res is set
      fullRes: true,
      timeoutMs: 45_000,
      settle: false,
      keepSticky: true,
    });

    expect(() =>
      parseScreenshotArgs(parseArgs("screenshot", tokenize("h1 --full"), spec)),
    ).toThrow(/either <target> or --full/);
  });
});

describe("auto / native zero-CDP routing & 25s idle auto-detach", () => {
  const origAutoDetach = autoDetachLimits.idleMs;

  afterEach(() => {
    autoDetachLimits.idleMs = origAutoDetach;
  });

  it("executes goto, reload, get, eval, wait (including hidden domQuiet polling), and viewport screenshot with ZERO CDP in auto mode", async () => {
    let quietPolls = 0;
    const written: Array<{ path: string; data: Buffer }> = [];
    const { backend, pageCalls, cdpCalls, captureCalls, protectCalls } =
      makeNativeBackend({
        waitImpl: async (tabId, opts) => {
          if (opts.domQuiet) {
            quietPolls++;
            // First poll reports hidden tab epoch=1; second poll reports unchanged epoch=1 -> settled!
            return {
              matched: quietPolls >= 2,
              tab: {
                id: tabId,
                tabId,
                windowId: 1,
                url: "https://example.com/",
                title: "Example",
                active: true,
                status: "complete",
                groupId: 1,
                origin: "ai",
                browser: "b1",
                instanceId: "instance-abc123",
              },
              domQuiet: {
                epoch: 1,
                hidden: true,
                settled: quietPolls >= 2,
              },
            };
          }
          return {
            matched: true,
            tab: {
              id: tabId,
              tabId,
              windowId: 1,
              url: "https://example.com/",
              title: "Example",
              active: true,
              status: "complete",
              groupId: 1,
              origin: "ai",
              browser: "b1",
              instanceId: "instance-abc123",
            },
          };
        },
      });

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-1",
        group: { id: "task-1", name: "task-1" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: noopIO(written),
      });

      const res = await engine.runCommands("task-1", {
        kind: "lines",
        input: [
          "goto https://example.com/start",
          "reload",
          "get url",
          "get title",
          "get text",
          "get html --outer",
          "get attr data-id #card",
          "get count .item",
          "get box #card",
          'eval --world isolated "() => 42"',
          "wait --quiet 20 --timeout 1000",
          "screenshot --path native-shot.png",
        ].join("\n"),
      });

      expect(res.ok, res.error).toBe(true);
      // Zero CDP attachments or Playwright pages created!
      expect(pageCalls).toEqual([]);
      expect(cdpCalls).toEqual([]);
      expect(protectCalls).toContain(101);
      expect(captureCalls).toEqual([{ tabId: 101, format: "png" }]);
      expect(quietPolls).toBe(2);
      expect(written).toHaveLength(1);
      expect(written[0]?.path).toBe("native-shot.png");
      expect(res.steps.find((s) => s.command === "get text")?.output).toBe(
        "Hello native world",
      );
      expect(
        res.steps.find((s) => s.command.startsWith("screenshot"))?.notes?.[0],
      ).toContain("native");
    } finally {
      engine.dispose?.();
    }
  });

  it("falls back from Tier 0 native screenshot to Tier 1 CDP in auto mode, then auto-detaches debugger after idle", async () => {
    autoDetachLimits.idleMs = 60;
    const {
      backend,
      fakePage,
      fakeCdp,
      pageCalls,
      cdpCalls,
      releaseDebuggerCalls,
      protectEvents,
      claimed,
    } = makeNativeBackend({
      captureResult: {
        ok: false,
        fallbackReason: "tab-not-active",
        message: "tab is in background",
      },
    });

    fakePage.evalImpl = async (fn) => {
      const src = String(fn);
      if (src.includes("visibilityState")) return true;
      if (src.includes("devicePixelRatio")) {
        return {
          x: 0,
          y: 0,
          viewportW: 800,
          viewportH: 600,
          scrollWidth: 800,
          scrollHeight: 600,
          dpr: 1,
        };
      }
      return undefined;
    };
    fakeCdp.handler = async (method, params) => {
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
        // Viewport screenshot must NEVER pass clip!
        expect(params?.clip).toBeUndefined();
        return { data: tinyPng.toString("base64") };
      }
      return {};
    };

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-1",
        group: { id: "task-1", name: "task-1" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });

      const navRes = await engine.runCommands("task-1", {
        kind: "lines",
        input: "goto https://example.com",
      });
      expect(navRes.ok, navRes.error).toBe(true);
      // goto stayed zero-CDP
      expect(pageCalls).toEqual([]);
      expect(cdpCalls).toEqual([]);

      const res = await engine.runCommands("task-1", {
        kind: "lines",
        input: "screenshot --no-settle --format png",
      });
      expect(res.ok, res.error).toBe(true);
      // screenshot escalated to Tier 1 CDP after Tier 0 returned tab-not-active
      expect(pageCalls.length).toBeGreaterThan(0);
      expect(new Set(pageCalls)).toEqual(new Set([101]));
      expect(cdpCalls).toEqual([101]);
      expect(claimed.has(101)).toBe(true);
      // Verify compositor wakeup lifecycle ran
      expect(fakeCdp.calls.map((c) => c.method)).toEqual(
        expect.arrayContaining([
          "Page.setWebLifecycleState",
          "Emulation.setFocusEmulationEnabled",
          "Page.startScreencast",
          "Page.captureScreenshot",
          "Page.stopScreencast",
        ]),
      );

      // Wait for auto-detach timer (60ms) to fire
      await new Promise((r) => setTimeout(r, 140));
      expect(releaseDebuggerCalls).toEqual([
        { tabId: 101, reason: "idle-auto-detach" },
      ]);
      expect(claimed.has(101)).toBe(false);
      // FocusEmulation turned off before detach
      expect(
        fakeCdp.calls.some(
          (c) =>
            c.method === "Emulation.setFocusEmulationEnabled" &&
            c.params?.enabled === false,
        ),
      ).toBe(true);
      // Never sends redundant duplicate Page.enable on internalCdp
      expect(fakeCdp.calls.some((c) => c.method === "Page.enable")).toBe(false);
      // Extension-side releaseTabDebugger safely handles autoDiscardable restoration without redundant RPC
      expect(protectEvents).toEqual([{ tabId: 101, autoDiscardable: false }]);
      // Tab remains open and tracked in session!
      expect(engine.getSession("task-1")?.currentTabId).toBe(101);
    } finally {
      engine.dispose?.();
    }
  });

  it("forces bounded screencast stop & debugger release when a screenshot step times out, even if teardown CDP hangs", async () => {
    const origStepDefault = stepLimits.defaultMs;
    const origStepHeadroom = stepLimits.headroomMs;
    const origCleanupTimeout = hiddenTabs.cleanupTimeoutMs;
    stepLimits.defaultMs = 120;
    stepLimits.headroomMs = 50;
    hiddenTabs.cleanupTimeoutMs = 60;

    const { backend, fakePage, fakeCdp, claimed, protectEvents } =
      makeNativeBackend({
        captureResult: {
          ok: false,
          fallbackReason: "tab-not-active",
          message: "background",
        },
      });
    fakePage.evalImpl = async (fn) => {
      const src = String(fn);
      if (src.includes("visibilityState")) return true;
      if (src.includes("devicePixelRatio")) {
        return {
          x: 0,
          y: 0,
          viewportW: 800,
          viewportH: 600,
          scrollWidth: 800,
          scrollHeight: 600,
          dpr: 1,
        };
      }
      return undefined;
    };
    fakeCdp.handler = async (method) => {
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
      // Both captureScreenshot and teardown Emulation.setFocusEmulationEnabled hang forever
      if (
        method === "Page.captureScreenshot" ||
        method === "Emulation.setFocusEmulationEnabled" ||
        method === "Page.stopScreencast"
      ) {
        return await new Promise(() => {});
      }
      return {};
    };

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-timeout",
        group: { id: "task-timeout", name: "task-timeout" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });

      await engine.runCommands("task-timeout", {
        kind: "lines",
        input: "goto https://example.com",
      });

      const started = Date.now();
      const res = await engine.runCommands("task-timeout", {
        kind: "lines",
        input: "screenshot --no-settle --timeout 100",
      });
      const elapsed = Date.now() - started;

      expect(res.ok).toBe(false);
      expect(res.error).toMatch(
        /Timed out after 0\.2 s; the step was abandoned/,
      );
      // Must NOT block 5 minutes on hung teardown CDP calls
      expect(elapsed).toBeLessThan(3_000);
      // Debugger was forcibly released (extension-side detach restores autoDiscardable without redundant RPC)
      expect(claimed.has(101)).toBe(false);
      expect(
        fakeCdp.calls.some((c) => c.method === "Page.stopScreencast"),
      ).toBe(true);
      expect(protectEvents).toEqual([{ tabId: 101, autoDiscardable: false }]);
    } finally {
      stepLimits.defaultMs = origStepDefault;
      stepLimits.headroomMs = origStepHeadroom;
      hiddenTabs.cleanupTimeoutMs = origCleanupTimeout;
      engine.dispose?.();
    }
  });

  it("reschedules autoDetachTab when tab lock is busy instead of dropping the timer", async () => {
    autoDetachLimits.idleMs = 60;
    const { backend, fakePage, fakeCdp, releaseDebuggerCalls, claimed } =
      makeNativeBackend({
        captureResult: {
          ok: false,
          fallbackReason: "tab-not-active",
          message: "background",
        },
      });
    fakePage.evalImpl = async (fn) => {
      const src = String(fn);
      if (src.includes("visibilityState")) return true;
      if (src.includes("devicePixelRatio")) {
        return {
          x: 0,
          y: 0,
          viewportW: 800,
          viewportH: 600,
          scrollWidth: 800,
          scrollHeight: 600,
          dpr: 1,
        };
      }
      return undefined;
    };
    fakeCdp.handler = async (method) => {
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
        id: "task-race",
        group: { id: "task-race", name: "task-race" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });
      await engine.runCommands("task-race", {
        kind: "lines",
        input: "goto https://example.com\nscreenshot --no-settle --format png",
      });
      expect(claimed.has(101)).toBe(true);

      // Start a second command at 30ms (before the 60ms auto-detach) that holds the tab for 80ms
      await new Promise((r) => setTimeout(r, 30));
      const holdPromise = engine.runCommands("task-race", {
        kind: "lines",
        input: "wait 80",
      });

      // Wait 50ms while `wait 80` is running: debugger must NOT have been detached mid-flight
      await new Promise((r) => setTimeout(r, 50));
      expect(releaseDebuggerCalls).toEqual([]);
      expect(claimed.has(101)).toBe(true);

      await holdPromise;

      // After `wait 80` finishes, rescheduled auto-detach fires cleanly
      await new Promise((r) => setTimeout(r, 140));
      expect(releaseDebuggerCalls).toEqual([
        { tabId: 101, reason: "idle-auto-detach" },
      ]);
      expect(claimed.has(101)).toBe(false);
    } finally {
      engine.dispose?.();
    }
  });

  it("caches Page.createIsolatedWorld per page and invalidates on main-frame navigation", async () => {
    const page = new FakePage();
    const cdp = new FakeCdp();
    let nextCtxId = 10;
    let createWorldCount = 0;

    cdp.handler = async (method, params) => {
      if (method === "Page.getFrameTree") {
        return { frameTree: { frame: { id: "frame-main" } } };
      }
      if (method === "Page.createIsolatedWorld") {
        createWorldCount++;
        return { executionContextId: ++nextCtxId };
      }
      if (method === "Runtime.evaluate") {
        return { result: { value: params?.contextId } };
      }
      return {};
    };

    const first = await evaluateInPage(
      page as unknown as Page,
      "() => 1",
      undefined,
      {
        world: "ISOLATED",
        cdp: cdp as unknown as CDPSession,
      },
    );
    const second = await evaluateInPage(
      page as unknown as Page,
      "() => 2",
      undefined,
      {
        world: "ISOLATED",
        cdp: cdp as unknown as CDPSession,
      },
    );
    expect(first).toBe(11);
    expect(second).toBe(11);
    expect(createWorldCount).toBe(1);

    // Main-frame navigation invalidates the cached isolated world
    page.emit("framenavigated", page.mainFrame());
    const third = await evaluateInPage(
      page as unknown as Page,
      "() => 3",
      undefined,
      {
        world: "ISOLATED",
        cdp: cdp as unknown as CDPSession,
      },
    );
    expect(third).toBe(12);
    expect(createWorldCount).toBe(2);
  });

  it("restores autoDiscardable: true on preserved tabs when closeSession runs", async () => {
    const { backend, protectEvents } = makeNativeBackend();
    backend.cleanupSession = async () => ({
      closedTabIds: [],
      ungroupedTabIds: [101],
    });
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-preserve",
        group: { id: "task-preserve", name: "task-preserve" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: noopIO(),
      });
      await engine.runCommands("task-preserve", {
        kind: "lines",
        input: "goto https://example.com",
      });
      expect(protectEvents).toEqual([{ tabId: 101, autoDiscardable: false }]);

      await engine.closeSession("task-preserve", { reason: "ended" });
      expect(protectEvents).toEqual([
        { tabId: 101, autoDiscardable: false },
        { tabId: 101, autoDiscardable: true },
      ]);
    } finally {
      engine.dispose?.();
    }
  });

  it("clears protectedTabs on external extension detach (dropState) so subsequent operations re-protect the tab", async () => {
    const { backend, fakePage, fakeCdp, protectEvents, emit } =
      makeNativeBackend({
        captureResult: {
          ok: false,
          fallbackReason: "tab-not-active",
          message: "background",
        },
      });
    fakePage.evalImpl = async (fn) => {
      const src = String(fn);
      if (src.includes("visibilityState")) return true;
      if (src.includes("devicePixelRatio")) {
        return {
          x: 0,
          y: 0,
          viewportW: 800,
          viewportH: 600,
          scrollWidth: 800,
          scrollHeight: 600,
          dpr: 1,
        };
      }
      return undefined;
    };
    fakeCdp.handler = async (method) => {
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
        id: "task-ext-detach",
        group: { id: "task-ext-detach", name: "task-ext-detach" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });

      await engine.runCommands("task-ext-detach", {
        kind: "lines",
        input: "goto https://example.com\nscreenshot --no-settle --format png",
      });
      expect(protectEvents).toEqual([{ tabId: 101, autoDiscardable: false }]);

      // Simulate extension-initiated detach (e.g. idle_timeout / timeout_circuit_breaker)
      emit("released", { tabId: 101, reason: "idle_timeout" });

      // Subsequent CDP operation re-claims the tab and must re-issue protectTab(101, { autoDiscardable: false })
      await engine.runCommands("task-ext-detach", {
        kind: "lines",
        input: "screenshot --no-settle --format png",
      });
      expect(protectEvents).toEqual([
        { tabId: 101, autoDiscardable: false },
        { tabId: 101, autoDiscardable: false },
      ]);
    } finally {
      engine.dispose?.();
    }
  });

  it("refuses CDP escalation in strict native mode when Tier 0 fails or command needs CDP", async () => {
    const { backend, pageCalls } = makeNativeBackend({
      captureResult: {
        ok: false,
        fallbackReason: "window-not-visible",
        message: "window minimized",
      },
    });
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-native",
        group: { id: "task-native", name: "task-native" },
        kind: "cli",
        mode: "native",
        persistent: true,
        capabilities: [],
        io: noopIO(),
      });

      const shotRes = await engine.runCommands("task-native", {
        kind: "lines",
        input: "goto https://example.com\nscreenshot",
      });
      expect(shotRes.ok).toBe(false);
      expect(shotRes.error).toContain("window-not-visible");
      expect(pageCalls).toEqual([]);

      const snapRes = await engine.runCommands("task-native", {
        kind: "lines",
        input: "snapshot -i",
      });
      expect(snapRes.ok).toBe(false);
      expect(snapRes.error).toContain("strict `native` mode");
      expect(pageCalls).toEqual([]);
    } finally {
      engine.dispose?.();
    }
  });

  it("transparently falls back to CDP in auto mode when extension lacks nativeTabOps capability", async () => {
    const { backend, fakePage, pageCalls } = makeNativeBackend();
    const createTabCalls: string[] = [];
    const gotoCalls: string[] = [];
    const origBrowsers = backend.browsers.bind(backend);
    backend.browsers = () =>
      origBrowsers().map((b) => ({ ...b, capabilities: ["tabGroups"] }));
    backend.createTab = async () => {
      createTabCalls.push("createTab");
      return 101;
    };
    backend.nativeCreateTab = async () => {
      throw Object.assign(new Error("Missing capability"), {
        code: "EXTENSION_CAPABILITY_MISSING",
      });
    };
    (fakePage as unknown as { goto: (u: string) => Promise<void> }).goto =
      async (u: string) => {
        gotoCalls.push(u);
        fakePage.urlValue = u;
      };
    fakePage.evalImpl = async () => "complete";
    (
      fakePage as unknown as {
        waitForLoadState: () => Promise<void>;
      }
    ).waitForLoadState = async () => {};

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-legacy",
        group: { id: "task-legacy", name: "task-legacy" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: noopIO(),
      });

      const res = await engine.runCommands("task-legacy", {
        kind: "lines",
        input: "tab new https://legacy.example/page\nget url",
      });
      expect(res.ok, res.error).toBe(true);
      expect(createTabCalls).toEqual(["createTab"]);
      expect(gotoCalls).toEqual(["https://legacy.example/page"]);
      expect(pageCalls.length).toBeGreaterThan(0);
    } finally {
      engine.dispose?.();
    }
  });

  it("keeps nativeCapture independent of nativeTabOps so get title uses Playwright when only nativeCapture is advertised", async () => {
    const { backend, fakePage, pageCalls, captureCalls } = makeNativeBackend();
    const origBrowsers = backend.browsers.bind(backend);
    backend.browsers = () =>
      origBrowsers().map((b) => ({ ...b, capabilities: ["nativeCapture"] }));
    // Simulate stale empty title in backend.tabs(), while live Playwright Page has real title
    const origTabs = backend.tabs.bind(backend);
    backend.tabs = () => origTabs().map((t) => ({ ...t, title: "" }));
    fakePage.titleValue = "Real Loaded Title";
    fakePage.evalImpl = async () => "complete";
    (fakePage as unknown as { goto: (u: string) => Promise<void> }).goto =
      async (u: string) => {
        fakePage.urlValue = u;
      };
    (
      fakePage as unknown as { waitForLoadState: () => Promise<void> }
    ).waitForLoadState = async () => {};

    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-cap-only",
        group: { id: "task-cap-only", name: "task-cap-only" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });

      const res = await engine.runCommands("task-cap-only", {
        kind: "lines",
        input: "goto https://example.com\nget title\nscreenshot --format png",
      });
      expect(res.ok, res.error).toBe(true);
      expect(res.steps[1]?.output).toBe("Real Loaded Title");
      // get title escalated to Playwright instead of returning empty cached tab title
      expect(pageCalls.length).toBeGreaterThan(0);
      // screenshot still used Tier 0 nativeCapture
      expect(captureCalls).toEqual([{ tabId: 101, format: "png" }]);
    } finally {
      engine.dispose?.();
    }
  });
});

describe("global unique default instance & AI-friendly instance awareness", () => {
  function makeMultiInstanceBackend() {
    let defaultRecord = {
      instanceId: "instance-work01" as string | null,
      browserName: "Work Chrome" as string | null,
      online: true,
    };
    let workOnline = true;
    const setDefaultCalls: Array<{ id: string | null; updatedBy?: string }> =
      [];

    const buildBrowsers = (): BrowserSummary[] => {
      const list: BrowserSummary[] = [
        {
          id: "b1",
          instanceId: "instance-work01",
          label: "Work Chrome",
          connected: workOnline,
          pairing: "paired",
          paused: false,
          tabs: 3,
          connectedAt: 1,
          usable: workOnline,
          default: workOnline && defaultRecord.instanceId === "instance-work01",
          isDefault: defaultRecord.instanceId === "instance-work01",
        },
        {
          id: "b2",
          instanceId: "instance-pers02",
          label: "Personal Chrome",
          connected: true,
          pairing: "paired",
          paused: false,
          tabs: 1,
          connectedAt: 2,
          usable: true,
          default:
            !workOnline || defaultRecord.instanceId === "instance-pers02",
          isDefault: defaultRecord.instanceId === "instance-pers02",
        },
      ];
      return list;
    };

    const { backend } = makeNativeBackend();
    let multiTabs: BackendTab[] = [];
    let nextMultiTabId = 200;
    backend.browsers = buildBrowsers;
    backend.tabs = () => multiTabs;
    backend.tabClosed = (id) => !multiTabs.some((t) => t.tabId === id);
    backend.nativeCreateTab = async ({ url, session, instanceId }) => {
      const target =
        buildBrowsers().find(
          (b) => b.instanceId === instanceId || b.id === instanceId,
        ) ??
        buildBrowsers().find((b) => b.usable) ??
        buildBrowsers()[0]!;
      const tabId = nextMultiTabId++;
      const finalUrl = url ?? "about:blank";
      const tab: BackendTab = {
        browser: target.id,
        instanceId: target.instanceId,
        tabId,
        windowId: 1,
        url: finalUrl,
        title: `Loaded ${finalUrl}`,
        active: true,
        pinned: false,
        sessionId: session.id,
        origin: "ai",
        attached: false,
      };
      multiTabs = [...multiTabs, tab];
      return {
        tab: {
          id: tabId,
          tabId,
          windowId: 1,
          url: finalUrl,
          title: tab.title,
          active: true,
          status: "complete",
          groupId: 1,
          origin: "ai",
          sessionId: session.id,
          browser: target.id,
          instanceId: target.instanceId,
        },
        redirectChain: [],
      };
    };
    backend.getDefaultInstance = () => ({
      ...defaultRecord,
      online:
        defaultRecord.instanceId === "instance-work01"
          ? workOnline
          : defaultRecord.instanceId !== null,
    });
    backend.setDefaultInstance = async (instanceId, opts) => {
      setDefaultCalls.push({ id: instanceId, updatedBy: opts?.updatedBy });
      if (instanceId === null) {
        defaultRecord = { instanceId: null, browserName: null, online: false };
      } else {
        const match = buildBrowsers().find((b) => b.instanceId === instanceId);
        defaultRecord = {
          instanceId,
          browserName: match?.label ?? null,
          online: match?.connected ?? false,
        };
      }
      return backend.getDefaultInstance!();
    };
    backend.resolveDefaultBrowser = () => {
      const browsers = buildBrowsers();
      if (defaultRecord.instanceId) {
        const def = browsers.find(
          (b) => b.instanceId === defaultRecord.instanceId && b.usable,
        );
        if (def) {
          return {
            browserId: def.id,
            instanceId: def.instanceId,
            name: def.label,
            source: "default",
          };
        }
        const fb = browsers.find((b) => b.usable);
        if (fb) {
          return {
            browserId: fb.id,
            instanceId: fb.instanceId,
            name: fb.label,
            source: "fallback",
            offlineDefaultInstanceId: defaultRecord.instanceId,
          };
        }
        return null;
      }
      const first = browsers.find((b) => b.usable);
      return first
        ? {
            browserId: first.id,
            instanceId: first.instanceId,
            name: first.label,
            source: "fallback",
          }
        : null;
    };

    return {
      backend,
      setDefaultCalls,
      setWorkOnline: (online: boolean) => {
        workOnline = online;
      },
    };
  }

  it("supports instance list badges (★ default / ● current), session-only instance use, and instance default set/clear", async () => {
    const { backend, setDefaultCalls } = makeMultiInstanceBackend();
    const engine = createCommandEngine({ backend });
    try {
      engine.openSession({
        id: "task-1",
        group: { id: "task-1", name: "task-1" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });
      engine.openSession({
        id: "task-2",
        group: { id: "task-2", name: "task-2" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });

      const list1 = await engine.runCommands("task-1", {
        kind: "lines",
        input: "instance list",
      });
      expect(list1.ok).toBe(true);
      expect(list1.steps[0]?.output).toContain(
        '* instance-work01 "Work Chrome" — 3 tabs [★ default, ● current]',
      );
      expect(list1.steps[0]?.output).toContain(
        '  instance-pers02 "Personal Chrome" — 1 tab',
      );

      // Session-only switch on task-1 does NOT change global default or task-2
      const switchRes = await engine.callTool("task-1", "browser", {
        commands: 'instance use "Personal Chrome"',
      });
      const switchText = (switchRes.content[0] as { text: string }).text;
      expect(switchText).toContain(
        '[instance: instance-pers02 "Personal Chrome" (session) | other: instance-work01 "Work Chrome" (default)]',
      );
      expect(switchText).toContain("session-only switch");
      expect(switchText).toContain(
        'global default stays instance-work01 "Work Chrome"',
      );
      expect(setDefaultCalls).toEqual([]);
      expect(engine.getSession("task-1")?.instanceId).toBe("instance-pers02");
      expect(engine.getSession("task-2")?.instanceId).toBe("instance-work01");

      // instance default updates global default via backend.setDefaultInstance
      const setDef = await engine.runCommands("task-1", {
        kind: "lines",
        input: 'instance default "Personal Chrome"',
      });
      expect(setDef.ok, setDef.error).toBe(true);
      expect(setDefaultCalls).toEqual([
        { id: "instance-pers02", updatedBy: "mcp" },
      ]);
      expect(engine.getSession("task-2")?.instanceId).toBe("instance-pers02");

      // instance default --clear clears global default
      const clearDef = await engine.runCommands("task-1", {
        kind: "lines",
        input: "instance default --clear",
      });
      expect(clearDef.ok, clearDef.error).toBe(true);
      expect(setDefaultCalls.at(-1)).toEqual({ id: null, updatedBy: "mcp" });
      expect(clearDef.steps[0]?.output).toContain("global default: none");
    } finally {
      engine.dispose?.();
    }
  });

  it("emits offline-default fallback warning and preserves fallback source after first goto adopt", async () => {
    const { backend, setWorkOnline } = makeMultiInstanceBackend();
    setWorkOnline(false);

    const engine = createCommandEngine({ backend });
    try {
      // MCP path: first goto adopts tab on fallback browser (instance-pers02) and still emits offline warning + fallback tag
      engine.openSession({
        id: "task-fb-mcp",
        group: { id: "task-fb-mcp", name: "task-fb-mcp" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });

      const res = await engine.callTool("task-fb-mcp", "browser", {
        commands: "goto https://example.com",
      });
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain(
        '[warning] Default instance-work01 is offline; using fallback instance-pers02 "Personal Chrome"',
      );
      expect(text).toContain(
        '[instance: instance-pers02 "Personal Chrome" (fallback)]',
      );
      expect(engine.getSession("task-fb-mcp")?.instanceSource).toBe("fallback");

      // CLI path: new unpinned session running goto reports CliRunResult.instanceSource === "fallback"
      engine.openSession({
        id: "task-fb-cli",
        group: { id: "task-fb-cli", name: "task-fb-cli" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: noopIO(),
      });
      const cliRes = await engine.runCommands("task-fb-cli", {
        kind: "lines",
        input: "goto https://example.com/fallback",
      });
      expect(cliRes.ok, cliRes.error).toBe(true);
      expect(cliRes.instanceId).toBe("instance-pers02");
      expect(cliRes.instanceLabel).toBe("Personal Chrome");
      expect(cliRes.instanceSource).toBe("fallback");
    } finally {
      engine.dispose?.();
    }

    // Single-browser continuity check: first hit emits header once; second call has no header spam
    const single = makeNativeBackend();
    const singleEngine = createCommandEngine({ backend: single.backend });
    try {
      singleEngine.openSession({
        id: "task-single",
        group: { id: "task-single", name: "task-single" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      });

      const first = await singleEngine.callTool("task-single", "browser", {
        commands: "goto https://example.com",
      });
      const firstText = (first.content[0] as { text: string }).text;
      expect(firstText).toContain('[instance: instance-abc123 "Chrome"');

      const second = await singleEngine.callTool("task-single", "browser", {
        commands: "get url",
      });
      const secondText = (second.content[0] as { text: string }).text;
      expect(secondText).not.toContain("[instance:");
      expect(secondText).toContain("✓ get url");
    } finally {
      singleEngine.dispose?.();
    }
  });
});
