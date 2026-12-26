import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  NO_EXTENSION_MESSAGE,
  RELAY_PROTOCOL_VERSION,
  RelayCloseCode,
  createBrowserId,
  createInstanceId,
  RelayUpdateReason,
  pairingRequiredMessage,
} from "@browsermcp/protocol";

import type { BackendEvents } from "@/contracts";
import type { BrowserSlot } from "@/relay/browser-slot";
import {
  browserDisconnectedMessage,
  noSuchTabMessage,
  PAUSED_MESSAGE,
  RECONNECTING_MESSAGE,
  rejectedExtensionMessage,
  TAB_DETACHED_MESSAGE,
  tooManyBrowsersReason,
  UPDATE_EXTENSION_MESSAGE,
} from "@/relay/messages";
import { FakeChromium, FakeExtension } from "@/testing/fake-extension";
import { startTestBackend } from "@/testing/test-backend";

let chromium: FakeChromium;
/** A second browser process, whose tab IDs start at 1 too */
let chromium2: FakeChromium;
let relay: Awaited<ReturnType<typeof startTestBackend>>;
const extensions: FakeExtension[] = [];

async function connect(
  options: Partial<Parameters<typeof FakeExtension.connect>[0]> = {},
) {
  const extension = await FakeExtension.connect({
    port: relay.port,
    chromium,
    ...options,
  });
  extensions.push(extension);
  return extension;
}

/** The backend's first browser slot, whose internals some tests reach into */
function slot() {
  return (relay.backend as unknown as { slots: BrowserSlot[] }).slots[0]!;
}

beforeAll(async () => {
  [chromium, chromium2] = await Promise.all([
    FakeChromium.launch(),
    FakeChromium.launch(),
  ]);
}, 60_000);

afterAll(async () => {
  await chromium?.close();
  await chromium2?.close();
});

beforeEach(async () => {
  relay = await startTestBackend();
});

afterEach(async () => {
  for (const extension of extensions.splice(0)) {
    await extension.close();
  }
  await relay.close();
});

