import { browser } from "wxt/browser";

import {
  type CleanupPolicy,
  type CleanupReason,
  DEFAULT_CLEANUP_ACTION,
  DEFAULT_IDLE_TIMEOUT_MINUTES,
  type SessionCleanupAction,
} from "@browsermcp/protocol";

import {
  sessionCleanupActionItem,
  sessionGroupsItem,
  sessionIdleTimeoutMinutesItem,
} from "../storage";
import {
  isValidIdleTimeoutMinutes,
  isValidSessionCleanupAction,
  validateCleanupPolicy,
} from "../types";
import {
  pruneEmptySessions,
  restoreTabAutoDiscardable,
  withSessionGroups,
} from "./tab-groups";

const NO_GROUP = -1;
/** Per-tab timeout for detaching debugger / disarming native ops outside the session-groups lock */
const DEFAULT_DETACH_TAB_TIMEOUT_MS = 6_000;

export type CleanupSessionParams = {
  sessionId: string;
  reason: CleanupReason;
  action?: SessionCleanupAction;
};

export type CleanupSessionResult = {
  closedTabIds: number[];
  ungroupedTabIds: number[];
};

export async function getCleanupPolicy(): Promise<CleanupPolicy> {
  const [storedAction, storedTimeout] = await Promise.all([
    sessionCleanupActionItem.getValue(),
    sessionIdleTimeoutMinutesItem.getValue(),
  ]);
  return {
    onSessionEnd: isValidSessionCleanupAction(storedAction)
      ? storedAction
      : DEFAULT_CLEANUP_ACTION,
    idleTimeoutMinutes: isValidIdleTimeoutMinutes(storedTimeout)
      ? storedTimeout
      : DEFAULT_IDLE_TIMEOUT_MINUTES,
  };
}

export async function setCleanupPolicy(
  policy: CleanupPolicy,
): Promise<CleanupPolicy> {
  const validated = validateCleanupPolicy(policy);
  await Promise.all([
    sessionCleanupActionItem.setValue(validated.onSessionEnd),
    sessionIdleTimeoutMinutesItem.setValue(validated.idleTimeoutMinutes),
  ]);
  return validated;
}

