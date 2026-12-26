import type {
  BrowserBackend,
  Capability,
  CommandEngine,
  SessionIO,
  SessionInfo,
  SessionIsolation,
  SessionKind,
  SessionMode,
  SessionRegistry,
  SessionSummary,
} from "@/contracts";

export type SessionRegistryOptions = {
  engine: CommandEngine;
  backend: Pick<BrowserBackend, "tabs"> & {
    knownSessionIds?: () => Set<string>;
  };
};

/**
 * Allocates sequential `task-N` IDs (avoiding collisions with active sessions and any `sessionId` present in connected browsers' tabs) and coordinates transient MCP vs persistent CLI session lifecycles.
 */
export class TaskSessionRegistry implements SessionRegistry {
  private nextIndex = 1;
  private sessions = new Map<string, SessionInfo>();

  constructor(private readonly options: SessionRegistryOptions) {}

  /** Returns the next sequential `task-N` ID not currently used by any active session or connected browser tab */
  nextTaskId(): string {
    const activeIds = new Set(
      this.options.engine.listSessions().map((session) => session.id),
    );
    for (const id of this.sessions.keys()) {
      if (this.options.engine.getSession(id)) {
        activeIds.add(id);
      } else {
        this.sessions.delete(id);
      }
    }
    const tabSessionIds = new Set<string>();
    for (const tab of this.options.backend.tabs()) {
      if (tab.sessionId) {
        tabSessionIds.add(tab.sessionId);
      }
    }
    if (this.options.backend.knownSessionIds) {
      for (const knownId of this.options.backend.knownSessionIds()) {
        tabSessionIds.add(knownId);
      }
    }
    while (
      activeIds.has(`task-${this.nextIndex}`) ||
      tabSessionIds.has(`task-${this.nextIndex}`)
    ) {
      this.nextIndex++;
    }
    return `task-${this.nextIndex++}`;
  }

  allocate(options: {
    requestedId?: string;
    name?: string;
    groupColor?: string;
    kind: SessionKind;
    mode?: SessionMode;
    persistent: boolean;
    clientName?: string;
    capabilities?: Capability[];
    instanceId?: string;
    windowId?: number;
    isolation?: SessionIsolation;
    io: SessionIO;
  }): SessionInfo {
    const requested = options.requestedId?.trim() || undefined;
    const defaultMode: SessionMode =
      options.mode ?? (options.kind === "api" ? "native" : "auto");
    if (requested) {
      const existingSummary = this.options.engine.getSession(requested);
      const existingRecord = this.sessions.get(requested);
      if (existingSummary) {
        this.bindIO(requested, options.io);
        if (existingRecord) {
          existingRecord.persistent =
            existingRecord.persistent || options.persistent;
          if (options.mode) {
            existingRecord.mode = options.mode;
          }
          // Preserve existing instance binding if already pinned to avoid cross-client hijack
          if (options.instanceId && !existingRecord.instanceId) {
            existingRecord.instanceId = options.instanceId;
          }
          if (
            options.windowId !== undefined &&
            existingRecord.windowId === undefined
          ) {
            existingRecord.windowId = options.windowId;
          }
          if (options.isolation && !existingRecord.isolation) {
            existingRecord.isolation = options.isolation;
          }
          if (options.groupColor) {
            existingRecord.groupColor = options.groupColor;
          }
          return existingRecord;
        }
        const rebuilt: SessionInfo = {
          id: existingSummary.id,
          group: {
            id: existingSummary.id,
            name: existingSummary.name,
            ...(options.clientName ? { clientName: options.clientName } : {}),
          },
          kind: existingSummary.kind,
          mode: existingSummary.mode ?? defaultMode,
          persistent: existingSummary.persistent || options.persistent,
          capabilities: options.capabilities ?? [],
          instanceId: existingSummary.instanceId ?? options.instanceId,
          ...((existingSummary.windowId ?? options.windowId) !== undefined
            ? { windowId: existingSummary.windowId ?? options.windowId }
            : {}),
          ...((existingSummary.isolation ?? options.isolation)
            ? { isolation: existingSummary.isolation ?? options.isolation }
            : {}),
          ...((options.groupColor ?? existingSummary.groupColor)
            ? { groupColor: options.groupColor ?? existingSummary.groupColor }
            : {}),
          io: options.io,
        };
        this.sessions.set(requested, rebuilt);
        return rebuilt;
      }
    }

    const id = requested ?? this.nextTaskId();
    const groupName = options.name?.trim() || id;
    const info: SessionInfo = {
      id,
      group: {
        id,
        name: groupName,
        ...(options.clientName ? { clientName: options.clientName } : {}),
      },
      kind: options.kind,
      mode: defaultMode,
      persistent: options.persistent,
      capabilities: options.capabilities ?? [],
      ...(options.instanceId ? { instanceId: options.instanceId } : {}),
      ...(options.windowId !== undefined ? { windowId: options.windowId } : {}),
      ...(options.isolation ? { isolation: options.isolation } : {}),
      ...(options.groupColor ? { groupColor: options.groupColor } : {}),
      io: options.io,
    };
    this.sessions.set(id, info);
    this.options.engine.openSession(info);
    return info;
  }

  get(sessionId: string): SessionSummary | undefined {
    const summary = this.options.engine.getSession(sessionId);
    if (!summary) {
      this.sessions.delete(sessionId);
    }
    return summary;
  }

  getInfo(sessionId: string): SessionInfo | undefined {
    if (!this.options.engine.getSession(sessionId)) {
      this.sessions.delete(sessionId);
      return undefined;
    }
    return this.sessions.get(sessionId);
  }

  list(): SessionSummary[] {
    return this.options.engine.listSessions();
  }

  activeCount(): number {
    return this.options.engine.activeSessionCount();
  }

  bindIO(sessionId: string, io: SessionIO): void {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      existing.io = io;
    }
    this.options.engine.updateSessionIO?.(sessionId, io);
  }

  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
