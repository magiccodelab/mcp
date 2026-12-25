import { describe, expect, it } from "vitest";

import type {
  BackendTab,
  BrowserSummary,
  CommandEngine,
  SessionIO,
  SessionInfo,
  SessionSummary,
} from "@/contracts";
import { TaskSessionRegistry } from "@/daemon/session-registry";

const noopIo: SessionIO = {
  readFile: () => Promise.reject(new Error("unused")),
  writeFile: () => Promise.reject(new Error("unused")),
};

function createFakeEnv(initialTabs: BackendTab[] = []) {
  const sessions = new Map<string, SessionInfo>();
  const tabs = [...initialTabs];
  const ioUpdates: Array<{ sessionId: string; io: SessionIO }> = [];

  const toSummary = (session: SessionInfo): SessionSummary => ({
    id: session.id,
    name: session.group.name,
    kind: session.kind,
    persistent: session.persistent,
    ...(session.instanceId ? { instanceId: session.instanceId } : {}),
    currentTabId: null,
    tabs: [],
    lastCallAt: 0,
    createdAt: 0,
    idleMs: 0,
  });

  const engine: CommandEngine = {
    tools: () => [],
    instructions: () => "",
    openSession: (session) => {
      sessions.set(session.id, session);
    },
    updateSessionIO: (sessionId, io) => {
      ioUpdates.push({ sessionId, io });
      const existing = sessions.get(sessionId);
      if (existing) {
        existing.io = io;
      }
    },
    closeSession: async (sessionId) => {
      sessions.delete(sessionId);
      return { closedTabIds: [], ungroupedTabIds: [] };
    },
    listSessions: () => [...sessions.values()].map(toSummary),
    getSession: (sessionId) => {
      const s = sessions.get(sessionId);
      return s ? toSummary(s) : undefined;
    },
    activeSessionCount: () => sessions.size,
    setSessionInstance: (sessionId, instance) => {
      const s = sessions.get(sessionId);
      if (!s) throw new Error(`No session ${sessionId}`);
      s.instanceId = instance;
      return {
        id: "b1",
        instanceId: instance,
        label: "Chrome",
        connected: true,
        pairing: "paired",
        paused: false,
        tabs: 0,
        connectedAt: 0,
        usable: true,
        default: true,
      } satisfies BrowserSummary;
    },
    callTool: async () => ({ content: [] }),
    runCommands: async (sessionId) => ({
      ok: true,
      sessionId,
      steps: [],
      exitCode: 0,
    }),
    busy: () => false,
  };

  return {
    engine,
    sessions,
    tabs,
    ioUpdates,
    registry: new TaskSessionRegistry({
      engine,
      backend: { tabs: () => tabs },
    }),
  };
}

describe("TaskSessionRegistry", () => {
  it("allocates sequential task-1, task-2, ... IDs", () => {
    const { registry } = createFakeEnv();
    const s1 = registry.allocate({
      kind: "mcp",
      persistent: false,
      clientName: "Claude Code",
      io: noopIo,
    });
    const s2 = registry.allocate({
      kind: "cli",
      persistent: true,
      clientName: "CLI",
      io: noopIo,
    });
    expect(s1.id).toBe("task-1");
    expect(s1.group).toEqual({
      id: "task-1",
      name: "task-1",
      clientName: "Claude Code",
    });
    expect(s2.id).toBe("task-2");
    expect(registry.activeCount()).toBe(2);
    expect(registry.list().map((s) => s.id)).toEqual(["task-1", "task-2"]);
  });

  it("skips active sessions and sessionIds present in connected browser tabs", () => {
    const { registry, tabs } = createFakeEnv([
      {
        tabId: 10,
        windowId: 1,
        url: "https://example.com",
        title: "Kept tab",
        active: false,
        pinned: false,
        attached: false,
        sessionId: "task-1",
        origin: "ai",
        browser: "b1",
        instanceId: "instance-abc123",
      },
    ]);

    // Explicitly reserve task-2 before auto-allocating
    registry.allocate({
      requestedId: "task-2",
      kind: "cli",
      persistent: true,
      io: noopIo,
    });

    // nextTaskId skips task-1 (still in browser tab) and task-2 (active session)
    const allocated = registry.allocate({
      kind: "mcp",
      persistent: false,
      io: noopIo,
    });
    expect(allocated.id).toBe("task-3");

    // Even if a new tab appears with task-4 in a browser later, nextTaskId skips it too
    tabs.push({
      tabId: 11,
      windowId: 1,
      url: "https://example.org",
      title: "Other",
      active: false,
      pinned: false,
      attached: false,
      sessionId: "task-4",
      origin: "user",
      browser: "b1",
      instanceId: "instance-abc123",
    });
    expect(registry.nextTaskId()).toBe("task-5");
  });

  it("reuses explicit --session IDs and rebinds IO without duplicating the session", () => {
    const { registry, ioUpdates } = createFakeEnv();
    const io1: SessionIO = {
      readFile: () => Promise.reject(new Error("io1")),
      writeFile: () => Promise.reject(new Error("io1")),
    };
    const io2: SessionIO = {
      readFile: () => Promise.reject(new Error("io2")),
      writeFile: () => Promise.reject(new Error("io2")),
    };

    const first = registry.allocate({
      requestedId: "work-task",
      kind: "cli",
      persistent: true,
      instanceId: "instance-aaa111",
      io: io1,
    });
    expect(first.id).toBe("work-task");
    expect(registry.activeCount()).toBe(1);

    const second = registry.allocate({
      requestedId: "work-task",
      kind: "cli",
      persistent: true,
      io: io2,
    });
    expect(second.id).toBe("work-task");
    expect(second.io).toBe(io2);
    expect(second.instanceId).toBe("instance-aaa111");
    expect(registry.activeCount()).toBe(1);
    expect(ioUpdates).toEqual([{ sessionId: "work-task", io: io2 }]);
    expect(registry.get("work-task")?.persistent).toBe(true);
  });

  it("prunes stale registry entries when a session is closed externally in engine", async () => {
    const { registry, engine } = createFakeEnv();
    registry.allocate({
      kind: "cli",
      persistent: true,
      io: noopIo,
    });
    expect(registry.get("task-1")).toBeDefined();
    await engine.closeSession("task-1", { reason: "idle" });
    expect(registry.get("task-1")).toBeUndefined();
    expect(registry.getInfo("task-1")).toBeUndefined();
    expect(registry.activeCount()).toBe(0);
  });

  it("defaults CLI and MCP sessions to auto mode while keeping Open API sessions in native mode", () => {
    const { registry } = createFakeEnv();
    const mcp = registry.allocate({
      kind: "mcp",
      persistent: false,
      io: noopIo,
    });
    const cli = registry.allocate({
      kind: "cli",
      persistent: true,
      io: noopIo,
    });
    const api = registry.allocate({
      kind: "api",
      persistent: true,
      io: noopIo,
    });
    const explicit = registry.allocate({
      requestedId: "dbg-session",
      kind: "cli",
      mode: "debugger",
      persistent: true,
      io: noopIo,
    });
    expect(mcp.mode).toBe("auto");
    expect(cli.mode).toBe("auto");
    expect(api.mode).toBe("native");
    expect(explicit.mode).toBe("debugger");

    // Reusing an existing session updates mode when explicitly overridden
    const upgraded = registry.allocate({
      requestedId: "dbg-session",
      kind: "cli",
      mode: "native",
      persistent: true,
      io: noopIo,
    });
    expect(upgraded.mode).toBe("native");
  });
});