describe("RelayBackend", () => {
  it("names a refused extension until one connects", async () => {
    const id = "a".repeat(32);
    relay.backend.noteRejectedExtension(undefined);
    expect(relay.backend.unavailableReason()).toBe(NO_EXTENSION_MESSAGE);
    relay.backend.noteRejectedExtension(id);
    expect(relay.backend.unavailableReason()).toBe(
      rejectedExtensionMessage(id),
    );
    await expect(relay.backend.page(1)).rejects.toThrow(id);

    await connect();
    expect(relay.backend.unavailableReason()).toBeNull();
  });

  it("says no browser is connected until an extension connects", async () => {
    await relay.close();
    relay = await startTestBackend({ reconnectGraceMs: 100 });
    expect(relay.backend.connected).toBe(false);
    expect(relay.backend.unavailableReason()).toBe(NO_EXTENSION_MESSAGE);
    await expect(relay.backend.page(1)).rejects.toThrow(NO_EXTENSION_MESSAGE);

    const connections: boolean[] = [];
    relay.backend.on("connection", ({ connected }) =>
      connections.push(connected),
    );
    await connect();
    expect(relay.backend.connected).toBe(true);
    expect(relay.backend.unavailableReason()).toBeNull();
    expect(connections).toEqual([true]);
  });

  it("waits for the extension's first state instead of asking for Allow (PR #228)", async () => {
    // The extension sends `hello` with `pairing: "pending"` and its real state 500ms later
    await connect({ firstStateDelayMs: 500 });
    const tabId = await relay.backend.createTab({
      url: "about:blank",
      session: { id: "task-1", name: "task-1", clientName: "Claude Code" },
    });
    expect(tabId).toBeGreaterThan(0);
    expect(relay.backend.unavailableReason()).toBeNull();
  });

  it("says the browser is reconnecting right after it disconnects", async () => {
    const extension = await connect();
    await extension.close();
    await vi.waitUntil(() => !relay.backend.connected);
    expect(relay.backend.unavailableReason()).toBe(RECONNECTING_MESSAGE);
  });

  it("supports bidirectional application-level ping/pong and closes silent dead extensions", async () => {
    await relay.close();
    relay = await startTestBackend({
      pingIntervalMs: 150,
      pingTimeoutMs: 80,
      silenceTimeoutMs: 350,
    });
    const extension = await connect();

    // Extension-initiated application ping (with and without id) gets immediate pong back
    extension.sendPing(42, 123456);
    extension.sendPing(undefined, 999);
    await vi.waitUntil(() => extension.receivedPongs.length >= 2);
    expect(extension.receivedPongs[0]).toEqual({
      type: "pong",
      id: 42,
      ts: 123456,
    });
    expect(extension.receivedPongs[1]).toEqual({ type: "pong", ts: 999 });

    // Optional pong.id from extension is handled safely without crashing
    extension.postRaw({ type: "pong", ts: Date.now() });

    // Stop answering -> daemon closes the silent connection after silenceTimeoutMs
    extension.answering = false;
    await expect(extension.closed).resolves.toBeDefined();
    await vi.waitUntil(() => !relay.backend.connected);
  });

  it("implements nativeCaptureVisibleTab, protectTab, releaseTabDebugger, and getDiagnostics without triggering unnecessary attach", async () => {
    const instanceId = createInstanceId();
    const extension = await connect({
      instanceId,
      onNativeCaptureVisibleTab: async ({ format }) => ({
        ok: true,
        data: Buffer.from("fake-png").toString("base64"),
        mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
        dpr: 2,
        width: 800,
        height: 600,
      }),
    });
    const tabId = await extension.openTab("about:blank");
    await vi.waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.tabId === tabId),
    );

    // 1. nativeCaptureVisibleTab never calls attach
    const shot = await relay.backend.nativeCaptureVisibleTab(tabId, {
      format: "png",
    });
    expect(shot).toMatchObject({
      ok: true,
      mimeType: "image/png",
      dpr: 2,
      width: 800,
      height: 600,
    });
    expect(extension.requests.some((r) => r.method === "attach")).toBe(false);

    // 2. protectTab never calls attach
    const protectedInfo = await relay.backend.protectTab(tabId, {
      autoDiscardable: false,
    });
    expect(protectedInfo).toMatchObject({
      tabId,
      autoDiscardable: false,
      windowState: "normal",
    });
    expect(extension.requests.some((r) => r.method === "attach")).toBe(false);

    // 3. Attach via page(), then releaseTabDebugger drops local bridge/Playwright cache & detaches cleanly
    const firstPage = await relay.backend.page(tabId);
    expect(relay.backend.isClaimed(tabId)).toBe(true);
    expect(relay.backend.attachedTabs().map((t) => t.tabId)).toContain(tabId);

    const releasedRes = await relay.backend.releaseTabDebugger(tabId, {
      reason: "idle-auto-detach",
    });
    expect(releasedRes).toEqual({ tabId, detached: true });
    expect(relay.backend.isClaimed(tabId)).toBe(false);
    await vi.waitUntil(() => firstPage.isClosed());

    // Tab stays open and can be re-claimed cleanly
    const secondPage = await relay.backend.page(tabId);
    expect(secondPage).not.toBe(firstPage);

    // 4. getDiagnostics pulls ring-buffer events
    const diagnostics = await relay.backend.getDiagnostics({ maxEvents: 10 });
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      instanceId,
      connected: true,
      diagnostics: expect.objectContaining({
        instanceId,
        recentEvents: expect.arrayContaining([
          expect.objectContaining({ type: "debugger_released" }),
        ]),
      }),
    });
  });

  it("signs the extension's challenge with its key (verified with WebCrypto)", async () => {
    const extension = await connect();
    expect(await extension.verifyWelcome()).toBe(true);
    expect(extension.welcome.protocol).toBe(RELAY_PROTOCOL_VERSION);
  });

  it("signs the port it listens on, so a challenge relayed from another port fails verification", async () => {
    // A program on another port that relays the extension's connection to the real daemon
    const relayer = net.createServer((socket) => {
      const upstream = net.connect(relay.port, "127.0.0.1");
      socket.pipe(upstream).pipe(socket);
      socket.on("error", () => upstream.destroy());
      upstream.on("error", () => socket.destroy());
    });
    await new Promise<void>((resolve) =>
      relayer.listen(0, "127.0.0.1", resolve),
    );
    try {
      const relayed = await connect({
        port: (relayer.address() as net.AddressInfo).port,
      });
      expect(await relayed.verifyWelcome()).toBe(false);
      // The signature itself is the daemon's, over its own port
      relayed.port = relay.port;
      expect(await relayed.verifyWelcome()).toBe(true);
    } finally {
      for (const extension of extensions.splice(0)) {
        await extension.close();
      }
      relayer.close();
    }
  });

  it("asks for Allow, with the popup's code, while pairing is pending", async () => {
    const extension = await connect({ pairing: "pending" });
    const code = extension.code!;
    expect(code).toMatch(/^\d{3} \d{3}$/);
    // The popup's code, computed from the nonces the extension sent and checked against the commitment, is the one in the tool message
    await vi.waitUntil(() => relay.backend.unavailableReason()?.includes(code));
    expect(relay.backend.unavailableReason()).toBe(
      pairingRequiredMessage(code),
    );
    expect(relay.backend.unavailableReason()).toBe(
      `Click Allow in the Browser MCP extension's popup. The code is ${code}`,
    );
    expect(relay.backend.tabs()).toEqual([]);
    await expect(relay.backend.page(1)).rejects.toThrow(`The code is ${code}`);

    const states: BackendEvents["state"][] = [];
    relay.backend.on("state", (state) => states.push(state));
    extension.allow();
    await vi.waitUntil(() => states.at(-1)?.pairing === "paired");
    expect(relay.backend.unavailableReason()).toBeNull();
    expect(relay.backend.tabs().length).toBeGreaterThan(0);
  });

  it("commits to its nonce in the signed welcome, and reveals it only after the extension's nonce", async () => {
    const extension = await connect({
      pairing: "pending",
      pairingNonce: false,
    });
    expect(await extension.verifyWelcome()).toBe(true);
    expect(atob(extension.welcome.pairingCommitment)).toHaveLength(32);
    // Before the extension's nonce, still Allow, without a code
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(extension.daemonNonce).toBeNull();
    expect(relay.backend.unavailableReason()).toBe(pairingRequiredMessage());
    expect(relay.backend.unavailableReason()).not.toContain("code");

    await extension.exchangePairingNonces();
    await vi.waitUntil(() =>
      relay.backend.unavailableReason()?.includes(extension.code!),
    );
  });

  it("gives a fresh code on each connection", async () => {
    const first = await connect({ pairing: "pending" });
    await first.disconnect();
    const second = await connect({ pairing: "pending" });
    expect(second.welcome.publicKey).toBe(first.welcome.publicKey);
    expect(second.welcome.pairingCommitment).not.toBe(
      first.welcome.pairingCommitment,
    );
    expect(second.daemonNonce).not.toBe(first.daemonNonce);
    // Different nonces give another code (equal by chance one time in a million)
    expect(second.code).not.toBe(first.code);
    await vi.waitUntil(() =>
      relay.backend.unavailableReason()?.includes(second.code!),
    );
  });

  it("reveals its nonce once per connection, and closes a connection that sends another", async () => {
    const extension = await connect({ pairing: "pending" });
    extension.postRaw({ type: "pairingNonce", nonce: "another" });
    expect(await extension.closed).toEqual({
      code: 1008,
      reason: "Unexpected pairingNonce",
    });
  });

  it("closes an extension with an unsupported protocol and says to update it", async () => {
    await expect(connect({ protocol: 1 })).rejects.toThrow(
      `Closed ${RelayCloseCode.unsupportedProtocol} ${RelayUpdateReason.updateExtension}`,
    );
    expect(relay.backend.unavailableReason()).toBe(UPDATE_EXTENSION_MESSAGE);
  });

  it("refuses tabs the connected browser doesn't report", async () => {
    await connect();
    await expect(relay.backend.page(987_654)).rejects.toThrow(
      noSuchTabMessage(987_654),
    );
  });

  it("finds a tab the extension reports a moment after it appears", async () => {
    // The real extension sends `state` 100 ms after a change; held here, so a slow `openTab()` can't let it through first
    const extension = await connect();
    extension.holdState();
    const tabId = await extension.openTab("about:blank");
    expect(relay.backend.tabs().map((tab) => tab.tabId)).not.toContain(tabId);
    const found = relay.backend.findTab(tabId);
    setTimeout(() => extension.releaseState(), 150);
    expect((await found)?.tabId).toBe(tabId);
  });

  it("doesn't find a tab the extension never reports", async () => {
    await relay.close();
    relay = await startTestBackend({
      unknownTabWaitMs: 100,
    });
    await connect();
    await expect(relay.backend.findTab(987_654)).resolves.toBeUndefined();
  });

  it("times out requests the extension doesn't answer, forgetting them", async () => {
    await relay.close();
    relay = await startTestBackend({ requestTimeoutMs: 200 });
    const extension = await connect();
    extension.answering = false;
    const tabId = [...extension.tabs.keys()][0]!;
    await expect(relay.backend.activateTab(tabId)).rejects.toThrow(
      "The browser didn't answer activateTab in time",
    );
    expect(slot().connection?.pendingCount).toBe(0);
    extension.answering = true;
  });

  it("forgets page waiters that timed out", async () => {
    await relay.close();
    relay = await startTestBackend({ pageTimeoutMs: 100 });
    await connect();
    const backend = slot() as unknown as {
      waitForPage(targetId: string): Promise<unknown>;
      pageWaiters: Map<string, unknown>;
    };
    await expect(backend.waitForPage("missing")).rejects.toThrow(
      "didn't become ready",
    );
    expect(backend.pageWaiters.size).toBe(0);
  });

  it("keeps waiting for a tab that re-attaches, and stops at once when one detaches again before it's ready", async () => {
    await relay.close();
    // Long enough that only the detach can end the wait
    relay = await startTestBackend({
      pageTimeoutMs: 30_000,
      reattachDelayMs: 10,
    });
    const extension = await connect();
    const tabId = await extension.openTab("about:blank");
    // Playwright never gets the Page, as when the target detaches while it's being identified (another extension putting its frame back)
    const backend = slot() as unknown as {
      identify(page: unknown): Promise<void>;
      pageWaiters: Map<string, unknown>;
    };
    backend.identify = async () => {};
    const started = Date.now();
    const page = relay.backend.page(tabId);
    const attaches = () =>
      extension.requests.filter((request) => request.method === "attach")
        .length;
    const detachAfterAttach = async (count: number) => {
      await expect.poll(attaches).toBe(count);
      await expect.poll(() => backend.pageWaiters.size).toBe(1);
      extension.event({
        type: "detached",
        data: { tabId, reason: "target_closed" },
      });
    };
    // The first detach re-attaches: the command waits for the new target
    await detachAfterAttach(1);
    // The second, within the cooldown, lets the tab go
    await detachAfterAttach(2);
    await expect(page).rejects.toThrow(TAB_DETACHED_MESSAGE);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(backend.pageWaiters.size).toBe(0);
  });

  it("waits for an extension that's expected back, then answers at once", async () => {
    await relay.close();
    relay = await startTestBackend({ reconnectGraceMs: 3000 });
    setTimeout(() => void connect(), 300);
    await relay.backend.whenReady();
    expect(relay.backend.unavailableReason()).toBeNull();

    await extensions.pop()!.close();
    await vi.waitUntil(() => !relay.backend.connected);
    const start = Date.now();
    await relay.backend.whenReady();
    expect(Date.now() - start).toBeGreaterThan(2000);
    expect(relay.backend.unavailableReason()).toBe(NO_EXTENSION_MESSAGE);
    const again = Date.now();
    await relay.backend.whenReady();
    expect(Date.now() - again).toBeLessThan(100);
  });

  it("returns a new tab once the extension reports it", async () => {
    // The real extension sends `state` 100 ms after a change, after answering `createTab`
    await connect({ stateDelayMs: 150 });
    const tabId = await relay.backend.createTab({
      session: { id: "task-1", name: "task-1", clientName: "Claude Code" },
    });
    expect(relay.backend.tabs().map((tab) => tab.tabId)).toContain(tabId);
  });

  it("returns from closing a tab once the extension no longer reports it", async () => {
    await connect({ stateDelayMs: 150 });
    const tabId = await relay.backend.createTab({
      session: { id: "task-1", name: "task-1", clientName: "Claude Code" },
    });
    await relay.backend.closeTab(tabId);
    expect(relay.backend.tabs().map((tab) => tab.tabId)).not.toContain(tabId);
  });

  it("forwards tab events, cleanupSession, and requests", async () => {
    const instanceId = createInstanceId();
    const extension = await connect({
      instanceId,
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 15 },
    });
    await vi.waitUntil(
      () => relay.backend.browsers()[0]?.cleanupPolicy !== undefined,
    );
    expect(relay.backend.browsers()[0]).toMatchObject({
      instanceId,
      cleanupPolicy: { onSessionEnd: "close-ai-tabs", idleTimeoutMinutes: 15 },
    });

    const assigned: BackendEvents["tabAssigned"][] = [];
    relay.backend.on("tabAssigned", (event) => assigned.push(event));
    const userTabId = [...extension.tabs.keys()][0]!;
    extension.assign(userTabId, "task-2");
    await vi.waitUntil(() => assigned.length === 1);
    expect(assigned[0]).toEqual({ tabId: userTabId, sessionId: "task-2" });

    await relay.backend.groupTab(
      userTabId,
      { id: "task-1", name: "task-1" },
      "user",
    );
    expect(extension.tabs.get(userTabId)?.groupSessionId).toBe("task-1");
    expect(extension.tabs.get(userTabId)?.origin).toBe("user");

    const aiTabId = await relay.backend.createTab({
      session: { id: "task-1", name: "task-1" },
    });
    expect(extension.tabs.get(aiTabId)?.origin).toBe("ai");

    relay.backend.noteActivity("task-1");
    await vi.waitUntil(() =>
      extension.requests.some((request) => request.method === "activity"),
    );

    const cleanupResult = await relay.backend.cleanupSession({
      browser: instanceId,
      sessionId: "task-1",
      reason: "ended",
    });
    expect(cleanupResult).toEqual({
      closedTabIds: [aiTabId],
      ungroupedTabIds: [userTabId],
    });
    expect(extension.tabs.has(aiTabId)).toBe(false);
    expect(extension.tabs.has(userTabId)).toBe(true);
    expect(extension.tabs.get(userTabId)?.groupSessionId).toBeUndefined();
  });
});

