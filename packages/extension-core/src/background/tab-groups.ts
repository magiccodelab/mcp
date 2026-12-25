import { type Browser, browser } from "wxt/browser";

import type { SessionGroupInfo, TabOrigin } from "@browsermcp/protocol";

import {
  type SessionGroupRecord,
  type SessionGroups,
  sessionGroupsItem,
} from "../storage";
import { TAB_GROUP_COLORS, type TabGroupColor } from "../types";

/** `tabGroups.TAB_GROUP_ID_NONE` */
const NO_GROUP = -1;

let queue: Promise<unknown> = Promise.resolve();
/** Tabs whose `autoDiscardable` was set to `false` by this extension so they can be restored to `true` when released/cleaned up */
const autoDiscardableProtectedTabs = new Set<number>();

/** The group, or `null` when it's gone or the browser has no tab groups (Android Chromium browsers) */
function getGroup(groupId: number): Promise<Browser.tabGroups.TabGroup | null> {
  if (!browser.tabGroups) {
    return Promise.resolve(null);
  }
  return browser.tabGroups.get(groupId).catch(() => null);
}

/** Queries existing Chrome tab groups when supported (gracefully returns `[]` on Android/legacy mocks) */
async function queryGroups(
  query: Browser.tabGroups.QueryInfo,
): Promise<Browser.tabGroups.TabGroup[]> {
  if (typeof browser.tabGroups?.query !== "function") {
    return [];
  }
  return browser.tabGroups.query(query).catch(() => []);
}

/**
 * Best-effort protection against Chrome/Edge Memory Saver discarding a managed background tab.
 * Tracks tabs changed to `autoDiscardable: false` by this extension so `restoreTabAutoDiscardable()` can re-enable discarding once released.
 * Fails silently on browsers or test mocks that do not support `autoDiscardable`.
 */
export async function protectTabAutoDiscardable(
  tabId: number,
  autoDiscardable = false,
): Promise<Browser.tabs.Tab | null> {
  try {
    const existing = await browser.tabs.get(tabId).catch(() => null);
    if (!autoDiscardable) {
      // Only track tabs that weren't already explicitly pinned non-discardable by another actor
      if (!existing || existing.autoDiscardable !== false) {
        autoDiscardableProtectedTabs.add(tabId);
      }
    } else {
      autoDiscardableProtectedTabs.delete(tabId);
    }
    if (existing && existing.autoDiscardable === autoDiscardable) {
      return existing;
    }
    return (await browser.tabs.update(tabId, { autoDiscardable })) ?? null;
  } catch {
    return null;
  }
}

/**
 * Restores `autoDiscardable: true` on a tab that this extension previously protected with `autoDiscardable: false`,
 * preventing Chrome Memory Saver / Edge Sleeping Tabs from leaking memory indefinitely across long sessions.
 */
export async function restoreTabAutoDiscardable(
  tabId: number,
  options: { force?: boolean } = {},
): Promise<void> {
  const wasProtected = autoDiscardableProtectedTabs.delete(tabId);
  if (!wasProtected && !options.force) {
    return;
  }
  try {
    const existing = await browser.tabs.get(tabId).catch(() => null);
    if (!existing || existing.autoDiscardable === true) {
      return;
    }
    await browser.tabs.update(tabId, { autoDiscardable: true });
  } catch {
    // Ignore closed tabs or browsers without `autoDiscardable`
  }
}

/** Drops in-memory `autoDiscardable` protection tracking when a tab closes or is replaced */
export function clearAutoDiscardableTracking(tabId: number): void {
  autoDiscardableProtectedTabs.delete(tabId);
}

/** Migrates `autoDiscardable` protection tracking across `chrome.tabs.onReplaced` */
export function replaceAutoDiscardableTracking(
  addedTabId: number,
  removedTabId: number,
): void {
  if (autoDiscardableProtectedTabs.delete(removedTabId)) {
    autoDiscardableProtectedTabs.add(addedTabId);
  }
}

/**
 * Runs `update` on the session groups and saves them only when the state actually changed, one update at a time. Group changes the extension makes itself run inside it, so the `tabs.onUpdated` they cause (handled with this too) find the groups already saved and aren't mistaken for the user dragging a tab
 */
