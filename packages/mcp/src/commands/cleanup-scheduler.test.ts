import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CleanupScheduler } from "@/commands/cleanup-scheduler";
import { createTaskSession, type TaskSession } from "@/commands/session-state";
import type {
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

function makeSchedulerSetup(
  browsers: BrowserSummary[],
  tabs: BackendTab[] = [],
) {
  const sessions = new Map<string, TaskSession>();
  const busy = new Set<string>();
  const closed: Array<{ id: string; reason: string }> = [];

  const backend: BrowserBackend = {
    connected: true,
    paused: false,
    unavailableReason: () => null,
    browsers: () => browsers,
    tabs: () => tabs,
    findTab: async () => undefined,
    tabClosed: () => false,
    createTab: async () => 1,
    closeTab: async () => {},
    activateTab: async () => {},
    groupTab: async () => {},
    noteActivity: () => {},
    cleanupSession: async () => ({ closedTabIds: [], ungroupedTabIds: [] }),
    page: async () => {
      throw new Error("unused");
    },
    cdpSession: async () => {
      throw new Error("unused");
    },
    release: async () => {},
    isClaimed: () => false,
    on: () => () => {},
  };

  const scheduler = new CleanupScheduler({
    backend,
    sessions,
    isSessionBusy: (id) => busy.has(id),
    closeSession: async (id, opts) => {
      closed.push({ id, reason: opts.reason });
      sessions.delete(id);
    },
    pollIntervalMs: 10_000,
  });

  const addSession = (
    id: string,
    lastCall: number,
    tabIds: number[] = [],
    instanceId?: string,
  ) => {
    const session = createTaskSession(
      {
        id,
        group: { id, name: id },
        kind: "cli",
        persistent: true,
        capabilities: [],
        instanceId,
        io: noopIO(),
      },
      lastCall,
    );
    for (const tabId of tabIds) session.ownership.adopt(tabId, "ai");
    sessions.set(id, session);
    return session;
  };

  return { scheduler, sessions, busy, closed, addSession };
}

describe("CleanupScheduler", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("closes idle sessions once idleTimeoutMinutes elapses and no call is in flight", async () => {
    const b1: BrowserSummary = {
      id: "b1",
      instanceId: "instance-b11111",
      label: "Chrome",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 1,
      connectedAt: 0,
      usable: true,
      default: true,
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 5 },
    };
    const tab1: BackendTab = {
      browser: "b1",
      instanceId: "instance-b11111",
      tabId: 101,
      windowId: 1,
      url: "https://example.com",
      title: "Example",
      active: true,
      pinned: false,
      sessionId: "task-1",
      origin: "ai",
      attached: false,
    };

    const { scheduler, busy, closed, addSession, sessions } =
      makeSchedulerSetup([b1], [tab1]);
    try {
      const start = Date.now();
      addSession("task-1", start, [101]);
      addSession("task-2", start); // no tabs, uses default browser (5m)
      busy.add("task-2");

      // At 4m 59s: nothing reclaimed
      await vi.advanceTimersByTimeAsync(4 * 60_000 + 50_000);
      expect(closed).toEqual([]);

      // At 5m 10s: task-1 reclaimed, task-2 skipped because busy
      await vi.advanceTimersByTimeAsync(20_000);
      expect(closed).toEqual([{ id: "task-1", reason: "idle" }]);
      expect(sessions.has("task-1")).toBe(false);
      expect(sessions.has("task-2")).toBe(true);

      // Once task-2 finishes its in-flight call, next sweep reclaims it
      busy.delete("task-2");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(closed).toEqual([
        { id: "task-1", reason: "idle" },
        { id: "task-2", reason: "idle" },
      ]);
    } finally {
      scheduler.dispose();
    }
  });

  it("uses the smallest non-null idleTimeoutMinutes across browsers holding session tabs", async () => {
    const b1: BrowserSummary = {
      id: "b1",
      instanceId: "instance-b11111",
      label: "Work",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 1,
      connectedAt: 0,
      usable: true,
      default: true,
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 30 },
    };
    const b2: BrowserSummary = {
      id: "b2",
      instanceId: "instance-b22222",
      label: "Personal",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 1,
      connectedAt: 0,
      usable: true,
      default: false,
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 10 },
    };
    const tabs: BackendTab[] = [
      {
        browser: "b1",
        instanceId: "instance-b11111",
        tabId: 1,
        windowId: 1,
        url: "https://a.example",
        title: "A",
        active: true,
        pinned: false,
        sessionId: "task-1",
        origin: "ai",
        attached: false,
      },
      {
        browser: "b2",
        instanceId: "instance-b22222",
        tabId: 2,
        windowId: 2,
        url: "https://b.example",
        title: "B",
        active: true,
        pinned: false,
        sessionId: "task-1",
        origin: "ai",
        attached: false,
      },
    ];

    const { scheduler, closed, addSession } = makeSchedulerSetup(
      [b1, b2],
      tabs,
    );
    try {
      addSession("task-1", Date.now(), [1, 2]);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(closed).toEqual([{ id: "task-1", reason: "idle" }]);
    } finally {
      scheduler.dispose();
    }
  });

  it("does not reclaim sessions when idleTimeoutMinutes is null", async () => {
    const b1: BrowserSummary = {
      id: "b1",
      instanceId: "instance-b11111",
      label: "Chrome",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 0,
      connectedAt: 0,
      usable: true,
      default: true,
      cleanupPolicy: { onSessionEnd: "keep", idleTimeoutMinutes: null },
    };
    const { scheduler, closed, addSession } = makeSchedulerSetup([b1]);
    try {
      addSession("task-1", Date.now());
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(closed).toEqual([]);
    } finally {
      scheduler.dispose();
    }
  });

  it("keeps live non-persistent MCP sessions alive and only reclaims their idle tabs", async () => {
    const b1: BrowserSummary = {
      id: "b1",
      instanceId: "instance-b11111",
      label: "Chrome",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 1,
      connectedAt: 0,
      usable: true,
      default: true,
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 30 },
    };
    const sessions = new Map<string, TaskSession>();
    const closed: string[] = [];
    const reclaimedTabs: string[] = [];

    const mcpSession = createTaskSession(
      {
        id: "mcp-1",
        group: { id: "mcp-1", name: "mcp-1" },
        kind: "mcp",
        persistent: false,
        capabilities: [],
        io: noopIO(),
      },
      Date.now(),
    );
    mcpSession.ownership.adopt(101, "ai");
    sessions.set("mcp-1", mcpSession);

    const cliSession = createTaskSession(
      {
        id: "cli-1",
        group: { id: "cli-1", name: "cli-1" },
        kind: "cli",
        persistent: true,
        capabilities: [],
        io: noopIO(),
      },
      Date.now(),
    );
    sessions.set("cli-1", cliSession);

    const scheduler = new CleanupScheduler({
      backend: {
        connected: true,
        paused: false,
        unavailableReason: () => null,
        browsers: () => [b1],
        tabs: () => [],
        findTab: async () => undefined,
        tabClosed: () => false,
        createTab: async () => 1,
        closeTab: async () => {},
        activateTab: async () => {},
        groupTab: async () => {},
        noteActivity: () => {},
        cleanupSession: async () => ({ closedTabIds: [], ungroupedTabIds: [] }),
        page: async () => {
          throw new Error("unused");
        },
        cdpSession: async () => {
          throw new Error("unused");
        },
        release: async () => {},
        isClaimed: () => false,
        on: () => () => {},
      },
      sessions,
      isSessionBusy: () => false,
      closeSession: async (id) => {
        closed.push(id);
        sessions.delete(id);
      },
      reclaimIdleTabs: async (id) => {
        reclaimedTabs.push(id);
      },
      pollIntervalMs: 0,
    });

    try {
      await scheduler.sweepNow(Date.now() + 30 * 60_000);
      expect(closed).toEqual(["cli-1"]);
      expect(sessions.has("cli-1")).toBe(false);
      // Live MCP session survives; only its idle tabs are reclaimed
      expect(sessions.has("mcp-1")).toBe(true);
      expect(reclaimedTabs).toEqual(["mcp-1"]);
    } finally {
      scheduler.dispose();
    }
  });

  it("bounds hung closeSession calls with closeTimeoutMs and isolates errors so sweeping never stalls", async () => {
    const b1: BrowserSummary = {
      id: "b1",
      instanceId: "instance-b11111",
      label: "Chrome",
      connected: true,
      pairing: "paired",
      paused: false,
      tabs: 0,
      connectedAt: 0,
      usable: true,
      default: true,
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 5 },
    };
    const sessions = new Map<string, TaskSession>();
    const closed: string[] = [];

    for (const id of ["hung-1", "boom-2", "ok-3"]) {
      sessions.set(
        id,
        createTaskSession(
          {
            id,
            group: { id, name: id },
            kind: "cli",
            persistent: true,
            capabilities: [],
            io: noopIO(),
          },
          Date.now(),
        ),
      );
    }

    const scheduler = new CleanupScheduler({
      backend: {
        connected: true,
        paused: false,
        unavailableReason: () => null,
        browsers: () => [b1],
        tabs: () => [],
        findTab: async () => undefined,
        tabClosed: () => false,
        createTab: async () => 1,
        closeTab: async () => {},
        activateTab: async () => {},
        groupTab: async () => {},
        noteActivity: () => {},
        cleanupSession: async () => ({ closedTabIds: [], ungroupedTabIds: [] }),
        page: async () => {
          throw new Error("unused");
        },
        cdpSession: async () => {
          throw new Error("unused");
        },
        release: async () => {},
        isClaimed: () => false,
        on: () => () => {},
      },
      sessions,
      isSessionBusy: () => false,
      closeSession: async (id) => {
        if (id === "hung-1") {
          return await new Promise(() => {});
        }
        if (id === "boom-2") {
          throw new Error("detach failed");
        }
        closed.push(id);
        sessions.delete(id);
      },
      pollIntervalMs: 0,
      closeTimeoutMs: 500,
    });

    try {
      const sweepPromise = scheduler.sweepNow(Date.now() + 10 * 60_000);
      await vi.advanceTimersByTimeAsync(600);
      const result = await sweepPromise;
      expect(result).toEqual(["ok-3"]);
      expect(closed).toEqual(["ok-3"]);

      // Verify `sweeping` flag was released and a subsequent sweep can run
      sessions.set(
        "ok-4",
        createTaskSession(
          {
            id: "ok-4",
            group: { id: "ok-4", name: "ok-4" },
            kind: "cli",
            persistent: true,
            capabilities: [],
            io: noopIO(),
          },
          0,
        ),
      );
      const nextPromise = scheduler.sweepNow(Date.now() + 20 * 60_000);
      await vi.advanceTimersByTimeAsync(600);
      const nextResult = await nextPromise;
      expect(nextResult).toEqual(["ok-4"]);
    } finally {
      scheduler.dispose();
    }
  });
});
