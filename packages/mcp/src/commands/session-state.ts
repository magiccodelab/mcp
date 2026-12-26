/**
 * Task-session runtime state and tab ownership tracking (`"ai"` vs `"user"`).
 *
 * Immutable safety invariant: tabs created or opened by the user (`origin === "user"`)
 * are never promoted to `"ai"` and never closed by automated cleanup.
 */
import type {
  InstanceResolutionSource,
  SessionCleanupAction,
  SessionInfo,
  SessionSummary,
  TabOrigin,
} from "@/contracts";

export type CleanupPartition = {
  closeIds: number[];
  ungroupIds: number[];
  keepIds: number[];
};

/** Tracks tabs owned by a single task session and their origin (`"ai"` vs `"user"`). */
export class TabOwnershipTracker {
  private origins = new Map<number, TabOrigin>();

  /** Records a tab in this session. Never promotes an existing `"user"` tab to `"ai"`. */
  adopt(tabId: number, origin: TabOrigin): void {
    const existing = this.origins.get(tabId);
    if (existing === "user" && origin === "ai") return;
    this.origins.set(tabId, origin);
  }

  /** Marks a tab as user-assigned (e.g. dragged into the session group). */
  assignFromUser(tabId: number): void {
    this.origins.set(tabId, "user");
  }

  /** Removes a tab from the session (e.g. dragged out of the group or closed). */
  remove(tabId: number): boolean {
    return this.origins.delete(tabId);
  }

  has(tabId: number): boolean {
    return this.origins.has(tabId);
  }

  originOf(tabId: number): TabOrigin | undefined {
    return this.origins.get(tabId);
  }

  /** Only AI-origin tabs may ever be closed by `tab close` or session cleanup. */
  canClose(tabId: number): boolean {
    return this.origins.get(tabId) === "ai";
  }

  get size(): number {
    return this.origins.size;
  }

  tabIds(): number[] {
    return [...this.origins.keys()];
  }

  aiTabIds(): number[] {
    return [...this.origins.entries()]
      .filter(([, origin]) => origin === "ai")
      .map(([tabId]) => tabId);
  }

  userTabIds(): number[] {
    return [...this.origins.entries()]
      .filter(([, origin]) => origin === "user")
      .map(([tabId]) => tabId);
  }

  entries(): Array<{ tabId: number; origin: TabOrigin }> {
    return [...this.origins.entries()].map(([tabId, origin]) => ({
      tabId,
      origin,
    }));
  }

  /** Partitions tracked tabs for safe cleanup; `"user"` tabs are never placed in `closeIds`. */
  partitionForCleanup(action: SessionCleanupAction): CleanupPartition {
    const closeIds: number[] = [];
    const ungroupIds: number[] = [];
    const keepIds: number[] = [];
    for (const [tabId, origin] of this.origins) {
      if (action === "keep") {
        keepIds.push(tabId);
      } else if (action === "ungroup-only") {
        ungroupIds.push(tabId);
      } else if (origin === "ai") {
        closeIds.push(tabId);
      } else {
        ungroupIds.push(tabId);
      }
    }
    return { closeIds, ungroupIds, keepIds };
  }
}

export type TaskSession = SessionInfo & {
  /** The tab commands act on */
  current: number | null;
  /** A tab the user dragged into the session's group, taken at the start of the session's next call */
  pending: number | null;
  /** Tabs the session uses and their ownership origin */
  ownership: TabOwnershipTracker;
  createdAt: number;
  lastCall: number;
  /** Tabs pages opened during the running step, noted on its line */
  openedTabs: { tabId: number; url: string }[];
  /** Browser (`BrowserSummary.instanceId` or slot `id`) where new tabs open */
  browser: string | null;
  /** Explicit binding via `instance use` / `browser use` or `session.instanceId` */
  browserChosen: boolean;
  /** How this session's target instance was resolved */
  instanceSource?: InstanceResolutionSource;
  /** Last browser instance ID announced in this session's response header (avoids single-browser spam) */
  announcedInstanceId: string | null;
};

export function createTaskSession(
  info: SessionInfo,
  now = Date.now(),
): TaskSession {
  return {
    ...info,
    mode: info.mode ?? (info.kind === "api" ? "native" : "auto"),
    current: null,
    pending: null,
    ownership: new TabOwnershipTracker(),
    createdAt: now,
    lastCall: now,
    openedTabs: [],
    browser: info.instanceId ?? null,
    browserChosen: !!info.instanceId,
    instanceSource: info.instanceId ? "explicit" : undefined,
    announcedInstanceId: null,
  };
}

export type ResolvedSessionInstance = {
  instanceId?: string;
  instanceLabel?: string;
  instanceSource?: InstanceResolutionSource;
};

export function toSessionSummary(
  session: TaskSession,
  now = Date.now(),
  resolved?: string | ResolvedSessionInstance,
): SessionSummary {
  const resolvedObj: ResolvedSessionInstance =
    typeof resolved === "string" ? { instanceId: resolved } : (resolved ?? {});
  const instanceId = resolvedObj.instanceId ?? session.instanceId;
  const instanceLabel = resolvedObj.instanceLabel;
  const instanceSource = resolvedObj.instanceSource ?? session.instanceSource;
  return {
    id: session.id,
    name: session.group.name,
    kind: session.kind,
    mode: session.mode ?? (session.kind === "api" ? "native" : "auto"),
    persistent: session.persistent,
    ...(instanceId ? { instanceId } : {}),
    ...(instanceLabel ? { instanceLabel } : {}),
    ...(instanceSource ? { instanceSource } : {}),
    ...(session.windowId !== undefined ? { windowId: session.windowId } : {}),
    ...(session.isolation ? { isolation: session.isolation } : {}),
    ...(session.groupColor ? { groupColor: session.groupColor } : {}),
    currentTabId: session.current,
    tabs: session.ownership.entries(),
    lastCallAt: session.lastCall,
    createdAt: session.createdAt,
    idleMs: Math.max(0, now - session.lastCall),
  };
}
