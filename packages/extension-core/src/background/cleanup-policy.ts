import { type Browser, browser } from "wxt/browser";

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
import { retryTransientChromeApi } from "./chrome-retry";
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

  // Phase 3 (short lock): re-verify ownership against TOCTOU races, apply group/close/metadata changes only for tabs that passed Phase 2 detach & still belong to this session
  return withSessionGroups(async (groups) => {
    const session = groups.sessions[params.sessionId];
    const groupIdSet = new Set(session?.groupIds ?? []);

    // Only act on candidates that went through Phase 2 detach AND still belong to `params.sessionId`
    // (never clobber tabs reassigned to another concurrent session or newly added tabs that haven't been detached yet).
    const eligibleTabIds: number[] = [];
    let skippedNewTabs = false;

    const liveTabsById = new Map<number, Browser.tabs.Tab>();
    const candidateTabs = await Promise.all(
      sortedCandidates.map(async (tabId) => ({
        tabId,
        tab: await browser.tabs.get(tabId).catch(() => null),
      })),
    );
    for (const { tabId, tab } of candidateTabs) {
      if (tab) {
        liveTabsById.set(tabId, tab);
      }
      if (blockedTabIds.has(tabId)) {
        continue;
      }
      const currentOwner = groups.tabSessions[tabId];
      if (currentOwner !== undefined && currentOwner !== params.sessionId) {
        // Tab was reassigned to a different concurrent session during Phase 2 -> DO NOT TOUCH
        continue;
      }
      const inSessionGroup = Boolean(
        tab && tab.groupId !== NO_GROUP && groupIdSet.has(tab.groupId),
      );
      if (currentOwner === params.sessionId || inSessionGroup) {
        eligibleTabIds.push(tabId);
      }
    }

    // Detect if a brand-new tab joined `params.sessionId` during Phase 2 so we don't delete an active session record
    for (const [tabIdStr, sid] of Object.entries(groups.tabSessions)) {
      if (sid === params.sessionId && !candidateTabIds.has(Number(tabIdStr))) {
        skippedNewTabs = true;
        break;
      }
    }

    const closedTabIds: number[] = [];
    const ungroupedTabIds: number[] = [];

    if (action === "keep") {
      await Promise.all(
        eligibleTabIds.map((tabId) => restoreTabAutoDiscardable(tabId)),
      );
      return { closedTabIds, ungroupedTabIds };
    }

    await Promise.all(
      eligibleTabIds.map(async (tabId) => {
        const origin = groups.tabOrigins[tabId];
        const tab = liveTabsById.get(tabId) ?? null;

        if (!tab) {
          delete groups.tabSessions[tabId];
          delete groups.tabOrigins[tabId];
          return;
        }

        if (action === "close-ai-tabs" && origin === "ai") {
          // Ungroup BEFORE closing to avoid Chrome Saved Tab Groups leaving ghost groups behind
          if (tab.groupId !== NO_GROUP) {
            await retryTransientChromeApi(() => browser.tabs.ungroup(tabId), {
              label: `cleanup ungroup(${tabId})`,
            }).catch(() => {});
          }
          const removed = await retryTransientChromeApi(
            () => browser.tabs.remove(tabId),
            { label: `cleanup remove(${tabId})` },
          ).then(
            () => true,
            async () => !(await browser.tabs.get(tabId).catch(() => null)),
          );
          if (removed) {
            delete groups.tabSessions[tabId];
            delete groups.tabOrigins[tabId];
            closedTabIds.push(tabId);
          }
          return;
        }

        // Hard invariant: "ungroup-only" and any non-"ai" tab in "close-ai-tabs" are NEVER removed
        let ungroupedOk = true;
        if (tab.groupId !== NO_GROUP) {
          ungroupedOk = await retryTransientChromeApi(
            () => browser.tabs.ungroup(tabId),
            { label: `cleanup ungroup(${tabId})` },
          ).then(
            () => true,
            () => false,
          );
        }
        if (ungroupedOk) {
          delete groups.tabSessions[tabId];
          delete groups.tabOrigins[tabId];
          await restoreTabAutoDiscardable(tabId);
          ungroupedTabIds.push(tabId);
        }
      }),
    );

    closedTabIds.sort((a, b) => a - b);
    ungroupedTabIds.sort((a, b) => a - b);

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
    if (
      action === "ungroup-only" &&
      blockedTabIds.size === 0 &&
      !skippedNewTabs
    ) {
      delete groups.sessions[params.sessionId];
    } else {
      pruneEmptySessions(groups);
    }

    return { closedTabIds, ungroupedTabIds };
  });
}