describe("RelayBackend with several browsers", () => {
  /** Reconnecting and reporting state can take a while when every test file runs at once */
  const waitUntil = <T>(check: () => T) =>
    vi.waitUntil(check, { timeout: 5000 });
  const session = { id: "task-1", name: "task-1", clientName: "Claude Code" };

  /** Two browsers (separate processes, so their Chrome tab IDs collide), each with a tab of its own */
  async function connectTwo(
    options: {
      first?: Partial<Parameters<typeof FakeExtension.connect>[0]>;
      second?: Partial<Parameters<typeof FakeExtension.connect>[0]>;
    } = {},
  ) {
    const first = await connect({ windowId: 1, ...options.first });
    const second = await connect({
      chromium: chromium2,
      windowId: 2,
      ...options.second,
    });
    // Tabs of earlier tests stay open in the browsers, so each test's are told by a token. Encoded, as Chrome reports data: URLs once they load
    const token = Math.random().toString(36).slice(2);
    const urls = {
      b1: `data:text/html,%3Ctitle%3EOne%3C%2Ftitle%3E${token}`,
      b2: `data:text/html,%3Ctitle%3ETwo%3C%2Ftitle%3E${token}`,
    };
    const firstTab = await first.openTab(urls.b1);
    const secondTab = await second.openTab(urls.b2);
    const find = (browser: "b1" | "b2") =>
      relay.backend
        .tabs()
        .find((tab) => tab.browser === browser && tab.url === urls[browser]);
    await waitUntil(() => find("b1") && find("b2"));
    const publicId = (browser: "b1" | "b2") => find(browser)!.tabId;
    return {
      first,
      second,
      firstTab,
      secondTab,
      firstId: publicId("b1"),
      secondId: publicId("b2"),
    };
  }

  it("connects both, with tab IDs unique across them and labels from their names", async () => {
    const { first, second, firstId, secondId } = await connectTwo();
    expect(relay.backend.connected).toBe(true);
    expect(first.tabs.size + second.tabs.size).toBe(
      relay.backend.tabs().length,
    );
    expect(
      relay.backend.browsers().map(({ id, label, connected }) => ({
        id,
        label,
        connected,
      })),
    ).toEqual([
      { id: "b1", label: "Chrome", connected: true },
      { id: "b2", label: "Chrome 2", connected: true },
    ]);
    const ids = relay.backend.tabs().map((tab) => tab.tabId);
    expect(new Set(ids).size).toBe(ids.length);
    expect(firstId).not.toBe(secondId);
    // Each ID drives its own browser's tab
    const [one, two] = await Promise.all([
      relay.backend.page(firstId),
      relay.backend.page(secondId),
    ]);
    expect(await one.title()).toBe("One");
    expect(await two.title()).toBe("Two");
    expect(first.requests.filter((r) => r.method === "attach")).toHaveLength(1);
    expect(second.requests.filter((r) => r.method === "attach")).toHaveLength(
      1,
    );
  });

  it("keeps Chrome's tab IDs, giving others only to tabs whose ID another browser's tab has", async () => {
    const first = await connect({ windowId: 1 });
    const second = await connect({ chromium: chromium2, windowId: 2 });
    await waitUntil(
      () => relay.backend.browsers().filter((b) => b.tabs > 0).length === 2,
    );
    const ids = (browser: string) =>
      relay.backend
        .tabs()
        .filter((tab) => tab.browser === browser)
        .map((tab) => tab.tabId);
    // The first browser's tabs keep Chrome's IDs
    expect(ids("b1").sort()).toEqual([...first.tabs.keys()].sort());
    // The second's are other numbers where they collide, and Chrome's elsewhere
    for (const [chromeId, publicId] of [...second.tabs.keys()].map(
      (chromeId, i) => [chromeId, ids("b2")[i]!],
    )) {
      if (first.tabs.has(chromeId)) {
        expect(publicId).not.toBe(chromeId);
        expect(first.tabs.has(publicId)).toBe(false);
      } else {
        expect(publicId).toBe(chromeId);
      }
    }
  });

  it("takes the user's label from the popup, from states after hello", async () => {
    const { first } = await connectTwo({ second: { label: "Work" } });
    const labels = () => relay.backend.browsers().map((b) => b.label);
    await waitUntil(() => labels()[1] === "Work");
    expect(labels()).toEqual(["Chrome", "Work"]);
    // Named later, renamed, and cleared
    first.setLabel("Personal");
    await waitUntil(() => labels()[0] === "Personal");
    first.setLabel("Home");
    await waitUntil(() => labels()[0] === "Home");
    first.setLabel(undefined);
    await waitUntil(() => labels()[0] === "Chrome");
  });

  it("refuses one browser more than the most it connects", async () => {
    await relay.close();
    relay = await startTestBackend({ maxBrowsers: 2 });
    await connectTwo();
    const third = await connect({ windowId: 3, userAgent: "Third" });
    expect(await third.closed).toEqual({
      code: RelayCloseCode.anotherBrowser,
      reason: tooManyBrowsersReason(2),
    });
    expect(relay.backend.browsers()).toHaveLength(2);
  });

  it("puts a browser that reconnects with its browserId back in its slot, with its tab IDs", async () => {
    await relay.close();
    relay = await startTestBackend({ reconnectGraceMs: 100 });
    const browserId = createBrowserId();
    const { second, firstId, secondId } = await connectTwo({
      first: { browserId: createBrowserId() },
      second: { browserId },
    });
    await second.disconnect();
    await waitUntil(() => !relay.backend.browsers()[1]!.connected);
    // Its IDs fail, naming it, and never name the other browser's tab
    await expect(relay.backend.activateTab(secondId)).rejects.toThrow(
      browserDisconnectedMessage("Chrome 2"),
    );
    await expect(relay.backend.page(secondId)).rejects.toThrow(
      browserDisconnectedMessage("Chrome 2"),
    );
    await expect(relay.backend.findTab(secondId)).rejects.toThrow(
      browserDisconnectedMessage("Chrome 2"),
    );
    expect(relay.backend.tabClosed(secondId)).toBe(false);
    await expect(relay.backend.activateTab(firstId)).resolves.toBeUndefined();

    // Back, as another window (its windows can't tell it): the browserId does
    await connect({ chromium: chromium2, windowId: 7, browserId });
    await waitUntil(() => relay.backend.browsers()[1]!.connected);
    expect(relay.backend.browsers()).toHaveLength(2);
    await waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.tabId === secondId),
    );
    expect(await (await relay.backend.page(secondId)).title()).toBe("Two");
  });

  it("without a browserId, tells a reconnecting browser by its windows", async () => {
    const { first, second, firstId, secondId } = await connectTwo();
    await second.disconnect();
    await first.disconnect();
    await waitUntil(() => !relay.backend.connected);
    // The second comes back first: the slot of the browser that left last (the first) is a guess its windows correct
    await connect({ chromium: chromium2, windowId: 2 });
    await waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.tabId === secondId),
    );
    expect(
      relay.backend.browsers().map(({ id, connected }) => ({ id, connected })),
    ).toEqual([
      { id: "b1", connected: false },
      { id: "b2", connected: true },
    ]);
    expect(await (await relay.backend.page(secondId)).title()).toBe("Two");
    await connect({ windowId: 1 });
    await waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.tabId === firstId),
    );
    expect(relay.backend.browsers()).toHaveLength(2);
  });

  it("asks for Allow per browser, without blocking the other", async () => {
    const browserId = createBrowserId();
    const { second, firstId, secondId } = await connectTwo({
      second: { browserId },
    });
    await second.disconnect();
    const pending = await connect({
      chromium: chromium2,
      windowId: 2,
      browserId,
      pairing: "pending",
    });
    await waitUntil(() => relay.backend.browsers()[1]!.connected);
    expect(relay.backend.unavailableReason()).toBeNull();
    await waitUntil(() => !!pending.code);
    await expect(relay.backend.page(secondId)).rejects.toThrow(
      `Chrome 2: ${pairingRequiredMessage(pending.code!)}`,
    );
    expect(relay.backend.tabClosed(secondId)).toBe(false);
    expect(await (await relay.backend.page(firstId)).title()).toBe("One");
    pending.allow();
    await waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.tabId === secondId),
    );
    expect(await (await relay.backend.page(secondId)).title()).toBe("Two");
  });

  it("names every browser's code while all wait for Allow", async () => {
    const first = await connect({ pairing: "pending" });
    const second = await connect({
      chromium: chromium2,
      windowId: 2,
      pairing: "pending",
    });
    await waitUntil(
      () =>
        relay.backend.unavailableReason()?.includes(first.code!) &&
        relay.backend.unavailableReason()?.includes(second.code!),
    );
    expect(relay.backend.unavailableReason()).toBe(
      `Chrome: ${pairingRequiredMessage(first.code!)}\nChrome 2: ${pairingRequiredMessage(second.code!)}`,
    );
  });

  it("pauses per browser", async () => {
    const { second, firstId, secondId } = await connectTwo();
    await second.pause();
    await waitUntil(() => relay.backend.browsers()[1]!.paused);
    expect(relay.backend.paused).toBe(false);
    await expect(relay.backend.page(secondId)).rejects.toThrow(
      `Chrome 2: ${PAUSED_MESSAGE}`,
    );
    await expect(relay.backend.page(firstId)).resolves.toBeDefined();
    // New tabs open in the browser that isn't paused
    const tabId = await relay.backend.createTab({ session });
    expect(
      relay.backend.tabs().find((tab) => tab.tabId === tabId)?.browser,
    ).toBe("b1");
  });

  it("opens new tabs in the browser named, else the one focused last, else the one connected last", async () => {
    const { first, second } = await connectTwo();
    const browserOf = (tabId: number) =>
      relay.backend.tabs().find((tab) => tab.tabId === tabId)?.browser;
    expect(browserOf(await relay.backend.createTab({ session }))).toBe("b2");
    first.focus();
    await waitUntil(() => !!relay.backend.browsers()[0]!.lastFocusedAt);
    expect(browserOf(await relay.backend.createTab({ session }))).toBe("b1");
    expect(
      browserOf(await relay.backend.createTab({ session, browser: "b2" })),
    ).toBe("b2");
    second.focus();
    await waitUntil(
      () =>
        relay.backend.browsers()[1]!.lastFocusedAt! >
        relay.backend.browsers()[0]!.lastFocusedAt!,
    );
    expect(browserOf(await relay.backend.createTab({ session }))).toBe("b2");
  });

  it("releases only the disconnecting browser's tabs, and waits for a browser expected back", async () => {
    await relay.close();
    relay = await startTestBackend({ reconnectGraceMs: 3000 });
    const { second, firstId, secondId } = await connectTwo();
    await relay.backend.page(firstId);
    await relay.backend.page(secondId);
    const released: BackendEvents["released"][] = [];
    relay.backend.on("released", (event) => released.push(event));
    await second.disconnect();
    await waitUntil(() => released.length > 0);
    expect(released).toEqual([{ tabId: secondId, reason: "disconnected" }]);
    expect(relay.backend.isClaimed(firstId)).toBe(true);

    // A call on the first browser's tab doesn't wait for the second
    let start = Date.now();
    await relay.backend.whenReady(firstId);
    expect(Date.now() - start).toBeLessThan(500);
    // One on the second's waits until it's back
    setTimeout(() => void connect({ chromium: chromium2, windowId: 2 }), 300);
    start = Date.now();
    await relay.backend.whenReady(secondId);
    expect(Date.now() - start).toBeGreaterThan(250);
    expect(Date.now() - start).toBeLessThan(2500);
    expect(relay.backend.browsers()[1]!.connected).toBe(true);
  });

  it("sends activity to the browser named, else the default one", async () => {
    const { first, second } = await connectTwo();
    const activity = (extension: FakeExtension) =>
      extension.requests.filter((r) => r.method === "activity").length;
    relay.backend.noteActivity("task-1", "b1");
    await waitUntil(() => activity(first) === 1);
    relay.backend.noteActivity("task-1");
    await waitUntil(() => activity(second) === 1);
    expect(activity(first)).toBe(1);
  });

  it("retires tab IDs that name other tabs when a browser comes back (Chrome restarted)", async () => {
    const browserId = createBrowserId();
    const { second, secondTab, secondId } = await connectTwo({
      second: { browserId },
    });
    await second.disconnect();
    // While it's away, its tab with that Chrome ID shows another page, as a tab of a restarted Chrome would
    const { sessionId } = await chromium2.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId: second.tabs.get(secondTab)!.targetId, flatten: true },
    );
    const other = "data:text/html,%3Ctitle%3EOther%3C%2Ftitle%3E";
    await chromium2.send("Page.navigate", { url: other }, sessionId);
    await chromium2.send("Target.detachFromTarget", { sessionId });
    await connect({ chromium: chromium2, windowId: 2, browserId });
    await waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.url === other),
    );
    // The old ID is a closed tab's; the tab gets a new one
    expect(relay.backend.tabClosed(secondId)).toBe(true);
    await expect(relay.backend.page(secondId)).rejects.toThrow(
      noSuchTabMessage(secondId, "Chrome 2"),
    );
    expect(
      relay.backend.tabs().find((tab) => tab.url === other)?.tabId,
    ).not.toBe(secondId);
  });

  it("puts a browser whose old connection stopped answering back in its slot, without a browserId", async () => {
    await relay.close();
    relay = await startTestBackend({ pingTimeoutMs: 300 });
    const first = await connect({ windowId: 1 });
    const tabId = [...first.tabs.keys()][0]!;
    // Its service worker stopped without closing the connection
    first.answering = false;
    await connect({ windowId: 1 });
    expect(await first.closed).toMatchObject({
      code: RelayCloseCode.anotherBrowser,
    });
    expect(relay.backend.browsers()).toHaveLength(1);
    await expect(relay.backend.activateTab(tabId)).resolves.toBeUndefined();
  });

  it("refuses another live connection with a connected browser's browserId", async () => {
    await relay.close();
    relay = await startTestBackend({ pingTimeoutMs: 300 });
    const browserId = createBrowserId();
    const first = await connect({ browserId });
    const copy = await connect({ chromium: chromium2, windowId: 2, browserId });
    expect(await copy.closed).toMatchObject({
      code: RelayCloseCode.anotherBrowser,
    });
    expect(relay.backend.browsers()).toHaveLength(1);
    await expect(
      relay.backend.activateTab([...first.tabs.keys()][0]!),
    ).resolves.toBeUndefined();
  });

  it("matches reconnecting browsers by instanceId, refuses duplicate live instanceId, and resolves findBrowser by priority", async () => {
    await relay.close();
    relay = await startTestBackend({ pingTimeoutMs: 300 });
    const instance1 = createInstanceId();
    const instance2 = createInstanceId();
    const { second, secondId } = await connectTwo({
      first: { instanceId: instance1, label: "b2" },
      second: { instanceId: instance2, label: "Work" },
    });
    expect(
      relay.backend.browsers().map((b) => ({
        id: b.id,
        instanceId: b.instanceId,
        label: b.label,
      })),
    ).toEqual([
      { id: "b1", instanceId: instance1, label: "b2" },
      { id: "b2", instanceId: instance2, label: "Work" },
    ]);
    expect(relay.backend.tabs().every((t) => Boolean(t.instanceId))).toBe(true);

    // findBrowser priority: exact instanceId > slot id > case-insensitive label
    expect(relay.backend.findBrowser(instance2)?.id).toBe("b2");
    expect(relay.backend.findBrowser("b2")?.id).toBe("b2");
    expect(relay.backend.findBrowser("work")?.id).toBe("b2");

    // Duplicate live instanceId is refused with anotherBrowser
    const dup = await connect({
      chromium: chromium2,
      windowId: 9,
      instanceId: instance1,
    });
    expect(await dup.closed).toMatchObject({
      code: RelayCloseCode.anotherBrowser,
    });

    // Disconnect and reconnect second browser with instanceId (even on different windowId & browserId)
    await second.disconnect();
    await waitUntil(() => !relay.backend.browsers()[1]!.connected);
    await connect({
      chromium: chromium2,
      windowId: 99,
      instanceId: instance2,
      browserId: createBrowserId(),
    });
    await waitUntil(() => relay.backend.browsers()[1]!.connected);
    expect(relay.backend.browsers()).toHaveLength(2);
    await waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.tabId === secondId),
    );
  });

  it("tracks stateReceived independently per BrowserSlot so a second reconnecting browser is not misreported as Click Allow", async () => {
    const instance1 = createInstanceId();
    const instance2 = createInstanceId();
    const { second } = await connectTwo({
      first: { instanceId: instance1, label: "Primary" },
      second: { instanceId: instance2, label: "Secondary" },
    });

    await second.disconnect();
    await waitUntil(() => !relay.backend.browsers()[1]!.connected);

    // Browser 2 reconnects with a delayed first `state` while Browser 1 already has `stateReceived === true`
    await connect({
      chromium: chromium2,
      windowId: 2,
      instanceId: instance2,
      label: "Secondary",
      firstStateDelayMs: 500,
    });

    // Targeting browser 2 must wait for browser 2's own `stateReceived` instead of failing immediately with `Click Allow`
    const tabId = await relay.backend.createTab({
      url: "about:blank",
      session,
      browser: instance2,
    });
    expect(
      relay.backend.tabs().find((tab) => tab.tabId === tabId)?.instanceId,
    ).toBe(instance2);
  });

  it("enforces globally unique default instance with atomic persistence, real-time broadcasts, and offline fallback", async () => {
    const tmpHome = mkdtempSync(path.join(tmpdir(), "browsermcp-def-inst-"));
    const defaultInstanceFile = path.join(tmpHome, "default-instance.json");
    try {
      await relay.close();
      relay = await startTestBackend({ defaultInstanceFile });
      const instanceA = createInstanceId();
      const instanceB = createInstanceId();
      const { first, second } = await connectTwo({
        first: { instanceId: instanceA, label: "Profile A" },
        second: { instanceId: instanceB, label: "Profile B" },
      });

      // Initially no persisted default
      expect(relay.backend.getDefaultInstance().instanceId).toBeNull();
      expect(relay.backend.resolveDefaultBrowser()?.source).toBe("fallback");

      // Extension A requests to become global default -> both extensions receive broadcast
      first.setDefaultInstance(instanceA);
      await waitUntil(
        () => relay.backend.getDefaultInstance().instanceId === instanceA,
      );
      await waitUntil(
        () =>
          first.defaultInstance?.defaultInstanceId === instanceA &&
          second.defaultInstance?.defaultInstanceId === instanceA,
      );
      expect(
        relay.backend.browsers().map((b) => ({
          instanceId: b.instanceId,
          isDefault: b.isDefault,
          default: b.default,
        })),
      ).toEqual([
        { instanceId: instanceA, isDefault: true, default: true },
        { instanceId: instanceB, isDefault: false, default: false },
      ]);
      expect(relay.backend.resolveDefaultBrowser()).toMatchObject({
        instanceId: instanceA,
        source: "default",
      });

      // Switching default to B from extension B cancels A atomically and broadcasts to all
      second.setDefaultInstance(instanceB);
      await waitUntil(
        () => relay.backend.getDefaultInstance().instanceId === instanceB,
      );
      await waitUntil(
        () =>
          first.defaultInstance?.defaultInstanceId === instanceB &&
          second.defaultInstance?.defaultInstanceId === instanceB,
      );
      expect(
        relay.backend.browsers().map((b) => ({
          instanceId: b.instanceId,
          isDefault: b.isDefault,
        })),
      ).toEqual([
        { instanceId: instanceA, isDefault: false },
        { instanceId: instanceB, isDefault: true },
      ]);

      // Renaming B broadcasts updated defaultBrowserName to all connected extensions
      second.setLabel("Work Main");
      await waitUntil(
        () => first.defaultInstance?.defaultBrowserName === "Work Main",
      );

      // Disconnecting B retains the persisted default but falls back to A with offlineDefaultInstanceId
      await second.disconnect();
      await waitUntil(() => !relay.backend.browsers()[1]!.connected);
      expect(relay.backend.getDefaultInstance()).toMatchObject({
        instanceId: instanceB,
        online: false,
      });
      expect(relay.backend.resolveDefaultBrowser()).toMatchObject({
        instanceId: instanceA,
        source: "fallback",
        offlineDefaultInstanceId: instanceB,
      });

      // Restarting RelayBackend reloads default-instance.json and syncs via welcome.defaultInstance
      await first.close();
      extensions.length = 0;
      await relay.close();
      relay = await startTestBackend({ defaultInstanceFile });
      expect(relay.backend.getDefaultInstance().instanceId).toBe(instanceB);

      const reconnectedA = await connect({
        windowId: 1,
        instanceId: instanceA,
        label: "Profile A",
      });
      await waitUntil(
        () => reconnectedA.defaultInstance?.defaultInstanceId === instanceB,
      );
      expect(reconnectedA.defaultInstance?.defaultOnline).toBe(false);
      expect(relay.backend.resolveDefaultBrowser()).toMatchObject({
        instanceId: instanceA,
        source: "fallback",
        offlineDefaultInstanceId: instanceB,
      });

      const reconnectedB = await connect({
        chromium: chromium2,
        windowId: 2,
        instanceId: instanceB,
        label: "Work Main",
      });
      await waitUntil(
        () =>
          reconnectedA.defaultInstance?.defaultOnline === true &&
          reconnectedB.defaultInstance?.defaultInstanceId === instanceB,
      );
      expect(relay.backend.resolveDefaultBrowser()).toMatchObject({
        instanceId: instanceB,
        source: "default",
      });
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("rolls back chrome.debugger claim when page() times out waiting for Playwright Page", async () => {
    await relay.close();
    relay = await startTestBackend({ pageTimeoutMs: 120 });
    const extension = await connect();
    const tabId = await extension.openTab("about:blank");
    const currentSlot = slot() as unknown as {
      identify(page: unknown): Promise<void>;
    };
    currentSlot.identify = async () => {};

    await expect(relay.backend.page(tabId)).rejects.toThrow(
      "didn't become ready",
    );
    expect(relay.backend.isClaimed(tabId)).toBe(false);
    expect(extension.requests.some((r) => r.method === "detach")).toBe(true);
    await vi.waitUntil(() => relay.backend.attachedTabs().length === 0);
  });

  it("closes idle Playwright CDP connection after all tabs are released and lazily reconnects cleanly", async () => {
    await relay.close();
    relay = await startTestBackend({ browserIdleCloseMs: 120 });
    const extension = await connect();
    const tabId = await extension.openTab("data:text/html,<title>Idle</title>");

    const firstPage = await relay.backend.page(tabId);
    expect(slot().hasBrowser).toBe(true);
    expect(await firstPage.title()).toBe("Idle");

    await relay.backend.release(tabId);
    await vi.waitUntil(() => !slot().hasBrowser, { timeout: 3000 });
    expect(slot().hasBrowser).toBe(false);

    // Next CDP demand lazily creates a fresh Playwright connection without 1008 collisions
    const secondPage = await relay.backend.page(tabId);
    expect(slot().hasBrowser).toBe(true);
    expect(secondPage).not.toBe(firstPage);
    expect(await secondPage.title()).toBe("Idle");
  });

  it("closes Playwright CDP connection when the extension disconnects and reconnects cleanly", async () => {
    const instanceId = createInstanceId();
    const extension = await connect({ instanceId });
    const tabId = await extension.openTab("data:text/html,<title>Drop</title>");
    await relay.backend.page(tabId);
    expect(slot().hasBrowser).toBe(true);

    await extension.disconnect();
    await vi.waitUntil(() => !relay.backend.connected);
    await vi.waitUntil(() => !slot().hasBrowser, { timeout: 3000 });

    await connect({ instanceId });
    await vi.waitUntil(() =>
      relay.backend.tabs().some((tab) => tab.tabId === tabId),
    );
    const page = await relay.backend.page(tabId);
    expect(slot().hasBrowser).toBe(true);
    expect(await page.title()).toBe("Drop");
  });

  it("prunes oldest closed tab refs when exceeding maxClosedTabRefs while keeping open tabs", async () => {
    await relay.close();
    relay = await startTestBackend({ maxClosedTabRefs: 2 });
    const extension = await connect();
    const keptTab = await extension.openTab("about:blank");

    const closedTabs: number[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await extension.openTab(`data:text/html,tab-${i}`);
      closedTabs.push(id);
    }
    await vi.waitUntil(() =>
      closedTabs.every((id) =>
        relay.backend.tabs().some((t) => t.tabId === id),
      ),
    );

    for (const id of closedTabs) {
      await relay.backend.closeTab(id);
    }

    const refsMap = (relay.backend as unknown as { refs: Map<number, unknown> })
      .refs;
    const openCount = relay.backend.tabs().length;
    await vi.waitUntil(() => refsMap.size <= openCount + 2);
    expect(refsMap.has(keptTab)).toBe(true);
    // Oldest closed tabs were pruned while up to maxClosedTabRefs newest remain
    expect(
      closedTabs.filter((id) => refsMap.has(id)).length,
    ).toBeLessThanOrEqual(2);
  });

  it("does not head-of-line block whenReady() on a second slow/unpaired instance when the default instance is usable", async () => {
    const first = await connect({
      instanceId: createInstanceId(),
      label: "Primary",
    });
    expect(first.welcome.protocol).toBe(2);

    // Connect a second browser whose first `state` is delayed by 1500ms
    await connect({
      chromium: chromium2,
      windowId: 2,
      instanceId: createInstanceId(),
      label: "SlowSecondary",
      firstStateDelayMs: 1500,
    });

    const start = Date.now();
    await relay.backend.whenReady();
    expect(Date.now() - start).toBeLessThan(300);
  });

  it("supports native window & tab-group operations, protects user windows, and exposes slot telemetry", async () => {
    const instanceId = createInstanceId();
    const extension = await connect({ instanceId, label: "Worker" });
    const userTabId = await extension.openTab("about:blank");

    const initialWindows = await relay.backend.nativeListWindows({
      instanceId,
      populateTabs: true,
    });
    expect(initialWindows).toHaveLength(1);
    const userWindowId = initialWindows[0]!.windowId;

    // Attempting to close the user window must fail with USER_WINDOW_PROTECTED
    await expect(
      relay.backend.nativeCloseWindow(userWindowId, {
        instanceId,
        forceAiOnly: true,
      }),
    ).rejects.toMatchObject({ code: "USER_WINDOW_PROTECTED", statusCode: 403 });

    // Create a dedicated unfocused AI worker window with a session tab group
    const created = await relay.backend.nativeCreateWindow({
      instanceId,
      url: "about:blank",
      focused: false,
      state: "normal",
      sessionId: "task-win-1",
      groupTitle: "task-win-1",
      groupColor: "purple",
    });
    expect(created.window.focused).toBe(false);
    expect(created.window.aiOwned).toBe(true);
    expect(created.tab?.origin).toBe("ai");

    // Browser summary reports windowCount & knownSessionIds retains session ID across disconnect
    const summary = relay.backend
      .browsers()
      .find((b) => b.instanceId === instanceId)!;
    expect(summary.windowCount).toBeGreaterThanOrEqual(2);
    expect(summary.inFlightRequests).toBe(0);
    expect(relay.backend.knownSessionIds().has("task-win-1")).toBe(true);

    const groups = await relay.backend.nativeListGroups({ instanceId });
    expect(groups.some((g) => g.title === "task-win-1")).toBe(true);
    const updatedGroup = await relay.backend.nativeUpdateGroup(
      groups[0]!.groupId,
      { instanceId, collapsed: true },
    );
    expect(updatedGroup.group.collapsed).toBe(true);

    const updatedWin = await relay.backend.nativeUpdateWindow(
      created.window.windowId,
      { instanceId, width: 1280, height: 800 },
    );
    expect(updatedWin.window.width).toBe(1280);

    // Closing the AI-only window succeeds without touching the user tab
    const closed = await relay.backend.nativeCloseWindow(
      created.window.windowId,
      { instanceId, forceAiOnly: true },
    );
    expect(closed.closed).toBe(true);
    expect(relay.backend.tabClosed(userTabId)).toBe(false);
  });

  it("rejects ambiguous duplicate browser labels in setDefaultInstance instead of silently misrouting", async () => {
    await connect({ instanceId: createInstanceId(), label: "Work" });
    await connect({
      chromium: chromium2,
      windowId: 2,
      instanceId: createInstanceId(),
      label: "Work",
    });
    await vi.waitUntil(
      () =>
        relay.backend.browsers().filter((b) => b.label === "Work").length === 2,
    );
    await expect(relay.backend.setDefaultInstance("Work")).rejects.toThrow(
      /Several browsers are named "Work"/,
    );
  });

  it("deduplicates concurrent page(tabId) claims without detaching an active page", async () => {
    const extension = await connect();
    const tabId = await extension.openTab(
      "data:text/html,<title>Concurrent</title>",
    );
    const [p1, p2] = await Promise.all([
      relay.backend.page(tabId),
      relay.backend.page(tabId),
    ]);
    expect(p1).toBe(p2);
    expect(await p1.title()).toBe("Concurrent");
    expect(relay.backend.isClaimed(tabId)).toBe(true);
  });
});