export function withSessionGroups<T>(
  update: (groups: SessionGroups) => Promise<T> | T,
): Promise<T> {
  const run = async () => {
    const raw = await sessionGroupsItem.getValue();
    const before = JSON.stringify(raw);
    const groups = structuredClone(raw);
    const result = await update(groups);
    if (JSON.stringify(groups) !== before) {
      await sessionGroupsItem.setValue(groups);
    }
    return result;
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

/**
 * A color for a new session's group: the first of Chrome's 9 colors no other active session has, or one picked deterministically from its ID once all 9 are taken
 */
export function pickColor(
  sessions: Record<string, SessionGroupRecord>,
  sessionId: string,
): TabGroupColor {
  const used = new Set(
    Object.entries(sessions)
      .filter(([id]) => id !== sessionId)
      .map(([, session]) => session.color),
  );
  const free = TAB_GROUP_COLORS.find((color) => !used.has(color));
  if (free) {
    return free;
  }
  let hash = 0;
  for (const char of sessionId) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return TAB_GROUP_COLORS[hash % TAB_GROUP_COLORS.length];
}

/** The session whose group this is, if any */
export function getSessionIdForGroup(
  groups: SessionGroups,
  groupId: number | undefined,
): string | null {
  if (groupId === undefined || groupId === NO_GROUP) {
    return null;
  }
  const entry = Object.entries(groups.sessions).find(([, session]) =>
    session.groupIds.includes(groupId),
  );
  return entry?.[0] ?? null;
}

function isTabGroupColor(value: string | undefined): value is TabGroupColor {
  return (
    value !== undefined &&
    (TAB_GROUP_COLORS as readonly string[]).includes(value)
  );
}

function ensureSession(
  groups: SessionGroups,
  session: SessionGroupInfo,
  preferredColor?: string,
): SessionGroupRecord {
  const existing = groups.sessions[session.id];
  if (existing) {
    existing.name = session.name;
    if (session.clientName !== undefined) {
      existing.clientName = session.clientName;
    }
    return existing;
  }
  const created: SessionGroupRecord = {
    name: session.name,
    ...(session.clientName !== undefined && { clientName: session.clientName }),
    color: isTabGroupColor(preferredColor)
      ? preferredColor
      : pickColor(groups.sessions, session.id),
    groupIds: [],
  };
  groups.sessions[session.id] = created;
  return created;
}

/** Drops session records that have neither groups nor assigned tabs, freeing their colors */
export function pruneEmptySessions(groups: SessionGroups): void {
  const activeSessionIds = new Set(Object.values(groups.tabSessions));
  for (const [sessionId, session] of Object.entries(groups.sessions)) {
    if (session.groupIds.length === 0 && !activeSessionIds.has(sessionId)) {
      delete groups.sessions[sessionId];
    }
  }
}

/**
 * The session's group in this window, dropping groups that no longer exist.
 * When no tracked group ID exists in `windowId` (e.g. after browser restart or extension reload, upstream #235), reuses an existing Chrome tab group in the same window with the exact same title rather than creating a duplicate group.
 */
async function findGroupInWindow(
  groups: SessionGroups,
  sessionId: string,
  session: SessionGroupRecord,
  windowId: number,
): Promise<number | undefined> {
  let found: number | undefined;
  for (const groupId of session.groupIds) {
    const group = await getGroup(groupId);
    if (!group) {
      session.groupIds = session.groupIds.filter((id) => id !== groupId);
    } else if (group.windowId === windowId) {
      found = groupId;
    }
  }
  if (found !== undefined) {
    return found;
  }
  // Reuse an existing same-title group in this window if unclaimed by another session (fixes duplicate groups after reload/restart)
  const existingGroups = await queryGroups({ windowId, title: session.name });
  for (const candidate of existingGroups) {
    if (candidate.title !== session.name) {
      continue;
    }
    const owner = getSessionIdForGroup(groups, candidate.id);
    if (owner === null || owner === sessionId) {
      if (!session.groupIds.includes(candidate.id)) {
        session.groupIds.push(candidate.id);
      }
      if (isTabGroupColor(candidate.color)) {
        session.color = candidate.color;
      }
      return candidate.id;
    }
  }
  return undefined;
}

/**
 * Creates a new background tab for an AI task session, protects it from automatic discarding, marks it `"ai"` BEFORE grouping so listeners never misclassify it, and places it in the session's group
 */
export function createSessionTab(
  url: string,
  session: SessionGroupInfo,
  options?: { groupColor?: string },
): Promise<number> {
  return withSessionGroups(async (groups) => {
    const tabId = await openAgentTabInGroups(url, session.id, groups);
    // Mark AI origin and session assignment before grouping so onUpdated never treats it as user-dragged
    groups.tabOrigins[tabId] = "ai";
    groups.tabSessions[tabId] = session.id;
    await protectTabAutoDiscardable(tabId, false);
    const tab = await browser.tabs.get(tabId);
    await updateGroup(groups, tab, session, options?.groupColor).catch(
      (error: unknown) => {
        console.warn("Couldn't group a new tab", error);
      },
    );
    return tabId;
  });
}

/**
 * Assigns the tab to the session and puts it in the session's group in its window (creating the group, named after the session in its color), or takes it out of any session's group with `session: null`. Respects explicit `origin` (`"user"` when attaching an existing tab) and NEVER overwrites an existing `"user"` origin with `"ai"`. Protects managed tabs with `autoDiscardable: false`. Pinned tabs are only assigned: grouping a tab unpins it. Never attaches the debugger
 */
export function groupTab(
  tabId: number,
  session: SessionGroupInfo | null,
  origin?: TabOrigin,
): Promise<void> {
  return withSessionGroups(async (groups) => {
    const tab = await browser.tabs.get(tabId);
    const previousSessionId = groups.tabSessions[tabId];
    if (session) {
      groups.tabSessions[tabId] = session.id;
      const existingOrigin = groups.tabOrigins[tabId];
      if (existingOrigin === "user") {
        // Never promote a user-owned tab to "ai"
        groups.tabOrigins[tabId] = "user";
      } else {
        groups.tabOrigins[tabId] = origin ?? existingOrigin ?? "user";
      }
      await protectTabAutoDiscardable(tabId, false);
    } else {
      delete groups.tabSessions[tabId];
      delete groups.tabOrigins[tabId];
      await restoreTabAutoDiscardable(tabId);
    }
    await updateGroup(groups, tab, session).catch((error: unknown) => {
      console.warn("Couldn't group a tab", error);
    });
    if (!session) {
      if (previousSessionId && groups.sessions[previousSessionId]) {
        const previous = groups.sessions[previousSessionId];
        const existing = await Promise.all(
          previous.groupIds.map(async (id) =>
            (await getGroup(id)) ? id : null,
          ),
        );
        previous.groupIds = existing.filter((id) => id !== null);
      }
      pruneEmptySessions(groups);
    }
  });
}

/**
 * Closes an AI-opened tab safely: verifies `origin === "ai"`, clears session tracking, ungroups the tab BEFORE calling `tabs.remove()` to avoid Chrome Saved Tab Groups ghost-group bugs, and prunes empty sessions.
 */
export function closeAiTab(tabId: number): Promise<void> {
  return withSessionGroups(async (groups) => {
    if (groups.tabOrigins[tabId] !== "ai") {
      throw new Error(
        `Agents can't close tab ${tabId}: only AI-opened tabs can be closed`,
      );
    }
    delete groups.tabSessions[tabId];
    delete groups.tabOrigins[tabId];

    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (tab && tab.groupId !== undefined && tab.groupId !== NO_GROUP) {
      await browser.tabs.ungroup(tabId).catch(() => {});
    }
    await browser.tabs.remove(tabId);
    pruneEmptySessions(groups);
  });
}

async function updateGroup(
  groups: SessionGroups,
  tab: Browser.tabs.Tab,
  session: SessionGroupInfo | null,
  preferredColor?: string,
): Promise<void> {
  const tabId = tab.id!;
  if (!session) {
    if (getSessionIdForGroup(groups, tab.groupId)) {
      await browser.tabs.ungroup(tabId);
    }
    return;
  }
  const entry = ensureSession(groups, session, preferredColor);
  if (tab.pinned || !browser.tabGroups) {
    return;
  }
  const groupId = await findGroupInWindow(
    groups,
    session.id,
    entry,
    tab.windowId,
  );
  if (groupId !== undefined) {
    if (tab.groupId !== groupId) {
      await browser.tabs.group({ tabIds: [tabId], groupId });
    }
    return;
  }
  const newGroupId = await browser.tabs.group({
    tabIds: [tabId],
    createProperties: { windowId: tab.windowId },
  });
  entry.groupIds.push(newGroupId);
  await browser.tabGroups.update(newGroupId, {
    title: entry.name,
    color: entry.color,
  });
}

/**
 * After a tab's group or pinned state changed: the session it's now assigned to, when that changed because the user dragged it into or out of a session's group (`tabAssigned`), else `undefined`. Dragging into a session marks `origin = "user"`; dragging out clears any AI origin so re-dragging it in later marks it `"user"`. Pinning keeps a tab's session, though it leaves the group
 */
export function updateTabAssignment(
  tabId: number,
): Promise<{ tabId: number; sessionId: string | null } | undefined> {
  return withSessionGroups(async (groups) => {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) {
      return undefined;
    }
    const current = groups.tabSessions[tabId] ?? null;
    let next = getSessionIdForGroup(groups, tab.groupId);
    if (!next && tab.pinned && tab.groupId === NO_GROUP) {
      next = current;
    }
    if (next === current) {
      return undefined;
    }
    if (next) {
      groups.tabSessions[tabId] = next;
      groups.tabOrigins[tabId] = "user";
    } else {
      delete groups.tabSessions[tabId];
      delete groups.tabOrigins[tabId];
      pruneEmptySessions(groups);
    }
    return { tabId, sessionId: next };
  });
}

/** Updates stored session/origin ownership when Chrome replaces a tab ID (e.g. prerender swap, `tabs.onReplaced`) */
export function replaceTrackedTab(
  addedTabId: number,
  removedTabId: number,
): Promise<void> {
  replaceAutoDiscardableTracking(addedTabId, removedTabId);
  return withSessionGroups((groups) => {
    const sessionId = groups.tabSessions[removedTabId];
    const origin = groups.tabOrigins[removedTabId];
    if (sessionId !== undefined) {
      delete groups.tabSessions[removedTabId];
      groups.tabSessions[addedTabId] = sessionId;
    }
    if (origin !== undefined) {
      delete groups.tabOrigins[removedTabId];
      groups.tabOrigins[addedTabId] = origin;
    }
  });
}

export async function forgetTab(tabId: number): Promise<void> {
  clearAutoDiscardableTracking(tabId);
  // Fast-path skip before queuing onto the global write lock when the closed tab is unrelated
  const current = await sessionGroupsItem.getValue();
  if (!(tabId in current.tabSessions) && !(tabId in current.tabOrigins)) {
    return;
  }
  await withSessionGroups((groups) => {
    delete groups.tabSessions[tabId];
    delete groups.tabOrigins[tabId];
    pruneEmptySessions(groups);
  });
}

export async function forgetGroup(groupId: number): Promise<void> {
  const current = await sessionGroupsItem.getValue();
  const hasGroup = Object.values(current.sessions).some((session) =>
    session.groupIds.includes(groupId),
  );
  if (!hasGroup) {
    return;
  }
  await withSessionGroups((groups) => {
    for (const session of Object.values(groups.sessions)) {
      session.groupIds = session.groupIds.filter((id) => id !== groupId);
    }
    pruneEmptySessions(groups);
  });
}

/**
 * When the background starts: drops groups and tabs that are gone, rebinds existing same-title groups if their group IDs changed across restart/reload (upstream #235), and assigns tabs found in a session's group, defaulting any unrecorded origin inside a session group safely to `"user"`
 */
export function reconcileSessionGroups(): Promise<void> {
  return withSessionGroups(async (groups) => {
    const [tabs, allChromeGroups] = await Promise.all([
      browser.tabs.query({}),
      queryGroups({}),
    ]);
    const tabIds = new Set(tabs.map((tab) => tab.id));
    for (const [sessionId, session] of Object.entries(groups.sessions)) {
      const existing = await Promise.all(
        session.groupIds.map(async (id) => ((await getGroup(id)) ? id : null)),
      );
      session.groupIds = existing.filter((id) => id !== null);
      if (session.groupIds.length === 0 && allChromeGroups.length > 0) {
        for (const candidate of allChromeGroups) {
          if (candidate.title !== session.name) {
            continue;
          }
          const owner = getSessionIdForGroup(groups, candidate.id);
          if (owner === null || owner === sessionId) {
            session.groupIds.push(candidate.id);
          }
        }
      }
    }
    for (const tabId of Object.keys(groups.tabSessions)) {
      if (!tabIds.has(Number(tabId))) {
        delete groups.tabSessions[Number(tabId)];
      }
    }
    for (const tabId of Object.keys(groups.tabOrigins)) {
      if (!tabIds.has(Number(tabId))) {
        delete groups.tabOrigins[Number(tabId)];
      }
    }
    for (const tab of tabs) {
      if (tab.id === undefined) {
        continue;
      }
      const sessionId = getSessionIdForGroup(groups, tab.groupId);
      if (sessionId) {
        groups.tabSessions[tab.id] = sessionId;
        if (groups.tabOrigins[tab.id] !== "ai") {
          groups.tabOrigins[tab.id] = "user";
        }
      } else if (!tab.pinned) {
        delete groups.tabSessions[tab.id];
        delete groups.tabOrigins[tab.id];
      }
    }
    pruneEmptySessions(groups);
  });
}

/**
 * Opens an agent's new tab in the background (never active, and no window is focused) in the window that has the session's group (never an incognito one), else the user's last focused normal window. Marks the new tab `"ai"` and protects it from automatic discarding before returning
 */
export async function openAgentTab(
  url: string,
  sessionId: string,
): Promise<number> {
  return withSessionGroups(async (groups) => {
    const tabId = await openAgentTabInGroups(url, sessionId, groups);
    groups.tabOrigins[tabId] = "ai";
    await protectTabAutoDiscardable(tabId, false);
    return tabId;
  });
}

async function openAgentTabInGroups(
  url: string,
  sessionId: string,
  groups: SessionGroups,
): Promise<number> {
  let windowId: number | undefined;
  for (const groupId of groups.sessions[sessionId]?.groupIds ?? []) {
    const group = await getGroup(groupId);
    if (!group) {
      continue;
    }
    // A group in an incognito window (the user dragged one of its tabs in) isn't where new tabs go: they'd open logged out
    const window = await browser.windows.get(group.windowId).catch(() => null);
    if (window && !window.incognito) {
      windowId = group.windowId;
      break;
    }
  }
  if (windowId === undefined) {
    const [windows, lastFocused] = await Promise.all([
      browser.windows.getAll({ windowTypes: ["normal"] }).catch(() => []),
      browser.windows
        .getLastFocused({ windowTypes: ["normal"] })
        .catch(() => null),
    ]);
    windowId =
      lastFocused && !lastFocused.incognito
        ? lastFocused.id
        : windows.find((window) => !window.incognito)?.id;
  }
  if (windowId === undefined) {
    // Android Chromium browsers may not list their window, but their tabs say which it is
    const tabs = await browser.tabs.query({ windowType: "normal" });
    windowId = tabs.find((tab) => !tab.incognito)?.windowId;
  }
  if (windowId === undefined) {
    // Use `state: "normal"` with `focused: false` — never `"minimized"`, which stalls Chrome's compositor and causes black/timed-out screenshots
    const window = await browser.windows.create({
      url,
      focused: false,
      state: "normal",
      type: "normal",
    });
    const tabId = window?.tabs?.[0]?.id;
    if (tabId === undefined) {
      throw new Error("Couldn't open a tab");
    }
    return tabId;
  }
  const tab = await browser.tabs.create({ url, windowId, active: false });
  if (tab.id === undefined) {
    throw new Error("Couldn't open a tab");
  }
  return tab.id;
}
