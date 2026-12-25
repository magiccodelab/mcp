import { describe, expect, it, vi } from "vitest";

import { createCommandEngine } from "@/commands/engine";
import { TabOwnershipTracker } from "@/commands/session-state";
import type {
  BackendEvents,
  BackendTab,
  BrowserBackend,
  BrowserSummary,
  SessionIO,
} from "@/contracts";

function noopIO(): SessionIO {
  return {
    readFile: () => Promise.reject(new Error("unused")),
    writeFile: () => Promise.reject(new Error("unused")),
  };
}

function makeMockBackend() {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const closedTabs: number[] = [];
  const groupedTabs: Array<{ tabId: number; sessionId: string | null }> = [];
  const releasedTabs: number[] = [];
  const claimed = new Set<number>();
  let tabs: BackendTab[] = [];
  let cleanupImpl: BrowserBackend["cleanupSession"] = async () => ({
    closedTabIds: [],
    ungroupedTabIds: [],
  });

  const backend: BrowserBackend & {
    emit<E extends keyof BackendEvents>(event: E, data: BackendEvents[E]): void;
    setTabs(next: BackendTab[]): void;
    setCleanup(fn: BrowserBackend["cleanupSession"]): void;
  } = {
    connected: true,
    paused: false,
    unavailableReason: () => null,
    browsers: (): BrowserSummary[] => [
      {
        id: "b1",
        instanceId: "instance-abc123",
        label: "Work",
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
    createTab: async () => 1,
    closeTab: async (tabId) => {
      closedTabs.push(tabId);
      tabs = tabs.filter((t) => t.tabId !== tabId);
    },
    activateTab: async () => {},
    groupTab: async (tabId, session) => {
      groupedTabs.push({ tabId, sessionId: session?.id ?? null });
      tabs = tabs.map((t) =>
        t.tabId === tabId ? { ...t, sessionId: session?.id } : t,
      );
    },
    noteActivity: () => {},
    cleanupSession: (opts) => cleanupImpl(opts),
    page: async () => {
      throw new Error("unused");
    },
    cdpSession: async () => {
      throw new Error("unused");
    },
    release: async (tabId) => {
      releasedTabs.push(tabId);
      claimed.delete(tabId);
    },
    isClaimed: (tabId) => claimed.has(tabId),
    on(event, listener) {
      const set = listeners.get(event) ?? new Set();
      set.add(listener as (data: unknown) => void);
      listeners.set(event, set);
      return () => set.delete(listener as (data: unknown) => void);
    },
    emit(event, data) {
      for (const fn of listeners.get(event) ?? []) fn(data);
    },
    setTabs(next) {
      tabs = next;
    },
    setCleanup(fn) {
      cleanupImpl = fn;
    },
  };

  return { backend, closedTabs, groupedTabs, releasedTabs, claimed };
}

describe("TabOwnershipTracker", () => {
  it("tracks ai vs user origins and never promotes user to ai", () => {
    const tracker = new TabOwnershipTracker();
    tracker.adopt(1, "ai");
    tracker.adopt(2, "user");
    expect(tracker.originOf(1)).toBe("ai");
    expect(tracker.originOf(2)).toBe("user");
    expect(tracker.canClose(1)).toBe(true);
    expect(tracker.canClose(2)).toBe(false);

    // Never promotes user -> ai
    tracker.adopt(2, "ai");
    expect(tracker.originOf(2)).toBe("user");
    expect(tracker.canClose(2)).toBe(false);
  });

  it("clears ai origin on drag-out and marks user on drag-back", () => {
    const tracker = new TabOwnershipTracker();
    tracker.adopt(10, "ai");
    expect(tracker.canClose(10)).toBe(true);

    // User drags tab out of the session group
    tracker.remove(10);
    expect(tracker.has(10)).toBe(false);
    expect(tracker.originOf(10)).toBeUndefined();

    // User drags the same tab back in later -> treated as user
    tracker.assignFromUser(10);
    expect(tracker.originOf(10)).toBe("user");
    expect(tracker.canClose(10)).toBe(false);
  });

  it("never places user tabs into closeIds for any cleanup action", () => {
    const tracker = new TabOwnershipTracker();
    tracker.adopt(1, "ai");
    tracker.adopt(2, "ai");
    tracker.assignFromUser(3);
    tracker.adopt(4, "user");

    expect(tracker.partitionForCleanup("close-ai-tabs")).toEqual({
      closeIds: [1, 2],
      ungroupIds: [3, 4],
      keepIds: [],
    });
    expect(tracker.partitionForCleanup("ungroup-only")).toEqual({
      closeIds: [],
      ungroupIds: [1, 2, 3, 4],
      keepIds: [],
    });
    expect(tracker.partitionForCleanup("keep")).toEqual({
      closeIds: [],
      ungroupIds: [],
      keepIds: [1, 2, 3, 4],
    });
  });
});

describe("Engine session ownership routing & cleanup safety", () => {
  it("routes tabAssigned by exact sessionId and rejects closing user tabs", async () => {
    const { backend } = makeMockBackend();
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

      backend.setTabs([
        {
          browser: "b1",
          instanceId: "instance-abc123",
          tabId: 42,
          windowId: 1,
          url: "https://example.com",
          title: "Example",
          active: true,
          pinned: false,
          attached: false,
        },
      ]);

      // Dragging into task-1 assigns to task-1 only, NOT task-2
      backend.emit("tabAssigned", { tabId: 42, sessionId: "task-1" });
      expect(engine.getSession("task-1")?.tabs).toEqual([
        { tabId: 42, origin: "user" },
      ]);
      expect(engine.getSession("task-2")?.tabs).toEqual([]);

      // Attempting `tab close 42` fails because origin is "user"
      const res = await engine.runCommands("task-1", {
        kind: "argv",
        argv: ["tab", "close", "42"],
      });
      expect(res.ok).toBe(false);
      expect(res.error).toContain("isn't one you opened");
    } finally {
      engine.dispose?.();
    }
  });

  it("inherits ai origin on tabOpened only when opener is ai", () => {
    const { backend } = makeMockBackend();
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
      backend.setTabs([
        {
          browser: "b1",
          instanceId: "instance-abc123",
          tabId: 10,
          windowId: 1,
          url: "https://user.example",
          title: "User Tab",
          active: true,
          pinned: false,
          attached: false,
        },
      ]);

      // User drags tab 10 into task-1
      backend.emit("tabAssigned", { tabId: 10, sessionId: "task-1" });
      // Tab 10 opens a popup tab 11 -> must remain "user" even if event says "ai"
      backend.emit("tabOpened", {
        tabId: 11,
        openerTabId: 10,
        url: "https://popup.example",
        origin: "ai",
      });

      expect(engine.getSession("task-1")?.tabs).toEqual([
        { tabId: 10, origin: "user" },
        { tabId: 11, origin: "user" },
      ]);
    } finally {
      engine.dispose?.();
    }
  });

  it("never calls closeTab on user tabs in closeSession fallback", async () => {
    const { backend, closedTabs, groupedTabs, releasedTabs, claimed } =
      makeMockBackend();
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
      backend.setTabs([
        {
          browser: "b1",
          instanceId: "instance-abc123",
          tabId: 5,
          windowId: 1,
          url: "https://user.example",
          title: "User",
          active: true,
          pinned: false,
          sessionId: "task-1",
          origin: "user",
          attached: true,
        },
      ]);
      claimed.add(5);
      backend.emit("tabAssigned", { tabId: 5, sessionId: "task-1" });
      // Force cleanupSession to reject so local fallback executes
      backend.setCleanup(
        vi.fn(async () => {
          throw new Error("legacy extension");
        }),
      );

      const result = await engine.closeSession("task-1", {
        action: "close-ai-tabs",
      });
      expect(closedTabs).toEqual([]);
      expect(groupedTabs).toContainEqual({ tabId: 5, sessionId: null });
      expect(releasedTabs).toContain(5);
      expect(result.closedTabIds).toEqual([]);
      expect(result.ungroupedTabIds).toEqual([5]);
    } finally {
      engine.dispose?.();
    }
  });
});
