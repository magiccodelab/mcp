import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

import {
  DEFAULT_CLEANUP_ACTION,
  DEFAULT_IDLE_TIMEOUT_MINUTES,
} from "@browsermcp/protocol";

import { sessionGroupsItem } from "../storage";
import {
  cleanupSession,
  getCleanupPolicy,
  setCleanupPolicy,
} from "./cleanup-policy";
import { type FakeChrome, installFakeChrome } from "./fake-chrome.test-helper";
import { createSessionTab, groupTab } from "./tab-groups";

describe("cleanup policy & immutable user-tab safety invariant", () => {
  let chrome: FakeChrome;
  let detachedTabs: number[];
  const detachTab = vi.fn(async (tabId: number) => {
    detachedTabs.push(tabId);
    chrome.attached.delete(tabId);
  });

  beforeEach(() => {
    fakeBrowser.reset();
    chrome = installFakeChrome();
    detachedTabs = [];
    detachTab.mockClear();
  });

  it("uses defaults and validates setCleanupPolicy bounds (1..1440 or null)", async () => {
    expect(await getCleanupPolicy()).toEqual({
      onSessionEnd: DEFAULT_CLEANUP_ACTION,
      idleTimeoutMinutes: DEFAULT_IDLE_TIMEOUT_MINUTES,
    });

    await expect(
      setCleanupPolicy({ onSessionEnd: "ungroup-only", idleTimeoutMinutes: 1 }),
    ).resolves.toEqual({
      onSessionEnd: "ungroup-only",
      idleTimeoutMinutes: 1,
    });
    await expect(
      setCleanupPolicy({ onSessionEnd: "keep", idleTimeoutMinutes: 1440 }),
    ).resolves.toEqual({
      onSessionEnd: "keep",
      idleTimeoutMinutes: 1440,
    });
    await expect(
      setCleanupPolicy({
        onSessionEnd: "close-ai-tabs",
        idleTimeoutMinutes: null,
      }),
    ).resolves.toEqual({
      onSessionEnd: "close-ai-tabs",
      idleTimeoutMinutes: null,
    });

    for (const invalid of [
      { onSessionEnd: "bad" as never, idleTimeoutMinutes: 30 },
      { onSessionEnd: "close-ai-tabs" as const, idleTimeoutMinutes: 0 },
      { onSessionEnd: "close-ai-tabs" as const, idleTimeoutMinutes: -1 },
      { onSessionEnd: "close-ai-tabs" as const, idleTimeoutMinutes: 1441 },
      { onSessionEnd: "close-ai-tabs" as const, idleTimeoutMinutes: 10.5 },
      {
        onSessionEnd: "close-ai-tabs" as const,
        idleTimeoutMinutes: Number.NaN,
      },
    ]) {
      await expect(setCleanupPolicy(invalid)).rejects.toThrow(/Invalid/);
    }
  });

  describe("close-ai-tabs mode", () => {
    it("pure-AI session: detaches, closes all AI tabs, deletes session and group", async () => {
      const session = { id: "task-1", name: "task-1" };
      const ai1 = await createSessionTab("https://a.example/", session);
      const ai2 = await createSessionTab("https://b.example/", session);
      chrome.attached.add(ai1);
      chrome.attached.add(ai2);

      const res = await cleanupSession(
        { sessionId: "task-1", reason: "ended", action: "close-ai-tabs" },
        { detachTab },
      );

      expect(res).toEqual({
        closedTabIds: [ai1, ai2].sort((a, b) => a - b),
        ungroupedTabIds: [],
      });
      expect(detachedTabs.sort((a, b) => a - b)).toEqual(
        [ai1, ai2].sort((a, b) => a - b),
      );
      expect(chrome.tabs.has(ai1)).toBe(false);
      expect(chrome.tabs.has(ai2)).toBe(false);
      expect(chrome.groups.size).toBe(0);
      expect(
        (await sessionGroupsItem.getValue()).sessions["task-1"],
      ).toBeUndefined();
    });

    it("pure-user session: detaches & ungroups ALL user tabs and NEVER closes any tab", async () => {
      const session = { id: "task-1", name: "task-1" };
      chrome.addTab({ id: 1, url: "https://mail.example/" });
      chrome.addTab({ id: 2, url: "https://bank.example/" });
      await groupTab(1, session, "user");
      await groupTab(2, session, "user");
      chrome.attached.add(1);
      const removeSpy = vi.spyOn(fakeBrowser.tabs, "remove");

      const res = await cleanupSession(
        { sessionId: "task-1", reason: "idle", action: "close-ai-tabs" },
        { detachTab },
      );

      expect(res).toEqual({ closedTabIds: [], ungroupedTabIds: [1, 2] });
      expect(removeSpy).not.toHaveBeenCalled();
      expect(chrome.tabs.has(1)).toBe(true);
      expect(chrome.tabs.has(2)).toBe(true);
      expect(chrome.tabs.get(1)!.groupId).toBe(-1);
      expect(chrome.tabs.get(2)!.groupId).toBe(-1);
      expect(chrome.groups.size).toBe(0);
      expect(
        (await sessionGroupsItem.getValue()).sessions["task-1"],
      ).toBeUndefined();
    });

    it("mixed session: closes ONLY AI tabs, detaches & ungroups user/pinned/unrecorded tabs without ever closing them", async () => {
      const session = { id: "task-1", name: "task-1" };
      const aiTab = await createSessionTab("https://ai.example/", session);
      const aiChildTab = chrome.addTab({
        id: 201,
        url: "https://child-ai.example/",
      }).id;
      await groupTab(aiChildTab, session, "ai");

      const userTab = chrome.addTab({
        id: 301,
        url: "https://user.example/",
      }).id;
      await groupTab(userTab, session, "user");

      const pinnedUserTab = chrome.addTab({
        id: 302,
        url: "https://pinned.example/",
        pinned: true,
      }).id;
      await groupTab(pinnedUserTab, session, "user");

      // Unrecorded tab physically inside the Chrome group (corrupted/missing tabOrigins) MUST be treated as non-AI
      const groupId = chrome.tabs.get(aiTab)!.groupId;
      const unrecordedTab = chrome.addTab({
        id: 303,
        url: "https://unrecorded.example/",
        groupId,
      }).id;

      for (const id of [
        aiTab,
        aiChildTab,
        userTab,
        pinnedUserTab,
        unrecordedTab,
      ]) {
        chrome.attached.add(id);
      }
      const removeSpy = vi.spyOn(fakeBrowser.tabs, "remove");

      const res = await cleanupSession(
        { sessionId: "task-1", reason: "ended", action: "close-ai-tabs" },
        { detachTab },
      );

      expect(res.closedTabIds).toEqual(
        [aiTab, aiChildTab].sort((a, b) => a - b),
      );
      expect(res.ungroupedTabIds).toEqual([
        userTab,
        pinnedUserTab,
        unrecordedTab,
      ]);
      expect(removeSpy).toHaveBeenCalledTimes(2);
      expect(removeSpy).not.toHaveBeenCalledWith(userTab);
      expect(removeSpy).not.toHaveBeenCalledWith(pinnedUserTab);
      expect(removeSpy).not.toHaveBeenCalledWith(unrecordedTab);

      expect(chrome.tabs.has(aiTab)).toBe(false);
      expect(chrome.tabs.has(aiChildTab)).toBe(false);
      expect(chrome.tabs.has(userTab)).toBe(true);
      expect(chrome.tabs.has(pinnedUserTab)).toBe(true);
      expect(chrome.tabs.has(unrecordedTab)).toBe(true);
      expect(chrome.tabs.get(userTab)!.groupId).toBe(-1);
      expect(chrome.tabs.get(unrecordedTab)!.groupId).toBe(-1);
      expect(chrome.attached.size).toBe(0);
      expect(
        (await sessionGroupsItem.getValue()).sessions["task-1"],
      ).toBeUndefined();
    });
  });

  describe("ungroup-only mode", () => {
    it("detaches & ungroups ALL tabs (AI + user) without removing any tab, and deletes session", async () => {
      const session = { id: "task-1", name: "task-1" };
      const aiTab = await createSessionTab("https://ai.example/", session);
      const userTab = chrome.addTab({
        id: 50,
        url: "https://user.example/",
      }).id;
      await groupTab(userTab, session, "user");
      chrome.attached.add(aiTab);
      chrome.attached.add(userTab);
      const removeSpy = vi.spyOn(fakeBrowser.tabs, "remove");

      const res = await cleanupSession(
        { sessionId: "task-1", reason: "ended", action: "ungroup-only" },
        { detachTab },
      );

      expect(res.closedTabIds).toEqual([]);
      expect(res.ungroupedTabIds).toEqual(
        [userTab, aiTab].sort((a, b) => a - b),
      );
      expect(removeSpy).not.toHaveBeenCalled();
      expect(chrome.tabs.has(aiTab)).toBe(true);
      expect(chrome.tabs.has(userTab)).toBe(true);
      expect(chrome.tabs.get(aiTab)!.groupId).toBe(-1);
      expect(chrome.tabs.get(userTab)!.groupId).toBe(-1);
      expect(chrome.groups.size).toBe(0);
      expect(
        (await sessionGroupsItem.getValue()).sessions["task-1"],
      ).toBeUndefined();
    });

    it("works on pure-AI and pure-user sessions alike", async () => {
      const aiOnly = await createSessionTab("https://ai.example/", {
        id: "s-ai",
        name: "s-ai",
      });
      chrome.addTab({ id: 77 });
      await groupTab(77, { id: "s-user", name: "s-user" }, "user");

      expect(
        await cleanupSession(
          { sessionId: "s-ai", reason: "manual", action: "ungroup-only" },
          { detachTab },
        ),
      ).toEqual({ closedTabIds: [], ungroupedTabIds: [aiOnly] });
      expect(
        await cleanupSession(
          { sessionId: "s-user", reason: "manual", action: "ungroup-only" },
          { detachTab },
        ),
      ).toEqual({ closedTabIds: [], ungroupedTabIds: [77] });
      expect(chrome.tabs.has(aiOnly)).toBe(true);
      expect(chrome.tabs.has(77)).toBe(true);
    });
  });

  describe("keep mode", () => {
    it("detaches debugger only and leaves tabs, group, and session intact for AI, user, and mixed groups", async () => {
      const session = { id: "task-1", name: "task-1" };
      const aiTab = await createSessionTab("https://ai.example/", session);
      const userTab = chrome.addTab({
        id: 60,
        url: "https://user.example/",
      }).id;
      await groupTab(userTab, session, "user");
      chrome.attached.add(aiTab);
      chrome.attached.add(userTab);
      const removeSpy = vi.spyOn(fakeBrowser.tabs, "remove");
      const ungroupSpy = vi.spyOn(fakeBrowser.tabs, "ungroup");

      await setCleanupPolicy({
        onSessionEnd: "keep",
        idleTimeoutMinutes: null,
      });
      const res = await cleanupSession(
        { sessionId: "task-1", reason: "ended" },
        { detachTab },
      );

      expect(res).toEqual({ closedTabIds: [], ungroupedTabIds: [] });
      expect(detachedTabs.sort((a, b) => a - b)).toEqual(
        [userTab, aiTab].sort((a, b) => a - b),
      );
      expect(removeSpy).not.toHaveBeenCalled();
      expect(ungroupSpy).not.toHaveBeenCalled();
      expect(chrome.tabs.has(aiTab)).toBe(true);
      expect(chrome.tabs.has(userTab)).toBe(true);
      expect(chrome.tabs.get(aiTab)!.groupId).not.toBe(-1);
      expect(chrome.tabs.get(userTab)!.groupId).toBe(
        chrome.tabs.get(aiTab)!.groupId,
      );
      expect(
        (await sessionGroupsItem.getValue()).sessions["task-1"],
      ).toBeDefined();
    });
  });

  it("handles unknown sessions and already-closed tabs gracefully", async () => {
    expect(
      await cleanupSession(
        { sessionId: "missing", reason: "ended" },
        { detachTab },
      ),
    ).toEqual({ closedTabIds: [], ungroupedTabIds: [] });

    const aiTab = await createSessionTab("https://ai.example/", {
      id: "task-x",
      name: "task-x",
    });
    await chrome.tabs.delete(aiTab);
    expect(
      await cleanupSession(
        { sessionId: "task-x", reason: "ended" },
        { detachTab },
      ),
    ).toEqual({ closedTabIds: [], ungroupedTabIds: [] });
  });

  it("restores autoDiscardable: true on retained tabs and skips ungroup/remove for tabs whose detach is blocked", async () => {
    const session = { id: "task-safe", name: "task-safe" };
    const aiBlocked = await createSessionTab(
      "https://blocked.example/",
      session,
    );
    const userKept = chrome.addTab({ id: 88, url: "https://user.example/" }).id;
    await groupTab(userKept, session, "user");
    expect(chrome.tabs.get(aiBlocked)?.autoDiscardable).toBe(false);
    expect(chrome.tabs.get(userKept)?.autoDiscardable).toBe(false);

    const res = await cleanupSession(
      { sessionId: "task-safe", reason: "idle", action: "close-ai-tabs" },
      {
        detachTab: async (tabId) => {
          // Simulate Chrome refusing to detach `aiBlocked` because of another extension's frame
          if (tabId === aiBlocked) {
            return false;
          }
          chrome.attached.delete(tabId);
          return true;
        },
      },
    );

    // Blocked tab is neither closed nor ungrouped while its debugger session is stuck
    expect(res).toEqual({ closedTabIds: [], ungroupedTabIds: [userKept] });
    expect(chrome.tabs.has(aiBlocked)).toBe(true);
    expect(chrome.tabs.get(aiBlocked)?.groupId).not.toBe(-1);
    // Retained user tab had autoDiscardable restored to true
    expect(chrome.tabs.get(userKept)?.autoDiscardable).toBe(true);
  });

  it("restores autoDiscardable: true in keep mode as well", async () => {
    const session = { id: "task-keep", name: "task-keep" };
    const aiTab = await createSessionTab("https://keep.example/", session);
    expect(chrome.tabs.get(aiTab)?.autoDiscardable).toBe(false);

    await cleanupSession(
      { sessionId: "task-keep", reason: "idle", action: "keep" },
      { detachTab },
    );

    expect(chrome.tabs.get(aiTab)?.autoDiscardable).toBe(true);
  });

  it("prevents TOCTOU races: does not close or ungroup a tab reassigned to another session during Phase 2 detach", async () => {
    const s1 = { id: "task-1", name: "task-1" };
    const s2 = { id: "task-2", name: "task-2" };
    const tabA = await createSessionTab("https://a.example/", s1);
    const tabB = await createSessionTab("https://b.example/", s1);

    const res = await cleanupSession(
      { sessionId: "task-1", reason: "ended", action: "close-ai-tabs" },
      {
        detachTab: async (tabId) => {
          // While task-1 is detaching tabB, another concurrent task moves tabB into task-2!
          if (tabId === tabB) {
            await groupTab(tabB, s2, "ai");
          }
          return true;
        },
      },
    );

    // Only tabA is closed; tabB stays alive and intact in task-2!
    expect(res).toEqual({ closedTabIds: [tabA], ungroupedTabIds: [] });
    expect(chrome.tabs.has(tabA)).toBe(false);
    expect(chrome.tabs.has(tabB)).toBe(true);
    const groups = await sessionGroupsItem.getValue();
    expect(groups.tabSessions[tabB]).toBe("task-2");
    expect(groups.tabOrigins[tabB]).toBe("ai");
  });

  it("retries transient Chrome tab-strip errors during cleanup instead of silently reporting false closures", async () => {
    const s1 = { id: "task-retry", name: "task-retry" };
    const tabA = await createSessionTab("https://retry.example/", s1);

    const origRemove = fakeBrowser.tabs.remove;
    let removeAttempts = 0;
    vi.spyOn(fakeBrowser.tabs, "remove").mockImplementation(async (ids) => {
      removeAttempts += 1;
      if (removeAttempts === 1) {
        throw new Error(
          "Tabs cannot be edited right now (user may be dragging a tab).",
        );
      }
      return origRemove(ids);
    });

    const res = await cleanupSession(
      { sessionId: "task-retry", reason: "ended", action: "close-ai-tabs" },
      { detachTab },
    );

    expect(removeAttempts).toBe(2);
    expect(res).toEqual({ closedTabIds: [tabA], ungroupedTabIds: [] });
    expect(chrome.tabs.has(tabA)).toBe(false);
  });
});