function withCleanupTimeout<T>(
  promise: Promise<T>,
  ms: number,
  fallback: T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Cleans up a task session's tabs according to the requested or configured policy.
 *
 * IMMUTABLE SAFETY INVARIANT:
 * - Only tabs with `tabOrigins[tabId] === "ai"` may ever be closed (`tabs.remove`).
 * - Any tab with `tabOrigins[tabId] !== "ai"` (`"user"` or unknown) MUST ONLY have its debugger detached and be ungrouped (`tabs.ungroup`), NEVER closed.
 *
 * LOCK & RE-ENTRANCY SAFETY:
 * - `detachTab` runs OUTSIDE `withSessionGroups` with a per-tab timeout so slow/blocked tabs never stall all tab event handlers.
 * - If `detachTab` explicitly returns `false` (Chrome refused to detach because of another extension's frame), the tab is skipped for `ungroup`/`remove` to avoid TabStripModel / InfoBar / DevTools re-entrancy hangs.
 * - Retained tabs have `autoDiscardable` restored to `true` so Memory Saver / Sleeping Tabs can reclaim them later.
 */
export async function cleanupSession(
  params: CleanupSessionParams,
  {
    detachTab,
    detachTimeoutMs = DEFAULT_DETACH_TAB_TIMEOUT_MS,
  }: {
    detachTab: (tabId: number) => Promise<boolean | void>;
    detachTimeoutMs?: number;
  },
): Promise<CleanupSessionResult> {
  const policy = await getCleanupPolicy();
  const action = params.action ?? policy.onSessionEnd;
  if (!isValidSessionCleanupAction(action)) {
    throw new Error(`Invalid cleanup action: ${String(action)}`);
  }

  // Phase 1 (lock-free read): collect candidate tabs for this session
  const initialGroups = await sessionGroupsItem.getValue();
  const initialSession = initialGroups.sessions[params.sessionId];
  const initialGroupIdSet = new Set(initialSession?.groupIds ?? []);
  const candidateTabIds = new Set<number>();
  for (const [tabIdStr, sid] of Object.entries(initialGroups.tabSessions)) {
    if (sid === params.sessionId) {
      candidateTabIds.add(Number(tabIdStr));
    }
  }
  if (initialGroupIdSet.size > 0) {
    const allTabs = await browser.tabs.query({});
    for (const tab of allTabs) {
      if (tab.id !== undefined && initialGroupIdSet.has(tab.groupId)) {
        candidateTabIds.add(tab.id);
      }
    }
  }

  // Phase 2 (outside `withSessionGroups` lock): detach debugger & disarm native ops with per-tab timeout
  const sortedCandidates = [...candidateTabIds].sort((a, b) => a - b);
  const blockedTabIds = new Set<number>();
  await Promise.all(
    sortedCandidates.map(async (tabId) => {
      const outcome = await withCleanupTimeout(
        Promise.resolve().then(() => detachTab(tabId)),
        detachTimeoutMs,
        false as boolean | void,
      );
      if (outcome === false) {
        blockedTabIds.add(tabId);
      }
    }),
  );

  // Phase 3 (short lock): apply group/close/metadata changes & restore autoDiscardable on retained tabs
  return withSessionGroups(async (groups) => {
    const session = groups.sessions[params.sessionId];
    const groupIdSet = new Set(session?.groupIds ?? []);

    const tabIdSet = new Set<number>(sortedCandidates);
    for (const [tabIdStr, sid] of Object.entries(groups.tabSessions)) {
      if (sid === params.sessionId) {
        tabIdSet.add(Number(tabIdStr));
      }
    }
    if (groupIdSet.size > 0) {
      const allTabs = await browser.tabs.query({});
      for (const tab of allTabs) {
        if (tab.id !== undefined && groupIdSet.has(tab.groupId)) {
          tabIdSet.add(tab.id);
        }
      }
    }

    const tabIds = [...tabIdSet].sort((a, b) => a - b);
    const closedTabIds: number[] = [];
    const ungroupedTabIds: number[] = [];

    if (action === "keep") {
      await Promise.all(
        tabIds.map((tabId) => restoreTabAutoDiscardable(tabId)),
      );
      return { closedTabIds, ungroupedTabIds };
    }

    for (const tabId of tabIds) {
      if (blockedTabIds.has(tabId)) {
        // Skip ungroup/remove while Chrome still holds an un-detached debugger session on this tab
        continue;
      }
      const origin = groups.tabOrigins[tabId];
      const tab = await browser.tabs.get(tabId).catch(() => null);

      delete groups.tabSessions[tabId];
      delete groups.tabOrigins[tabId];

      if (!tab) {
        continue;
      }

      if (action === "close-ai-tabs" && origin === "ai") {
        // Ungroup BEFORE closing to avoid Chrome Saved Tab Groups leaving ghost groups behind
        if (tab.groupId !== NO_GROUP) {
          await browser.tabs.ungroup(tabId).catch(() => {});
        }
        await browser.tabs.remove(tabId).catch(() => {});
        closedTabIds.push(tabId);
      } else {
        // Hard invariant: "ungroup-only" and any non-"ai" tab in "close-ai-tabs" are NEVER removed
        if (tab.groupId !== NO_GROUP) {
          await browser.tabs.ungroup(tabId).catch(() => {});
        }
        await restoreTabAutoDiscardable(tabId);
        ungroupedTabIds.push(tabId);
      }
    }

    if (session && browser.tabGroups) {
      const remainingGroups = await Promise.all(
        session.groupIds.map(async (groupId) =>
          (await browser.tabGroups.get(groupId).catch(() => null))
            ? groupId
            : null,
        ),
      );
      session.groupIds = remainingGroups.filter((id) => id !== null);
    }
    if (action === "ungroup-only" && blockedTabIds.size === 0) {
      delete groups.sessions[params.sessionId];
    } else {
      pruneEmptySessions(groups);
    }

    return { closedTabIds, ungroupedTabIds };
  });
}
