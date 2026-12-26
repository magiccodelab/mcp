import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import { sessionGroupsItem } from "../storage";
import { TAB_GROUP_COLORS } from "../types";
import { type FakeChrome, installFakeChrome } from "./fake-chrome.test-helper";
import {
  closeAiTab,
  createSessionTab,
  forgetGroup,
  forgetTab,
  groupTab,
  pickColor,
  reconcileSessionGroups,
  replaceTrackedTab,
  updateTabAssignment,
} from "./tab-groups";

describe("task-session tab groups & origin tracking", () => {
  let chrome: FakeChrome;

  beforeEach(() => {
    fakeBrowser.reset();
    chrome = installFakeChrome();
  });

  it("isolates 5+ concurrent task sessions with distinct colors and reuses freed colors", async () => {
    chrome.addTab({ id: 1, active: true });
    const createdTabIds: number[] = [];
    for (let i = 1; i <= 7; i++) {
      const tabId = await createSessionTab(`https://s${i}.example/`, {
        id: `task-${i}`,
        name: `task-${i}`,
        clientName: `agent-${i}`,
      });
      createdTabIds.push(tabId);
    }

    const groups = await sessionGroupsItem.getValue();
    expect(Object.keys(groups.sessions)).toHaveLength(7);
    const colors = Object.values(groups.sessions).map((s) => s.color);
    expect(new Set(colors).size).toBe(7);

    // Every created tab is marked "ai" and placed in its own session group
    expect(chrome.groups.size).toBe(7);
    for (let i = 0; i < 7; i++) {
      const tabId = createdTabIds[i];
      const sessionId = `task-${i + 1}`;
      expect(groups.tabSessions[tabId]).toBe(sessionId);
      expect(groups.tabOrigins[tabId]).toBe("ai");
      const group = chrome.groups.get(chrome.tabs.get(tabId)!.groupId)!;
      expect(group.title).toBe(sessionId);
    }

    // Remove task-1 (blue) and create task-8 -> reuses blue before collisions occur
    await groupTab(createdTabIds[0], null);
    const nextTabId = await createSessionTab("https://s8.example/", {
      id: "task-8",
      name: "task-8",
    });
    const nextGroups = await sessionGroupsItem.getValue();
    expect(nextGroups.sessions["task-8"].color).toBe(TAB_GROUP_COLORS[0]);
    expect(nextGroups.tabOrigins[nextTabId]).toBe("ai");
  });

  it("falls back deterministically when all 9 colors are simultaneously in use", async () => {
    chrome.addTab({ id: 1 });
    for (let i = 1; i <= 10; i++) {
      await createSessionTab(`https://s${i}.example/`, {
        id: `task-${i}`,
        name: `task-${i}`,
      });
    }
    const groups = await sessionGroupsItem.getValue();
    expect(Object.keys(groups.sessions)).toHaveLength(10);
    expect(TAB_GROUP_COLORS).toContain(groups.sessions["task-10"].color);
    expect(pickColor(groups.sessions, "task-11")).toBe(
      pickColor(groups.sessions, "task-11"),
    );
  });

  it("marks createSessionTab as ai before grouping so tabs.onUpdated never emits tabAssigned", async () => {
    chrome.addTab({ id: 1 });
    const assignments: unknown[] = [];
    const pendingListeners: Promise<void>[] = [];
    fakeBrowser.tabs.onUpdated.addListener((tabId, changeInfo) => {
      if ("groupId" in changeInfo) {
        // Real Chrome fires onUpdated without blocking tabs.group; queue after withSessionGroups
        pendingListeners.push(
          updateTabAssignment(tabId).then((res) => {
            if (res) {
              assignments.push(res);
            }
          }),
        );
      }
    });

    const tabId = await createSessionTab("https://ai.example/", {
      id: "task-1",
      name: "task-1",
    });
    await Promise.all(pendingListeners);
    expect(assignments).toEqual([]);
    const state = await sessionGroupsItem.getValue();
    expect(state.tabOrigins[tabId]).toBe("ai");
  });

  it("respects explicit origin in groupTab and never overwrites user origin with ai", async () => {
    chrome.addTab({ id: 10 });
    chrome.addTab({ id: 11 });
    chrome.addTab({ id: 12 });
    const session = { id: "task-1", name: "task-1" };

    // Existing tab attached via tab select -> explicit "user"
    await groupTab(10, session, "user");
    // Attempted promotion to "ai" MUST NOT overwrite "user"
    await groupTab(10, session, "ai");

    // Omitting origin on an unrecorded tab safely defaults to "user"
    await groupTab(11, session);

    // Explicit "ai" on a fresh tab (e.g. child opened by an AI tab) sets "ai"
    await groupTab(12, session, "ai");

    const state = await sessionGroupsItem.getValue();
    expect(state.tabOrigins[10]).toBe("user");
    expect(state.tabOrigins[11]).toBe("user");
    expect(state.tabOrigins[12]).toBe("ai");
  });

  it("tracks drag-in as user and clears AI origin when dragged out and dragged back in", async () => {
    chrome.addTab({ id: 1 });
    const aiTabId = await createSessionTab("https://ai.example/", {
      id: "task-1",
      name: "task-1",
    });
    const groupId = chrome.tabs.get(aiTabId)!.groupId;

    // User drags tab 1 into task-1's group
    await chrome.dragTab(1, groupId);
    expect(await updateTabAssignment(1)).toEqual({
      tabId: 1,
      sessionId: "task-1",
    });
    expect((await sessionGroupsItem.getValue()).tabOrigins[1]).toBe("user");

    // User drags AI tab out of the group -> clears its AI origin
    await chrome.dragTab(aiTabId, -1);
    expect(await updateTabAssignment(aiTabId)).toEqual({
      tabId: aiTabId,
      sessionId: null,
    });
    let groups = await sessionGroupsItem.getValue();
    expect(groups.tabSessions[aiTabId]).toBeUndefined();
    expect(groups.tabOrigins[aiTabId]).toBeUndefined();

    // User drags that same tab back into task-1 -> now it is "user"!
    await chrome.dragTab(aiTabId, groupId);
    expect(await updateTabAssignment(aiTabId)).toEqual({
      tabId: aiTabId,
      sessionId: "task-1",
    });
    groups = await sessionGroupsItem.getValue();
    expect(groups.tabOrigins[aiTabId]).toBe("user");
  });

  it("reconciles groups on SW restart, keeping ai origin and defaulting unrecorded tabs in group to user", async () => {
    const aiTabId = await createSessionTab("https://ai.example/", {
      id: "task-1",
      name: "task-1",
    });
    const groupId = chrome.tabs.get(aiTabId)!.groupId;
    // Simulate a user tab added to the Chrome group while the SW was asleep
    chrome.addTab({ id: 42, groupId });
    // Also simulate a stale closed tab entry in storage
    await sessionGroupsItem.setValue({
      ...(await sessionGroupsItem.getValue()),
      tabSessions: {
        ...(await sessionGroupsItem.getValue()).tabSessions,
        999: "task-1",
      },
      tabOrigins: {
        ...(await sessionGroupsItem.getValue()).tabOrigins,
        999: "ai",
      },
    });

    await reconcileSessionGroups();

    const groups = await sessionGroupsItem.getValue();
    expect(groups.tabOrigins[aiTabId]).toBe("ai");
    expect(groups.tabSessions[42]).toBe("task-1");
    expect(groups.tabOrigins[42]).toBe("user");
    expect(groups.tabSessions[999]).toBeUndefined();
    expect(groups.tabOrigins[999]).toBeUndefined();

    // Clean up remaining tab & group via forgetTab / forgetGroup
    await forgetTab(aiTabId);
    await forgetTab(42);
    await forgetGroup(groupId);
    expect((await sessionGroupsItem.getValue()).sessions).toEqual({});
  });

  it("protects created and grouped tabs with autoDiscardable: false and creates fallback window as normal (never minimized)", async () => {
    // Remove all existing normal windows so openAgentTabInGroups must create one
    chrome.windows.clear();
    const createWindowSpy = vi.spyOn(fakeBrowser.windows, "create");

    const tabId = await createSessionTab("https://bg.example/", {
      id: "task-bg",
      name: "task-bg",
    });

    expect(createWindowSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        focused: false,
        state: "normal",
        type: "normal",
      }),
    );
    expect(createWindowSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ state: "minimized" }),
    );
    expect(chrome.tabs.get(tabId)?.autoDiscardable).toBe(false);

    const existing = chrome.addTab({
      id: 77,
      windowId: chrome.tabs.get(tabId)!.windowId,
    });
    await groupTab(existing.id, { id: "task-bg", name: "task-bg" }, "user");
    expect(chrome.tabs.get(77)?.autoDiscardable).toBe(false);
  });

  it("ungroups an AI tab before removing it (avoids Chrome Saved Tab Groups bug) and reuses existing same-title groups after reload (#235)", async () => {
    chrome.addTab({ id: 1, active: true });
    // Pre-existing Chrome group from before an extension reload (untracked in storage)
    chrome.groups.set(700, {
      id: 700,
      windowId: 1,
      title: "task-1",
      color: "green",
    });
    chrome.addTab({ id: 2, windowId: 1, groupId: 700 });

    const aiTabId = await createSessionTab("https://reused.example/", {
      id: "task-1",
      name: "task-1",
    });
    // Must reuse existing group 700 instead of creating a duplicate "task-1" group
    expect(chrome.tabs.get(aiTabId)!.groupId).toBe(700);
    expect(chrome.groups.size).toBe(1);

    const order: string[] = [];
    const origUngroup = fakeBrowser.tabs.ungroup;
    const origRemove = fakeBrowser.tabs.remove;
    vi.spyOn(fakeBrowser.tabs, "ungroup").mockImplementation(async (ids) => {
      order.push(`ungroup:${String(ids)}`);
      return origUngroup(ids);
    });
    vi.spyOn(fakeBrowser.tabs, "remove").mockImplementation(async (ids) => {
      order.push(`remove:${String(ids)}`);
      return origRemove(ids);
    });

    await closeAiTab(aiTabId);
    expect(order).toEqual([`ungroup:${aiTabId}`, `remove:${aiTabId}`]);
    expect(chrome.tabs.has(aiTabId)).toBe(false);
  });

  it("migrates session & origin tracking across chrome.tabs.onReplaced", async () => {
    chrome.addTab({ id: 1 });
    const aiTabId = await createSessionTab("https://swap.example/", {
      id: "task-swap",
      name: "task-swap",
    });
    await replaceTrackedTab(999, aiTabId);
    const groups = await sessionGroupsItem.getValue();
    expect(groups.tabSessions[aiTabId]).toBeUndefined();
    expect(groups.tabOrigins[aiTabId]).toBeUndefined();
    expect(groups.tabSessions[999]).toBe("task-swap");
    expect(groups.tabOrigins[999]).toBe("ai");
  });

  it("restores autoDiscardable: true when ungrouping a tab and skips storage writes when unrelated tabs close", async () => {
    chrome.addTab({ id: 1, active: true });
    const tabId = await createSessionTab("https://restore.example/", {
      id: "task-restore",
      name: "task-restore",
    });
    expect(chrome.tabs.get(tabId)?.autoDiscardable).toBe(false);

    await groupTab(tabId, null);
    expect(chrome.tabs.get(tabId)?.autoDiscardable).toBe(true);

    const setValueSpy = vi.spyOn(sessionGroupsItem, "setValue");
    // Unrelated tab close should not write back to storage.session
    await forgetTab(99999);
    expect(setValueSpy).not.toHaveBeenCalled();
  });

  it("does not hijack arbitrary user-created Chrome tab groups that happen to share a custom session name", async () => {
    chrome.addTab({ id: 1, active: true });
    // User manually created a Chrome tab group titled "Work"
    chrome.groups.set(800, {
      id: 800,
      windowId: 1,
      title: "Work",
      color: "yellow",
    });
    chrome.addTab({ id: 2, windowId: 1, groupId: 800 });

    const aiTabId = await createSessionTab("https://ai-work.example/", {
      id: "work-session",
      name: "Work",
    });

    // Must create a dedicated new group instead of hijacking user's group 800
    expect(chrome.tabs.get(aiTabId)!.groupId).not.toBe(800);
    expect(chrome.tabs.get(2)!.groupId).toBe(800);
  });
});
