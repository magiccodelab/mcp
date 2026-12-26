import type { CDPSession, Page } from "playwright-core";
import type { WebSocket } from "ws";

import {
  BG_PROTECT_CAPABILITY,
  type CleanupReason,
  type ConnectedInstanceSummary,
  DIAGNOSTICS_CAPABILITY,
  type DefaultInstanceState,
  type ExposedTab,
  type ExtensionState,
  MAX_BROWSERS,
  NATIVE_CAPTURE_CAPABILITY,
  NATIVE_TAB_OPS_CAPABILITY,
  type NativeCaptureVisibleTabParams,
  type NativeCaptureVisibleTabResult,
  type NativeCapturedNetworkEntry,
  type NativeDomQuietConfig,
  type NativeDomQuietState,
  type NativeInteractAction,
  type NativeNetCaptureConfig,
  type NativeScriptWorld,
  type NativeTabGroupInfo,
  type NativeTabInfo,
  type NativeWaitUntil,
  type NativeWindowInfo,
  NO_EXTENSION_MESSAGE,
  type ProtectTabResult,
  RECONNECTING_MESSAGE,
  RELAY_RECONNECT_GRACE_MS,
  type ReleaseTabDebuggerResult,
  RelayCloseCode,
  RelayUpdateReason,
  type SessionCleanupAction,
  type SessionGroupInfo,
  type TabOrigin,
  WINDOW_OPS_CAPABILITY,
  isValidBrowserId,
  isValidInstanceId,
  pairingRequiredMessage,
  resolveMaxBrowsers,
} from "@browsermcp/protocol";

import type {
  BackendEvents,
  BackendTab,
  BackendTabGroup,
  BackendWindow,
  BrowserBackend,
  BrowserDiagnosticsEntry,
  BrowserSummary,
  DefaultInstanceRecord,
  DefaultInstanceUpdatedBy,
  NativeTabGroupSummary,
  NativeTabSummary,
  NativeWindowSummary,
  ResolvedDefaultBrowser,
} from "@/contracts";
import {
  type PersistedDefaultInstance,
  readDefaultInstance,
  writeDefaultInstance,
} from "@/daemon/default-instance";
import { BrowserSlot } from "@/relay/browser-slot";
import {
  ExtensionConnection,
  type ExtensionConnectionOptions,
  ExtensionProtocolError,
  ExtensionRpcError,
} from "@/relay/extension-connection";
import {
  ambiguousBrowserMessage,
  browserDisconnectedMessage,
  noSuchBrowserMessage,
  noSuchTabMessage,
  PAUSED_MESSAGE,
  TAB_DETACHED_MESSAGE,
  tooManyBrowsersReason,
  UPDATE_EXTENSION_MESSAGE,
  UPDATE_SERVER_MESSAGE,
  rejectedExtensionMessage,
} from "@/relay/messages";
import {
  BrowserDisconnectedError,
  classifyExtensionError,
  ExtensionCapabilityMissingError,
  ExtensionNotPairedError,
  ExtensionPausedError,
  InstanceNotFoundError,
  NoExtensionConnectedError,
  OpenApiError,
  TabNotFoundError,
  UserTabProtectedError,
} from "@/relay/open-api-errors";
import type { Logger } from "@/utils/log";

export type RelayBackendOptions = Omit<
  ExtensionConnectionOptions,
  "log" | "daemonVersion" | "port"
> & {
  daemonVersion: string;
  log: Logger;
  /** How long `page()` waits for Playwright to see a claimed tab */
  pageTimeoutMs?: number;
  /** How long after the daemon starts, or a browser disconnects, `whenReady()` waits for it to (re)connect. The extension retries every 1–5 s */
  reconnectGraceMs?: number;
  reattachDelayMs?: number;
  /** How long `findTab()` and `page()` wait for a browser to report a tab it doesn't list yet (1 s) */
  unknownTabWaitMs?: number;
  /** Close Playwright's `connectOverCDP` client after a slot stays idle with no claimed tabs (default: 60 s) */
  browserIdleCloseMs?: number;
  /** Cap on remembered closed tab IDs before pruning stale mappings (default: 2000) */
  maxClosedTabRefs?: number;
  /** How many browsers are connected at once; one more is refused with `anotherBrowser`. Default: `MAX_BROWSERS` */
  maxBrowsers?: number;
  /** Optional persistence path (`~/.browsermcp/default-instance.json`) for the global unique default browser instance */
  defaultInstanceFile?: string;
};

type Listeners = {
  [E in keyof BackendEvents]: Set<(data: BackendEvents[E]) => void>;
};

/** A public tab ID's browser and Chrome tab ID */
type TabRef = { slot: BrowserSlot; tabId: number };

/** How long a refused extension is named in `unavailableReason()`: it retries every 1–5 s */
const REJECTED_EXTENSION_MS = 30_000;

/** How long after an extension connects we wait for its first `state` frame before reporting `pairing: "pending"` */
const FIRST_STATE_WAIT_MS = 2_000;

/** How many browsers the daemon remembers, connected or away: beyond that, it forgets the one away longest */
const REMEMBERED_BROWSERS = 2 * MAX_BROWSERS;

/** The Chrome tab ID of a retired public ID (`retireReused()`), which no tab has: the ID fails as a closed tab's */
const RETIRED_TAB = -1;

/** Max remembered closed tab mappings before oldest closed entries are pruned to bound memory */
const DEFAULT_MAX_CLOSED_TAB_REFS = 2_000;

/** Max claim/re-attach attempts inside `page()` before failing cleanly */
const MAX_PAGE_CLAIM_ATTEMPTS = 3;

/** Per-instance timeout for multi-instance fan-out reads (`nativeListTabs`, `nativeListWindows`, `nativeListGroups`) */
const FANOUT_SLOT_TIMEOUT_MS = 8_000;

/** Default retry backoff schedule for structured `retryable: true` extension errors (e.g. Chrome tab drag lock) */
const TRANSIENT_RETRY_DELAYS_MS = [60, 180] as const;

/**
 * `BrowserBackend` over the relay, for up to `MAX_BROWSERS` browsers (Chrome profiles) at once. Each gets a `BrowserSlot`: its extension connection, its CDP bridge, and Playwright's `connectOverCDP` to the bridge's `/cdp?browser=<id>`. A browser that reconnects (its service worker restarted) lands in its old slot, told apart by `hello.browserId` or, from extensions that send none, by user agent and window IDs.
 *
 * Chrome's tab IDs mean something only within one browser, so the backend issues the tab IDs the engine sees: a tab keeps its Chrome ID unless another browser's tab already has that number, and keeps its public ID across its browser's reconnects. An ID of a browser that's away fails with "<label> disconnected", never naming another browser's tab
 */
export class RelayBackend implements BrowserBackend {
  /** Every browser that connected while the daemon runs, in that order */
  private slots: BrowserSlot[] = [];
  private nextSlotId = 1;
  /** Public tab IDs → their browser's tab. Kept after tabs close, so an old ID never names another tab */
  private refs = new Map<number, TabRef>();
  /** Known tab origins recorded via zero-debugger native ops (never promotes `"user"` to `"ai"`) */
  private nativeTabOrigins = new Map<number, TabOrigin>();
  /** Public IDs for tabs whose Chrome ID another browser's tab has: far above the IDs Chrome gives, so they don't take the numbers of other browsers' next tabs */
  private nextSpareId = 100_001;
  /** Why the last extension couldn't connect, for `unavailableReason()` */
  private lastProblem: "update-extension" | "update-server" | null = null;
  /** The last extension `/extension` refused by Origin, until one connects: `unavailableReason()` names it, since the extension only retries */
  private rejectedExtension: { id: string | undefined; at: number } | null =
    null;
  private cdpUrl: string | null = null;
  /** When the daemon started: a browser is expected soon after */
  private readonly startedAt = Date.now();
  private closing = false;
  private defaultInstance: PersistedDefaultInstance = { instanceId: null };
  /** Serializes concurrent `adopt()` calls for the same browser identity so reconnect storms never overwrite sockets */
  private adoptQueues = new Map<string, Promise<void>>();
  /** Single-flight deduplication for concurrent `page(tabId)` claims on the same tab */
  private pageClaims = new Map<string, Promise<Page>>();
  private readonly listeners = {
    state: new Set(),
    tabAssigned: new Set(),
    tabOpened: new Set(),
    released: new Set(),
    connection: new Set(),
  } as Listeners;

  constructor(private readonly options: RelayBackendOptions) {
    if (options.defaultInstanceFile) {
      const persisted = readDefaultInstance(options.defaultInstanceFile);
      if (persisted) {
        this.defaultInstance = persisted;
      }
    }
  }

  /** Where Playwright connects: the relay's `/cdp?token=…`, known once the relay listens. Each browser's Playwright adds `&browser=<id>` */
  setCdpUrl(url: string) {
    this.cdpUrl = url;
  }

  // --- Connections from the relay server ---

  /** An extension on `/extension` (`port`: the port it dialed): hello/welcome, then it joins the connected browsers, unless `MAX_BROWSERS` are */
  async acceptExtension(ws: WebSocket, port: number): Promise<void> {
    const { log } = this.options;
    this.rejectedExtension = null;
    let connection: ExtensionConnection;
    try {
      connection = await ExtensionConnection.accept(ws, {
        ...this.options,
        log,
        port,
        defaultInstance: () => this.buildDefaultInstanceState(),
      });
    } catch (error) {
      if (error instanceof ExtensionProtocolError) {
        this.lastProblem = "update-extension";
      }
      log("Extension handshake failed:", error);
      return;
    }
    if (this.closing) {
      connection.close(RelayCloseCode.shuttingDown, "The daemon is exiting");
      return;
    }
    if (!connection.open) {
      return;
    }
    await this.adopt(connection);
  }

  /** Playwright on `/cdp`, for the browser named by `browser=<id>` (the first one when unnamed) */
  acceptCdp(ws: WebSocket, browserId?: string) {
    const slot = browserId ? this.findBrowser(browserId) : this.slots[0];
    if (!slot) {
      ws.close(1008, "No such browser");
      return;
    }
    slot.bridge.attachClient(ws);
  }

  private async adopt(connection: ExtensionConnection): Promise<void> {
    const { hello } = connection;
    const instanceId = isValidInstanceId(hello.instanceId)
      ? hello.instanceId
      : undefined;
    const browserId = isValidBrowserId(hello.browserId)
      ? hello.browserId
      : undefined;
    const lockKey =
      instanceId ??
      browserId ??
      `anon:${hello.browser.name}:${hello.browser.userAgent}`;
    const prev = this.adoptQueues.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const tail = prev.catch(() => {}).then(() => gate);
    this.adoptQueues.set(lockKey, tail);
    await prev.catch(() => {});
    try {
      await this.adoptSerialized(connection, instanceId, browserId);
    } finally {
      release();
      if (this.adoptQueues.get(lockKey) === tail) {
        this.adoptQueues.delete(lockKey);
      }
    }
  }

  private async adoptSerialized(
    connection: ExtensionConnection,
    instanceId: string | undefined,
    browserId: string | undefined,
  ): Promise<void> {
    const { hello } = connection;
    const { name, userAgent } = hello.browser;
    const known =
      (instanceId
        ? this.slots.find((other) => other.instanceId === instanceId)
        : undefined) ??
      (browserId
        ? this.slots.find(
            (other) =>
              other.browserId === browserId &&
              (!instanceId || !other.instanceId),
          )
        : undefined);
    // The browser's old connection may still be open (a service worker that stopped without closing it): one that doesn't answer makes way. One that does is another browser with this `instanceId`/`browserId` (a copied profile), which keeps it
    if (known?.connection) {
      const old = known.connection;
      if (await old.ping(this.pingTimeoutMs())) {
        if (known.connection === old && connection.open) {
          const kind =
            instanceId && known.instanceId === instanceId
              ? "instanceId"
              : "browserId";
          this.options.log(
            `Refused ${name}: ${known.id} with its ${kind} is connected`,
          );
          connection.close(
            RelayCloseCode.anotherBrowser,
            "This browser is connected to Browser MCP already",
          );
          return;
        }
      } else {
        this.dropStale(known, old, { silent: true });
      }
    }
    if (!instanceId && !browserId && !this.guessSlot(name, userAgent)) {
      // Without an `instanceId` or `browserId`, the same: a connected browser like this one whose connection doesn't answer
      const alike = this.connectedSlots().filter(
        (other) =>
          !other.instanceId &&
          !other.browserId &&
          other.matches(name, userAgent, new Set()) !== false,
      );
      await Promise.all(
        alike.map(async (other) => {
          const old = other.connection!;
          if (!(await old.ping(this.pingTimeoutMs()))) {
            this.dropStale(other, old, { silent: true });
          }
        }),
      );
    }
    if (this.closing) {
      connection.close(RelayCloseCode.shuttingDown, "The daemon is exiting");
      return;
    }
    if (!connection.open) {
      return;
    }
    let slot =
      (known && !known.connection ? known : undefined) ??
      (instanceId || browserId ? undefined : this.guessSlot(name, userAgent));
    const max = this.options.maxBrowsers ?? resolveMaxBrowsers();
    const others = this.connectedSlots().filter((other) => other !== slot);
    if (others.length >= max) {
      this.options.log(
        `Refused ${hello.browser.name} ${hello.browser.version}: ${max} browsers are connected`,
      );
      connection.close(
        RelayCloseCode.anotherBrowser,
        tooManyBrowsersReason(max),
      );
      return;
    }
    const guessed = !!slot && !slot.instanceId && !slot.browserId;
    const isReconnect = Boolean(slot && slot.connectedAt > 0);
    slot ??= this.newSlot(name, userAgent);
    if (isReconnect) {
      slot.reconnectCount++;
    }
    slot.instanceId ??= instanceId;
    slot.browserId ??= browserId;
    // Its paired states check that the tab IDs it had still name the same tabs (`retireReused()`)
    slot.unverified = new Set(slot.publicIds.keys());
    // Without an `instanceId` or `browserId`, the slot was a guess until the browser reports its windows
    slot.unconfirmed = !instanceId && !browserId && guessed;
    slot.connection = connection;
    slot.connectedAt = Date.now();
    slot.stateReceived = false;
    this.lastProblem = null;
    this.options.log(
      `Extension ${hello.extensionVersion} connected from ${hello.browser.name} ${hello.browser.version} as ${slot.id} (protocol ${hello.protocol}, pairing ${hello.state.pairing}${instanceId ? `, ${instanceId}` : browserId ? "" : ", no instanceId"})`,
    );
    // `hello`'s state (the real extension's is `pending` and lists no tabs until it checked the daemon's key)
    this.noteState(slot, connection, connection.state);
    connection.onEvent((event) => {
      let slot = this.slotOf(connection);
      if (!slot) {
        return;
      }
      const prevLabel = slot.label;
      const prevPairing = slot.connection?.state.pairing;
      if (event.type === "state") {
        slot = this.noteState(slot, connection, event.data);
        slot.stateReceived = true;
      }
      slot.bridge.onExtensionEvent(event);
      switch (event.type) {
        case "state":
          if (slot.label !== prevLabel || event.data.pairing !== prevPairing) {
            this.syncPersistedDefaultName(slot);
            this.broadcastDefaultInstance();
          }
          this.emitState();
          return;
        case "tabAssigned": {
          const publicTabId = this.publicId(slot, event.data.tabId);
          // Any user drag into or out of a session group forfeits AI close ownership
          this.nativeTabOrigins.set(publicTabId, "user");
          this.emit("tabAssigned", {
            tabId: publicTabId,
            sessionId: event.data.sessionId,
          });
          return;
        }
        case "tabOpened":
          this.emit("tabOpened", {
            tabId: this.publicId(slot, event.data.tabId),
            openerTabId: this.publicId(slot, event.data.openerTabId),
            url: event.data.url,
            origin: event.data.origin,
          });
          return;
      }
    });
    connection.onSetDefaultInstance((requestedInstanceId) => {
      if (connection.state.pairing !== "paired") {
        this.options.log(
          "Ignored set_default_instance from unpaired extension",
        );
        return;
      }
      void this.setDefaultInstance(requestedInstanceId, {
        updatedBy: "extension",
      }).catch((error) => {
        this.options.log(
          "Failed to update default instance from extension:",
          error,
        );
      });
    });
    connection.onClose((code, reason) => {
      const slot = this.slotOf(connection);
      this.options.log(
        `Extension disconnected${slot ? ` from ${slot.id}` : ""} (${code} ${reason})`,
      );
      if (
        code === RelayCloseCode.unsupportedProtocol &&
        reason === RelayUpdateReason.updateServer
      ) {
        this.lastProblem = "update-server";
      }
      if (slot) {
        this.disconnected(slot, connection);
      }
    });
    this.syncPersistedDefaultName(slot);
    this.broadcastDefaultInstance();
    this.emit("connection", { connected: true });
    this.emitState();
  }

  /** Takes in a browser's state: confirms a guessed slot (`confirm()`), and notes its label, focus, windows and tabs' public IDs. Returns the connection's slot */
  private noteState(
    slot: BrowserSlot,
    connection: ExtensionConnection,
    state: ExtensionState,
  ): BrowserSlot {
    if (state.pairing !== "paired") {
      return slot;
    }
    slot = this.confirm(slot, connection, state.tabs);
    if (slot.unverified.size > 0) {
      this.retireReused(slot, state.tabs);
    }
    // Only a paired state carries them (never `hello`'s), so one without a label means the user cleared it
    slot.userLabel = state.label?.trim() || undefined;
    slot.lastFocusedAt = state.lastFocusedAt ?? slot.lastFocusedAt;
    slot.cleanupPolicy = state.cleanupPolicy ?? slot.cleanupPolicy;
    if (state.tabs.length > 0) {
      slot.windowIds = new Set(state.tabs.map((tab) => tab.windowId));
    } else if (state.windows && state.windows.length > 0) {
      slot.windowIds = new Set(state.windows.map((win) => win.windowId));
    }
    slot.knownSessionIds.clear();
    for (const tab of state.tabs) {
      if (tab.sessionId) {
        slot.knownSessionIds.add(tab.sessionId);
      }
      const publicTabId = this.publicId(slot, tab.tabId);
      if (tab.origin !== "ai" && this.nativeTabOrigins.has(publicTabId)) {
        // Keep daemon cache aligned when a tab is dragged out of its AI group
        this.nativeTabOrigins.set(publicTabId, "user");
      }
    }
    if (state.groups) {
      for (const group of state.groups) {
        if (group.sessionId) {
          slot.knownSessionIds.add(group.sessionId);
        }
      }
    }
    this.pruneStaleTabRefs();
    return slot;
  }

  /** After a browser reconnects: retires the public IDs of its tabs whose Chrome IDs now name other tabs, as after Chrome restarted (it numbers tabs anew). A tab that was open when the browser left, with the URL it had then, is taken for the same tab (its service worker restarted); a tab that wasn't open then, or shows another URL, gets a new public ID, and the old one fails as a closed tab's. An empty URL (a tab still loading) proves nothing either way, so such a tab is checked again with the next state */
  private retireReused(slot: BrowserSlot, tabs: ExposedTab[]) {
    for (const tab of tabs) {
      if (!slot.unverified.has(tab.tabId)) {
        continue;
      }
      const before = slot.urlsWhenLeft.get(tab.tabId);
      if (before === "" || tab.url === "") {
        continue;
      }
      slot.unverified.delete(tab.tabId);
      const publicId = slot.publicIds.get(tab.tabId);
      if (publicId !== undefined && before !== tab.url) {
        this.options.log(
          `${slot.id}: its tab ${tab.tabId} is another tab now (${tab.url}), so its ID ${publicId} is retired`,
        );
        slot.publicIds.delete(tab.tabId);
        this.nativeTabOrigins.delete(publicId);
        this.refs.set(publicId, { slot, tabId: RETIRED_TAB });
      }
    }
  }

  /** Closes a browser's connection that stopped answering, so its next one takes its slot */
  private dropStale(
    slot: BrowserSlot,
    connection: ExtensionConnection,
    options?: { silent?: boolean },
  ) {
    if (slot.connection !== connection) {
      return;
    }
    this.options.log(
      `${slot.id} stopped answering; its new connection replaces it`,
    );
    this.disconnected(slot, connection, options);
    connection.close(
      RelayCloseCode.anotherBrowser,
      "This browser connected to Browser MCP again",
    );
  }

  private pingTimeoutMs() {
    return this.options.pingTimeoutMs ?? 3000;
  }

  /** For a connection without an `instanceId`/`browserId`: the browser that disconnected last of those with the same name and user agent and no `instanceId`/`browserId`. Its windows confirm it later (`confirm()`) */
  private guessSlot(name: string, userAgent: string): BrowserSlot | undefined {
    return this.slots
      .filter(
        (slot) =>
          !slot.connection &&
          !slot.instanceId &&
          !slot.browserId &&
          slot.matches(name, userAgent, new Set()) !== false,
      )
      .sort((a, b) => b.disconnectedAt - a.disconnectedAt)[0];
  }

  /** On a connection's first paired `state` with tabs, when its slot was a guess (`unconfirmed`): keeps it if the windows match, else moves the connection to the slot whose windows do, or to a new one. Returns the connection's slot */
  private confirm(
    slot: BrowserSlot,
    connection: ExtensionConnection,
    tabs: { windowId: number }[],
  ): BrowserSlot {
    if (!slot.unconfirmed || tabs.length === 0) {
      return slot;
    }
    slot.unconfirmed = false;
    const windows = new Set(tabs.map((tab) => tab.windowId));
    const { name, userAgent } = slot;
    if (slot.matches(name, userAgent, windows) !== false) {
      return slot;
    }
    const target =
      this.slots.find(
        (other) =>
          other !== slot &&
          !other.connection &&
          !other.instanceId &&
          !other.browserId &&
          other.matches(name, userAgent, windows) === true,
      ) ?? this.newSlot(name, userAgent);
    this.options.log(
      `${slot.id} was another browser: it's ${target.id}, whose windows it reports`,
    );
    slot.connection = null;
    target.connection = connection;
    target.connectedAt = slot.connectedAt;
    target.stateReceived = slot.stateReceived;
    slot.stateReceived = false;
    return target;
  }

  private newSlot(name: string, userAgent: string): BrowserSlot {
    // Forget the browsers away longest beyond `rememberedLimit` (their tab IDs still fail as theirs)
    const max = this.options.maxBrowsers ?? resolveMaxBrowsers();
    const rememberedLimit = Math.max(REMEMBERED_BROWSERS, 2 * max);
    const away = this.slots
      .filter((slot) => !slot.connection)
      .sort((a, b) => a.disconnectedAt - b.disconnectedAt);
    for (const slot of away.slice(
      0,
      Math.max(0, this.slots.length + 1 - rememberedLimit),
    )) {
      this.slots = this.slots.filter((other) => other !== slot);
      this.purgeSlotRefs(slot);
      void slot.close();
    }
    const id = `b${this.nextSlotId++}`;
    const taken = new Set(this.slots.map((slot) => slot.defaultLabel));
    let n = 1;
    while (taken.has(n === 1 ? name : `${name} ${n}`)) {
      n++;
    }
    const slot: BrowserSlot = new BrowserSlot(
      id,
      name,
      userAgent,
      n === 1 ? name : `${name} ${n}`,
      {
        log: this.options.log,
        cdpUrl: () => (this.cdpUrl ? `${this.cdpUrl}&browser=${id}` : null),
        onReleased: (tabId, reason) =>
          this.emit("released", { tabId: this.publicId(slot, tabId), reason }),
        reattachDelayMs: this.options.reattachDelayMs,
        pageTimeoutMs: this.options.pageTimeoutMs,
        browserIdleCloseMs: this.options.browserIdleCloseMs,
      },
    );
    this.slots.push(slot);
    return slot;
  }

  /** A connection went away (or was replaced by its browser's next one): its slot keeps the browser's tabs for when it's back, and releases its claimed tabs */
  private disconnected(
    slot: BrowserSlot,
    connection: ExtensionConnection,
    options?: { silent?: boolean },
  ) {
    if (slot.connection !== connection) {
      return;
    }
    slot.urlsWhenLeft = new Map(slot.tabs().map((tab) => [tab.tabId, tab.url]));
    for (const tab of slot.tabs()) {
      if (tab.sessionId) {
        slot.knownSessionIds.add(tab.sessionId);
      }
    }
    slot.connection = null;
    slot.unconfirmed = false;
    slot.disconnectedAt = Date.now();
    slot.onDisconnected();
    slot.bridge.releaseAll("disconnected");
    // Release Playwright's `/cdp` instance while the extension is away; it reconnects lazily on next CDP demand
    void slot.closeBrowser();
    if (!options?.silent) {
      this.broadcastDefaultInstance();
      this.emit("connection", { connected: this.connected });
    }
  }

  // --- BrowserBackend ---

  get connected(): boolean {
    return this.connectedSlots().length > 0;
  }

  /** Every connected browser that waits for no **Allow** is paused */
  get paused(): boolean {
    const paired = this.connectedSlots().filter(
      (slot) => slot.connection!.state.pairing === "paired",
    );
    const slots = paired.length > 0 ? paired : this.connectedSlots();
    return (
      slots.length > 0 && slots.every((slot) => slot.connection!.state.paused)
    );
  }

  browsers(): BrowserSummary[] {
    const fallback = this.defaultSlot();
    const persistedDefaultId = this.defaultInstance.instanceId;
    return this.slots.map((slot) => ({
      id: slot.id,
      instanceId: slot.effectiveInstanceId,
      label: slot.label,
      connected: !!slot.connection,
      pairing: slot.connection?.state.pairing ?? "pending",
      paused: slot.connection?.state.paused ?? false,
      tabs: slot.tabs().length,
      capabilities: [...slot.capabilities],
      lastFocusedAt: slot.lastFocusedAt,
      connectedAt: slot.connectedAt,
      usable: slot.usable,
      default: slot === fallback,
      isDefault:
        persistedDefaultId !== null &&
        slot.effectiveInstanceId === persistedDefaultId,
      cleanupPolicy: slot.cleanupPolicy,
      windowCount:
        slot.windows().length > 0 ? slot.windows().length : slot.windowIds.size,
      inFlightRequests: slot.connection?.pendingCount ?? 0,
      attachedTabCount: slot.bridge.claimedTabs().length,
      reconnectCount: slot.reconnectCount,
      ...(slot.connection?.lastPingRttMs !== undefined
        ? { lastPingRttMs: slot.connection.lastPingRttMs }
        : {}),
      wsBufferedBytes: slot.connection?.bufferedBytes ?? 0,
    }));
  }

  /** Session IDs observed across all connected and temporarily-offline browser slots (for collision-free `task-N` allocation) */
  knownSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const slot of this.slots) {
      for (const tab of slot.tabs()) {
        if (tab.sessionId) {
          ids.add(tab.sessionId);
        }
      }
      for (const id of slot.knownSessionIds) {
        ids.add(id);
      }
    }
    return ids;
  }

  /** Returns the currently persisted global unique default browser instance record */
  getDefaultInstance(): DefaultInstanceRecord {
    const id = this.defaultInstance.instanceId;
    const matched = id ? this.findBrowser(id) : undefined;
    const online = Boolean(matched?.connection?.open);
    return {
      instanceId: id,
      browserName: matched?.label ?? this.defaultInstance.browserName ?? null,
      online: id !== null ? online : false,
      ...(this.defaultInstance.updatedAt !== undefined
        ? { updatedAt: this.defaultInstance.updatedAt }
        : {}),
      ...(this.defaultInstance.updatedBy !== undefined
        ? { updatedBy: this.defaultInstance.updatedBy }
        : {}),
    };
  }

  /** Sets (`instanceId` or selector) or clears (`null`) the global unique default browser instance, persists it, and broadcasts to all connected extensions */
  async setDefaultInstance(
    instanceId: string | null,
    options?: { updatedBy?: DefaultInstanceUpdatedBy },
  ): Promise<DefaultInstanceRecord> {
    const updatedAt = Date.now();
    const updatedBy = options?.updatedBy;
    if (instanceId === null || instanceId.trim() === "") {
      this.defaultInstance = {
        instanceId: null,
        browserName: null,
        updatedAt,
        ...(updatedBy ? { updatedBy } : {}),
      };
      this.persistDefaultInstance();
      this.broadcastDefaultInstance();
      this.emitState();
      return this.getDefaultInstance();
    }

    const trimmed = instanceId.trim();
    const matched = this.findUniqueBrowserOrThrow(trimmed, {
      allowUnknownInstanceId: true,
    });
    if (!matched && !isValidInstanceId(trimmed)) {
      throw new InstanceNotFoundError(instanceId);
    }
    const resolvedId = matched ? matched.effectiveInstanceId : trimmed;
    const browserName = matched ? matched.label : null;
    this.defaultInstance = {
      instanceId: resolvedId,
      browserName,
      updatedAt,
      ...(updatedBy ? { updatedBy } : {}),
    };
    this.persistDefaultInstance();
    this.broadcastDefaultInstance();
    this.emitState();
    return this.getDefaultInstance();
  }

  /**
   * Resolves the effective default browser:
   * 1. Persisted global default when online & usable (`source: "default"`).
   * 2. Safe fallback to the best online usable browser (`source: "fallback"`, carrying `offlineDefaultInstanceId` when a persisted default is offline/unusable).
   * 3. `null` when no usable browser is online.
   */
  resolveDefaultBrowser(): ResolvedDefaultBrowser | null {
    const persistedId = this.defaultInstance.instanceId;
    if (persistedId) {
      const persisted = this.connectedSlots().find(
        (slot) => slot.usable && slot.effectiveInstanceId === persistedId,
      );
      if (persisted) {
        return {
          browserId: persisted.id,
          instanceId: persisted.effectiveInstanceId,
          name: persisted.label,
          source: "default",
        };
      }
    }
    const fallback = this.fallbackSlot();
    if (!fallback) {
      return null;
    }
    return {
      browserId: fallback.id,
      instanceId: fallback.effectiveInstanceId,
      name: fallback.label,
      source: "fallback",
      ...(persistedId ? { offlineDefaultInstanceId: persistedId } : {}),
    };
  }

  private persistDefaultInstance(): void {
    if (!this.options.defaultInstanceFile) {
      return;
    }
    try {
      writeDefaultInstance(
        this.options.defaultInstanceFile,
        this.defaultInstance,
      );
    } catch (error) {
      this.options.log("Couldn't persist default-instance.json:", error);
    }
  }

  private syncPersistedDefaultName(slot: BrowserSlot): void {
    if (
      this.defaultInstance.instanceId !== null &&
      slot.effectiveInstanceId === this.defaultInstance.instanceId &&
      slot.label &&
      slot.label !== this.defaultInstance.browserName
    ) {
      this.defaultInstance = {
        ...this.defaultInstance,
        browserName: slot.label,
      };
      this.persistDefaultInstance();
    }
  }

  private buildDefaultInstanceState(): DefaultInstanceState {
    const id = this.defaultInstance.instanceId;
    const matched = id ? this.findBrowser(id) : undefined;
    const defaultOnline = Boolean(id !== null && matched?.connection?.open);
    const connectedInstances: ConnectedInstanceSummary[] =
      this.connectedSlots().map((slot) => ({
        instanceId: slot.effectiveInstanceId,
        ...(slot.browserId ? { browserId: slot.browserId } : {}),
        name: slot.label,
        isDefault: id !== null && slot.effectiveInstanceId === id,
      }));
    return {
      defaultInstanceId: id,
      defaultBrowserName:
        matched?.label ?? this.defaultInstance.browserName ?? null,
      defaultOnline,
      ...(this.defaultInstance.updatedAt !== undefined
        ? { updatedAt: this.defaultInstance.updatedAt }
        : {}),
      connectedInstances,
    };
  }

  private broadcastDefaultInstance(): void {
    const state = this.buildDefaultInstanceState();
    for (const slot of this.connectedSlots()) {
      slot.connection?.sendDefaultInstance(state);
    }
  }

  /** Resolves a browser slot by priority: exact `instanceId` > slot `id` > case-insensitive `label` */
  findBrowser(selector: string): BrowserSlot | undefined {
    const trimmed = selector.trim();
    if (!trimmed) {
      return undefined;
    }
    const byInstance = this.slots.find((slot) => slot.instanceId === trimmed);
    if (byInstance) {
      return byInstance;
    }
    const byId = this.slots.find((slot) => slot.id === trimmed);
    if (byId) {
      return byId;
    }
    const lower = trimmed.toLowerCase();
    return this.slots.find((slot) => slot.label.toLowerCase() === lower);
  }

  /** `/extension` refused a connection by its Origin (`id` is undefined unless it was a `chrome-extension://` ID) */
  noteRejectedExtension(id: string | undefined) {
    this.rejectedExtension = { id, at: Date.now() };
  }

  /** Why no browser is usable, or null when one is. A browser waiting for **Allow** doesn't stop agents using another */
  unavailableReason(): string | null {
    const connected = this.connectedSlots();
    if (connected.length === 0) {
      if (
        this.rejectedExtension?.id &&
        Date.now() - this.rejectedExtension.at < REJECTED_EXTENSION_MS
      ) {
        return rejectedExtensionMessage(this.rejectedExtension.id);
      }
      if (this.lastProblem === "update-extension") {
        return UPDATE_EXTENSION_MESSAGE;
      }
      if (this.lastProblem === "update-server") {
        return UPDATE_SERVER_MESSAGE;
      }
      // A browser that disconnected a moment ago reconnects by itself: don't tell the model to install the extension
      if (this.disconnectExpected()) {
        return RECONNECTING_MESSAGE;
      }
      return NO_EXTENSION_MESSAGE;
    }
    if (
      connected.every((slot) => slot.connection!.state.pairing === "pending")
    ) {
      // `hello` says `pending` for every browser while the extension checks the daemon's key; its first `state` says what the user allowed
      if (connected.some((slot) => this.awaitingFirstState(slot))) {
        return null;
      }
      return connected
        .map((slot) => this.named(slot, this.pairingMessage(slot)))
        .join("\n");
    }
    return null;
  }

  /** Whether a browser that disconnected less than the grace ago is expected back (the extension retries every 1–5 s) */
  private disconnectExpected(now = Date.now()): boolean {
    const grace = this.options.reconnectGraceMs ?? RELAY_RECONNECT_GRACE_MS;
    return this.slots.some(
      (slot) =>
        !slot.connection &&
        slot.disconnectedAt > 0 &&
        now < slot.disconnectedAt + grace,
    );
  }

  /** Whether a connected slot hasn't delivered its first post-`welcome` `state` yet (within the 2 s settle window) */
  private awaitingFirstState(slot: BrowserSlot, now = Date.now()): boolean {
    return (
      !!slot.connection &&
      !slot.stateReceived &&
      now < slot.connectedAt + FIRST_STATE_WAIT_MS
    );
  }

  async whenReady(
    tabId?: number | null,
    options?: { browser?: string; timeoutMs?: number },
  ): Promise<void> {
    const grace =
      options?.timeoutMs ??
      this.options.reconnectGraceMs ??
      RELAY_RECONNECT_GRACE_MS;
    // After connecting, the extension sends its state as soon as it checked the daemon's key
    const stateBy = Date.now() + FIRST_STATE_WAIT_MS;
    const unknownBrowserWaitCap = Math.min(grace, FIRST_STATE_WAIT_MS);
    const unknownBrowserBy = Date.now() + unknownBrowserWaitCap;

    /** Computes remaining wait in ms (`0` means ready immediately) */
    const remainingMs = (): number => {
      if (this.closing) {
        return 0;
      }
      const now = Date.now();
      const connected = this.connectedSlots();
      if (
        connected.length === 0 &&
        (this.lastProblem !== null ||
          (this.rejectedExtension?.id &&
            now - this.rejectedExtension.at < REJECTED_EXTENSION_MS))
      ) {
        return 0;
      }
      const tabSlot = tabId == null ? undefined : this.refs.get(tabId)?.slot;
      if (tabSlot) {
        if (tabSlot.connection) {
          return tabSlot.stateReceived ? 0 : Math.max(0, stateBy - now);
        }
        if (tabSlot.disconnectedAt > 0) {
          return Math.max(0, tabSlot.disconnectedAt + grace - now);
        }
        return 0;
      }
      if (options?.browser) {
        const target = this.findBrowser(options.browser);
        if (target) {
          if (target.connection) {
            return target.stateReceived ? 0 : Math.max(0, stateBy - now);
          }
          if (target.disconnectedAt > 0) {
            return Math.max(0, target.disconnectedAt + grace - now);
          }
          return 0;
        }
        if (connected.some((other) => !other.stateReceived) && now < stateBy) {
          return Math.max(1, stateBy - now);
        }
        if (connected.length > 0) {
          // Other browsers are already online: wait only a short cap for a recently disconnected slot instead of stalling 15s on an unknown selector
          const hasReconnectingSlot = this.slots.some(
            (other) =>
              !other.connection &&
              other.disconnectedAt > 0 &&
              now < other.disconnectedAt + grace,
          );
          if (!hasReconnectingSlot) {
            return 0;
          }
          return Math.max(0, unknownBrowserBy - now);
        }
        const expectedSince = Math.max(
          this.startedAt,
          ...this.slots.map((other) => other.disconnectedAt),
        );
        return Math.max(0, expectedSince + grace - now);
      }
      if (connected.length > 0) {
        // Wait only for the persisted default (if connected) or at least one usable settled browser, so a slow/unpaired unrelated instance never head-of-line blocks healthy instances
        const persistedId = this.defaultInstance.instanceId;
        if (persistedId) {
          const defSlot = connected.find(
            (other) => other.effectiveInstanceId === persistedId,
          );
          if (defSlot) {
            return defSlot.stateReceived ? 0 : Math.max(0, stateBy - now);
          }
        }
        if (
          connected.some((other) => other.stateReceived && other.usable) ||
          connected.every((other) => other.stateReceived)
        ) {
          return 0;
        }
        return Math.max(0, stateBy - now);
      }
      const expectedSince = Math.max(
        this.startedAt,
        ...this.slots.map((other) => other.disconnectedAt),
      );
      return Math.max(0, expectedSince + grace - now);
    };

    const initialRemaining = remainingMs();
    if (initialRemaining <= 0) {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        offState();
        offConnection();
        resolve();
      };
      const reschedule = () => {
        if (done) {
          return;
        }
        clearTimeout(timer);
        const rem = remainingMs();
        if (rem <= 0) {
          finish();
          return;
        }
        timer = setTimeout(reschedule, rem);
        timer.unref?.();
      };
      const offState = this.on("state", reschedule);
      const offConnection = this.on("connection", reschedule);
      reschedule();
    });
  }

  /** The connected browsers' tabs, with their public IDs */
  tabs(): BackendTab[] {
    return this.connectedSlots().flatMap((slot) =>
      slot.tabs().map((tab) => ({
        ...tab,
        tabId: this.publicId(slot, tab.tabId),
        browser: slot.id,
        instanceId: slot.effectiveInstanceId,
      })),
    );
  }

  /** Normal windows reported by connected browsers */
  windows(): BackendWindow[] {
    return this.connectedSlots().flatMap((slot) =>
      slot.windows().map((win) => ({
        ...win,
        browser: slot.id,
        instanceId: slot.effectiveInstanceId,
      })),
    );
  }

  /** Chrome tab groups reported by connected browsers */
  groups(): BackendTabGroup[] {
    return this.connectedSlots().flatMap((slot) =>
      slot.groups().map((group) => ({
        ...group,
        browser: slot.id,
        instanceId: slot.effectiveInstanceId,
      })),
    );
  }

  /** The tab with this ID, waiting (briefly) for its browser to report one it doesn't list yet: it reports a new tab a moment after it appears. Throws for a tab of a browser that's away */
  async findTab(tabId: number): Promise<BackendTab | undefined> {
    const find = () => this.tabs().find((tab) => tab.tabId === tabId);
    if (!find()) {
      const ref = await this.waitForRef(tabId);
      if (ref && !ref.slot.connection && ref.tabId !== RETIRED_TAB) {
        throw new Error(browserDisconnectedMessage(ref.slot.label));
      }
      if (ref?.slot.connection) {
        await this.waitForTab(
          ref.slot,
          ref.tabId,
          this.options.unknownTabWaitMs ?? 1000,
        );
      }
    }
    return find();
  }

  tabClosed(tabId: number): boolean {
    const ref = this.refs.get(tabId);
    if (!ref) {
      return this.unavailableReason() === null;
    }
    const state = ref.slot.connection?.state;
    return (
      state?.pairing === "paired" &&
      !state.tabs.some((tab) => tab.tabId === ref.tabId)
    );
  }

  browserOfTab(tabId: number): string | undefined {
    const ref = this.refs.get(tabId);
    return ref && ref.tabId !== RETIRED_TAB ? ref.slot.id : undefined;
  }

  async createTab(options: {
    url?: string;
    session: SessionGroupInfo;
    browser?: string;
    windowId?: number;
    newWindow?: boolean;
    active?: boolean;
  }): Promise<number> {
    const slot = await this.usableSlot(options.browser);
    const connection = slot.connection!;
    const { tabId } = await this.withTransientRetry(() =>
      connection.request("createTab", {
        url: options.url,
        session: options.session,
        ...(options.windowId !== undefined
          ? { windowId: options.windowId }
          : {}),
        ...(options.newWindow !== undefined
          ? { newWindow: options.newWindow }
          : {}),
        ...(options.active !== undefined ? { active: options.active } : {}),
      }),
    );
    const id = this.publicId(slot, tabId);
    // The extension reports the new tab in its next `state` (debounced), after answering. Until then the engine would take it for a closed tab
    await this.waitForTab(slot, tabId);
    return id;
  }

  async closeTab(tabId: number): Promise<void> {
    const { slot, tabId: tab, connection } = await this.usableTab(tabId);
    await slot.bridge.release(tab);
    await connection.request("closeTab", { tabId: tab });
    // As with `createTab`: until the next `state`, the tab would still be listed
    await this.waitForTab(slot, tab, 3000, false);
  }

  async activateTab(tabId: number): Promise<void> {
    const { tabId: tab, connection } = await this.usableTab(tabId);
    await connection.request("activateTab", { tabId: tab });
  }

  async groupTab(
    tabId: number,
    session: SessionGroupInfo | null,
    origin?: TabOrigin,
  ): Promise<void> {
    const { tabId: tab, connection } = await this.usableTab(tabId);
    await connection.request("groupTab", {
      tabId: tab,
      session,
      ...(origin ? { origin } : {}),
    });
  }

  noteActivity(sessionId: string, browser?: string): void {
    const slot = browser ? this.findBrowser(browser) : this.defaultSlot();
    slot?.connection?.send("activity", { sessionId }, () => {});
  }

  async cleanupSession(options: {
    browser: string;
    sessionId: string;
    reason: CleanupReason;
    action?: SessionCleanupAction;
  }): Promise<{ closedTabIds: number[]; ungroupedTabIds: number[] }> {
    const slot = this.findBrowser(options.browser);
    const connection = slot?.connection;
    if (!slot || !connection || connection.state.pairing !== "paired") {
      return { closedTabIds: [], ungroupedTabIds: [] };
    }
    const result = await connection.request("cleanupSession", {
      sessionId: options.sessionId,
      reason: options.reason,
      ...(options.action ? { action: options.action } : {}),
    });
    for (const chromeTabId of result.closedTabIds) {
      await slot.bridge.release(chromeTabId).catch(() => {});
    }
    if (result.closedTabIds.length > 0) {
      await Promise.all(
        result.closedTabIds.map((chromeTabId) =>
          this.waitForTab(slot, chromeTabId, 3000, false),
        ),
      );
    }
    return {
      closedTabIds: result.closedTabIds.map((id) => this.publicId(slot, id)),
      ungroupedTabIds: result.ungroupedTabIds.map((id) =>
        this.publicId(slot, id),
      ),
    };
  }

  /** Claims a tab: one its browser reports (waiting briefly for a tab it hasn't reported yet) */
  async page(tabId: number): Promise<Page> {
    const { slot, tabId: tab, connection } = await this.usableTab(tabId);
    if (!slot.tabs().some((other) => other.tabId === tab)) {
      await this.waitForTab(slot, tab, this.options.unknownTabWaitMs ?? 1000);
      if (slot.connection !== connection) {
        throw new Error(browserDisconnectedMessage(slot.label));
      }
      if (!slot.tabs().some((other) => other.tabId === tab)) {
        throw new Error(noSuchTabMessage(tabId, this.labelIfSeveral(slot)));
      }
    }
    const claimKey = `${slot.id}:${tab}`;
    const existingClaim = this.pageClaims.get(claimKey);
    if (existingClaim) {
      return await existingClaim;
    }
    const claimPromise = this.claimPage(slot, tab, connection).finally(() => {
      if (this.pageClaims.get(claimKey) === claimPromise) {
        this.pageClaims.delete(claimKey);
      }
    });
    this.pageClaims.set(claimKey, claimPromise);
    return await claimPromise;
  }

  private async claimPage(
    slot: BrowserSlot,
    tab: number,
    connection: ExtensionConnection,
  ): Promise<Page> {
    // The target can go before Playwright has its Page. Then the bridge either re-attaches it (a navigation that swapped the renderer), so claim it again (bounded), or lets it go, so fail now rather than wait out the timeout. Roll back `claim()` only when we created a fresh attachment so a failing concurrent caller never detaches an already-active page.
    slot.cancelIdleBrowserClose();
    for (let attempt = 0; attempt < MAX_PAGE_CLAIM_ATTEMPTS; attempt++) {
      const wasAlreadyClaimed = slot.bridge.isClaimed(tab);
      const targetInfo = await slot.bridge.claim(tab);
      const gone = slot.bridge.whenGone(tab);
      try {
        if (slot.connection !== connection) {
          throw new Error(browserDisconnectedMessage(slot.label));
        }
        await slot.browser();
        const page = await slot.waitForPage(targetInfo.targetId, gone);
        if (page) {
          return page;
        }
        if (slot.connection !== connection) {
          throw new Error(browserDisconnectedMessage(slot.label));
        }
        if (!slot.bridge.isClaimed(tab)) {
          throw new Error(TAB_DETACHED_MESSAGE);
        }
      } catch (error) {
        if (!wasAlreadyClaimed && slot.bridge.isClaimed(tab)) {
          await slot.bridge.release(tab).catch(() => {});
          slot.forgetTarget(targetInfo.targetId);
        }
        throw error;
      }
    }
    if (slot.bridge.isClaimed(tab)) {
      await slot.bridge.release(tab).catch(() => {});
    }
    throw new Error(TAB_DETACHED_MESSAGE);
  }

  async cdpSession(tabId: number): Promise<CDPSession> {
    const page = await this.page(tabId);
    return await page.context().newCDPSession(page);
  }

  async release(tabId: number): Promise<void> {
    const ref = this.refs.get(tabId);
    if (!ref || ref.tabId === RETIRED_TAB) {
      return;
    }
    const targetId = ref.slot.bridge.targetId(ref.tabId);
    await ref.slot.bridge.release(ref.tabId);
    ref.slot.forgetTarget(targetId);
  }

  isClaimed(tabId: number): boolean {
    const ref = this.refs.get(tabId);
    return ref?.slot.bridge.isClaimed(ref.tabId) ?? false;
  }

  /** Summary of debugger-attached / claimed tabs across all connected browsers (for diagnostics / `doctor`) */
  attachedTabs(): Array<{
    tabId: number;
    chromeTabId: number;
    browser: string;
    instanceId: string;
    url: string;
    title: string;
    claimed: boolean;
  }> {
    const result: Array<{
      tabId: number;
      chromeTabId: number;
      browser: string;
      instanceId: string;
      url: string;
      title: string;
      claimed: boolean;
    }> = [];
    for (const slot of this.connectedSlots()) {
      const seen = new Set<number>();
      for (const tab of slot.tabs()) {
        const claimed = slot.bridge.isClaimed(tab.tabId);
        if (tab.attached || claimed) {
          seen.add(tab.tabId);
          result.push({
            tabId: this.publicId(slot, tab.tabId),
            chromeTabId: tab.tabId,
            browser: slot.id,
            instanceId: slot.effectiveInstanceId,
            url: tab.url,
            title: tab.title,
            claimed,
          });
        }
      }
      for (const chromeTabId of slot.bridge.claimedTabs()) {
        if (seen.has(chromeTabId)) {
          continue;
        }
        result.push({
          tabId: this.publicId(slot, chromeTabId),
          chromeTabId,
          browser: slot.id,
          instanceId: slot.effectiveInstanceId,
          url: "",
          title: "",
          claimed: true,
        });
      }
    }
    return result;
  }

  // --- Lifecycle protection, debugger release, diagnostics & zero-CDP native ops ---

  async releaseTabDebugger(
    tabId: number,
    options?: { reason?: string },
  ): Promise<ReleaseTabDebuggerResult> {
    const ref = this.refs.get(tabId);
    if (!ref || ref.tabId === RETIRED_TAB) {
      return { tabId, detached: false };
    }
    const { slot, tabId: chromeTabId } = ref;
    const targetId = slot.bridge.targetId(chromeTabId);
    const hadLocal = await slot.bridge.releaseLocal(chromeTabId);
    slot.forgetTarget(targetId);

    const connection = slot.connection;
    if (
      !connection ||
      !connection.open ||
      connection.state.pairing !== "paired"
    ) {
      return { tabId, detached: hadLocal };
    }
    try {
      const result = await connection.request("releaseTabDebugger", {
        tabId: chromeTabId,
        ...(options?.reason ? { reason: options.reason } : {}),
      });
      return {
        tabId,
        detached: Boolean(result?.detached) || hadLocal,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/unknown request|unknown method/i.test(message)) {
        await connection
          .request("detach", { tabId: chromeTabId })
          .catch((detachErr) =>
            this.options.log(`Detaching tab ${chromeTabId}:`, detachErr),
          );
        return { tabId, detached: hadLocal };
      }
      this.options.log(`Releasing debugger on tab ${chromeTabId}:`, error);
      return { tabId, detached: hadLocal };
    }
  }

  async protectTab(
    tabId: number,
    options?: { autoDiscardable?: boolean },
  ): Promise<ProtectTabResult> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableTab(tabId);
    const stateTab = slot.tabs().find((tab) => tab.tabId === chromeTabId);
    const fallback = (): ProtectTabResult => ({
      tabId,
      autoDiscardable: stateTab?.autoDiscardable ?? true,
      discarded: false,
      frozen: stateTab?.frozen ?? false,
      active: stateTab?.active ?? false,
      windowState: "unknown",
    });
    if (!slot.supports(BG_PROTECT_CAPABILITY)) {
      return fallback();
    }
    try {
      const result = await connection.request("protectTab", {
        tabId: chromeTabId,
        ...(options?.autoDiscardable !== undefined
          ? { autoDiscardable: options.autoDiscardable }
          : {}),
      });
      return { ...result, tabId };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/unknown request|unknown method/i.test(message)) {
        return fallback();
      }
      throw error;
    }
  }

  async getDiagnostics(options?: {
    browser?: string;
    maxEvents?: number;
  }): Promise<BrowserDiagnosticsEntry[]> {
    const targets = options?.browser
      ? (() => {
          const found = this.findBrowser(options.browser);
          return found ? [found] : [];
        })()
      : this.slots;
    return await Promise.all(
      targets.map(async (slot): Promise<BrowserDiagnosticsEntry> => {
        const base = {
          id: slot.id,
          instanceId: slot.effectiveInstanceId,
          label: slot.label,
          connected: Boolean(slot.connection?.open),
        };
        const connection = slot.connection;
        if (!connection || !connection.open) {
          return { ...base, error: "Browser disconnected" };
        }
        if (!slot.supports(DIAGNOSTICS_CAPABILITY)) {
          return {
            ...base,
            error: `Extension does not advertise "${DIAGNOSTICS_CAPABILITY}" capability`,
          };
        }
        try {
          const diagnostics = await connection.request(
            "getDiagnostics",
            options?.maxEvents !== undefined
              ? { maxEvents: options.maxEvents }
              : {},
            5_000,
          );
          return { ...base, diagnostics };
        } catch (error) {
          return {
            ...base,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  }

  async nativeCaptureVisibleTab(
    tabId: number,
    options?: Omit<NativeCaptureVisibleTabParams, "tabId">,
  ): Promise<NativeCaptureVisibleTabResult> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableTab(tabId);
    if (!slot.supports(NATIVE_CAPTURE_CAPABILITY)) {
      return {
        ok: false,
        fallbackReason: "unsupported",
        message: `Extension does not advertise "${NATIVE_CAPTURE_CAPABILITY}" capability`,
      };
    }
    try {
      return await connection.request("nativeCaptureVisibleTab", {
        tabId: chromeTabId,
        ...(options?.format !== undefined ? { format: options.format } : {}),
        ...(options?.quality !== undefined ? { quality: options.quality } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/unknown request|unknown method/i.test(message)) {
        return { ok: false, fallbackReason: "unsupported", message };
      }
      return { ok: false, fallbackReason: "error", message };
    }
  }

  // --- Zero-debugger native extension operations (`nativeTabOps`) ---

  async nativeListTabs(options?: {
    instanceId?: string;
    sessionId?: string;
  }): Promise<NativeTabSummary[]> {
    if (options?.instanceId) {
      const { slot, connection } = await this.usableNativeSlot(
        options.instanceId,
      );
      try {
        const result = await this.withTransientRetry(() =>
          connection.request(
            "nativeListTabs",
            options.sessionId ? { sessionId: options.sessionId } : {},
          ),
        );
        return result.tabs.map((tab) => this.mapNativeTab(slot, tab));
      } catch (error) {
        throw classifyExtensionError(error);
      }
    }

    const slots = await this.usableNativeSlots();
    const settled = await Promise.allSettled(
      slots.map(async ({ slot, connection }) => {
        const result = await this.withTransientRetry(() =>
          connection.request(
            "nativeListTabs",
            options?.sessionId ? { sessionId: options.sessionId } : {},
            FANOUT_SLOT_TIMEOUT_MS,
          ),
        );
        return result.tabs.map((tab) => this.mapNativeTab(slot, tab));
      }),
    );
    const tabs: NativeTabSummary[] = [];
    let firstError: unknown;
    let succeeded = 0;
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i]!;
      if (item.status === "fulfilled") {
        succeeded++;
        tabs.push(...item.value);
      } else {
        firstError ??= item.reason;
        this.options.log(
          `nativeListTabs failed on ${slots[i]!.slot.id} (${slots[i]!.slot.label}):`,
          item.reason,
        );
      }
    }
    if (succeeded === 0 && firstError !== undefined) {
      throw classifyExtensionError(firstError);
    }
    return tabs;
  }

  async nativeGetTab(tabId: number): Promise<NativeTabSummary> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const { tab } = await this.withTransientRetry(() =>
        connection.request("nativeGetTab", {
          tabId: chromeTabId,
        }),
      );
      return this.mapNativeTab(slot, tab);
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeCreateTab(options: {
    url?: string;
    session: SessionGroupInfo;
    instanceId?: string;
    windowId?: number;
    newWindow?: boolean;
    active?: boolean;
    groupColor?: string;
    waitUntil?: NativeWaitUntil;
    timeoutMs?: number;
    netCapture?: NativeNetCaptureConfig;
    signal?: AbortSignal;
  }): Promise<{ tab: NativeTabSummary; redirectChain: string[] }> {
    const { slot, connection } = await this.usableNativeSlot(
      options.instanceId,
    );
    try {
      const result = await this.withTransientRetry(
        () =>
          connection.request(
            "nativeCreateTab",
            {
              ...(options.url !== undefined ? { url: options.url } : {}),
              session: options.session,
              ...(options.windowId !== undefined
                ? { windowId: options.windowId }
                : {}),
              ...(options.newWindow !== undefined
                ? { newWindow: options.newWindow }
                : {}),
              ...(options.active !== undefined
                ? { active: options.active }
                : {}),
              ...(options.groupColor !== undefined
                ? { groupColor: options.groupColor }
                : {}),
              ...(options.waitUntil !== undefined
                ? { waitUntil: options.waitUntil }
                : {}),
              ...(options.timeoutMs !== undefined
                ? { timeoutMs: options.timeoutMs }
                : {}),
              ...(options.netCapture !== undefined
                ? { netCapture: options.netCapture }
                : {}),
            },
            {
              timeoutMs: nativeRpcTimeout(options.timeoutMs),
              signal: options.signal,
            },
          ),
        options.signal,
      );
      const mapped = this.mapNativeTab(slot, {
        ...result.tab,
        origin: "ai",
        sessionId: result.tab.sessionId ?? options.session.id,
      });
      // Like `createTab()`, wait for the extension's debounced `state` event to report the new tab;
      // otherwise `tabClosed()` on the immediate next step would treat it as closed and drop it.
      await this.waitForTab(slot, result.tab.id);
      return { tab: mapped, redirectChain: result.redirectChain };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeNavigateTab(
    tabId: number,
    options: {
      url: string;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      netCapture?: NativeNetCaptureConfig;
      signal?: AbortSignal;
    },
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const result = await this.withTransientRetry(
        () =>
          connection.request(
            "nativeNavigateTab",
            {
              tabId: chromeTabId,
              url: options.url,
              ...(options.waitUntil !== undefined
                ? { waitUntil: options.waitUntil }
                : {}),
              ...(options.timeoutMs !== undefined
                ? { timeoutMs: options.timeoutMs }
                : {}),
              ...(options.netCapture !== undefined
                ? { netCapture: options.netCapture }
                : {}),
            },
            {
              timeoutMs: nativeRpcTimeout(options.timeoutMs),
              signal: options.signal,
            },
          ),
        options.signal,
      );
      return {
        tab: this.mapNativeTab(slot, result.tab),
        redirectChain: result.redirectChain,
      };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeReloadTab(
    tabId: number,
    options: {
      bypassCache?: boolean;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      netCapture?: NativeNetCaptureConfig;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const result = await this.withTransientRetry(
        () =>
          connection.request(
            "nativeReloadTab",
            {
              tabId: chromeTabId,
              ...(options.bypassCache !== undefined
                ? { bypassCache: options.bypassCache }
                : {}),
              ...(options.waitUntil !== undefined
                ? { waitUntil: options.waitUntil }
                : {}),
              ...(options.timeoutMs !== undefined
                ? { timeoutMs: options.timeoutMs }
                : {}),
              ...(options.netCapture !== undefined
                ? { netCapture: options.netCapture }
                : {}),
            },
            {
              timeoutMs: nativeRpcTimeout(options.timeoutMs),
              signal: options.signal,
            },
          ),
        options.signal,
      );
      return {
        tab: this.mapNativeTab(slot, result.tab),
        redirectChain: result.redirectChain,
      };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeActivateTab(
    tabId: number,
    options: { focusWindow?: boolean } = {},
  ): Promise<{ tab: NativeTabSummary }> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const { tab } = await this.withTransientRetry(() =>
        connection.request("nativeActivateTab", {
          tabId: chromeTabId,
          ...(options.focusWindow !== undefined
            ? { focusWindow: options.focusWindow }
            : {}),
        }),
      );
      return { tab: this.mapNativeTab(slot, tab) };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeCloseTab(tabId: number): Promise<{ closed: boolean }> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    const stateTab = slot.tabs().find((t) => t.tabId === chromeTabId);
    let origin: TabOrigin | undefined;
    if (stateTab) {
      // Authoritative state from the extension: an omitted origin means user-owned
      origin = stateTab.origin ?? "user";
    } else {
      origin = this.nativeTabOrigins.get(tabId);
      if (!origin) {
        try {
          const { tab } = await connection.request("nativeGetTab", {
            tabId: chromeTabId,
          });
          origin = tab.origin;
        } catch (error) {
          throw classifyExtensionError(error);
        }
      }
    }
    // Immutable safety invariant: never close user-owned tabs
    if (origin !== "ai") {
      this.nativeTabOrigins.set(tabId, "user");
      throw new UserTabProtectedError(tabId);
    }
    if (slot.bridge.isClaimed(chromeTabId)) {
      await slot.bridge.release(chromeTabId).catch(() => {});
    }
    try {
      const result = await connection.request("nativeCloseTab", {
        tabId: chromeTabId,
      });
      this.nativeTabOrigins.delete(tabId);
      if (result.closed) {
        // Like `closeTab()`, wait for the extension's debounced `state` event to drop the closed tab
        await this.waitForTab(slot, chromeTabId, 3000, false);
      }
      return result;
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeExecuteScript(
    tabId: number,
    options: {
      code: string;
      args?: unknown[];
      world?: NativeScriptWorld;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ value: unknown }> {
    const { tabId: chromeTabId, connection } =
      await this.usableNativeTab(tabId);
    try {
      return await this.withTransientRetry(
        () =>
          connection.request(
            "nativeExecuteScript",
            {
              tabId: chromeTabId,
              code: options.code,
              ...(options.args !== undefined ? { args: options.args } : {}),
              ...(options.world !== undefined ? { world: options.world } : {}),
              ...(options.timeoutMs !== undefined
                ? { timeoutMs: options.timeoutMs }
                : {}),
            },
            {
              timeoutMs: nativeRpcTimeout(options.timeoutMs),
              signal: options.signal,
            },
          ),
        options.signal,
      );
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeInteract(
    tabId: number,
    options: {
      action: NativeInteractAction;
      params?: Record<string, unknown>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ value: unknown }> {
    const { tabId: chromeTabId, connection } =
      await this.usableNativeTab(tabId);
    try {
      return await this.withTransientRetry(
        () =>
          connection.request(
            "nativeInteract",
            {
              tabId: chromeTabId,
              action: options.action,
              ...(options.params !== undefined
                ? { params: options.params }
                : {}),
              ...(options.timeoutMs !== undefined
                ? { timeoutMs: options.timeoutMs }
                : {}),
            },
            {
              timeoutMs: nativeRpcTimeout(options.timeoutMs),
              signal: options.signal,
            },
          ),
        options.signal,
      );
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeWait(
    tabId: number,
    options: {
      urlIncludes?: string;
      urlRegex?: string;
      selector?: string;
      text?: string;
      goneText?: string;
      netCaptureMatch?: string;
      world?: NativeScriptWorld;
      domQuiet?: number | NativeDomQuietConfig;
      timeoutMs?: number;
      pollMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    matched: boolean;
    tab: NativeTabSummary;
    capture?: NativeCapturedNetworkEntry;
    domQuiet?: NativeDomQuietState;
  }> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const result = await this.withTransientRetry(
        () =>
          connection.request(
            "nativeWait",
            {
              tabId: chromeTabId,
              ...(options.urlIncludes !== undefined
                ? { urlIncludes: options.urlIncludes }
                : {}),
              ...(options.urlRegex !== undefined
                ? { urlRegex: options.urlRegex }
                : {}),
              ...(options.selector !== undefined
                ? { selector: options.selector }
                : {}),
              ...(options.text !== undefined ? { text: options.text } : {}),
              ...(options.goneText !== undefined
                ? { goneText: options.goneText }
                : {}),
              ...(options.netCaptureMatch !== undefined
                ? { netCaptureMatch: options.netCaptureMatch }
                : {}),
              ...(options.world !== undefined ? { world: options.world } : {}),
              ...(options.domQuiet !== undefined
                ? { domQuiet: options.domQuiet }
                : {}),
              ...(options.timeoutMs !== undefined
                ? { timeoutMs: options.timeoutMs }
                : {}),
              ...(options.pollMs !== undefined
                ? { pollMs: options.pollMs }
                : {}),
            },
            {
              timeoutMs: nativeRpcTimeout(options.timeoutMs),
              signal: options.signal,
            },
          ),
        options.signal,
      );
      return {
        matched: result.matched,
        tab: this.mapNativeTab(slot, result.tab),
        ...(result.capture !== undefined ? { capture: result.capture } : {}),
        ...(result.domQuiet !== undefined ? { domQuiet: result.domQuiet } : {}),
      };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeNetArm(
    tabId: number,
    config: NativeNetCaptureConfig,
  ): Promise<{ armed: boolean; tabId: number }> {
    const { tabId: chromeTabId, connection } =
      await this.usableNativeTab(tabId);
    try {
      const result = await connection.request("nativeNetArm", {
        tabId: chromeTabId,
        config,
      });
      return { armed: result.armed, tabId };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeNetRead(
    tabId: number,
    options: {
      pattern?: string;
      sinceIndex?: number;
      consume?: boolean;
    } = {},
  ): Promise<{ entries: NativeCapturedNetworkEntry[]; total: number }> {
    const { tabId: chromeTabId, connection } =
      await this.usableNativeTab(tabId);
    try {
      return await connection.request("nativeNetRead", {
        tabId: chromeTabId,
        ...(options.pattern !== undefined ? { pattern: options.pattern } : {}),
        ...(options.sinceIndex !== undefined
          ? { sinceIndex: options.sinceIndex }
          : {}),
        ...(options.consume !== undefined ? { consume: options.consume } : {}),
      });
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeNetClear(
    tabId: number,
    options: { disarm?: boolean } = {},
  ): Promise<{ cleared: number; disarmed: boolean }> {
    const { tabId: chromeTabId, connection } =
      await this.usableNativeTab(tabId);
    try {
      return await connection.request("nativeNetClear", {
        tabId: chromeTabId,
        ...(options.disarm !== undefined ? { disarm: options.disarm } : {}),
      });
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  // --- Zero-debugger native window & tab-group operations (`windowOps`) ---

  async nativeListWindows(options?: {
    instanceId?: string;
    populateTabs?: boolean;
  }): Promise<NativeWindowSummary[]> {
    if (options?.instanceId) {
      const { slot, connection } = await this.usableWindowOpsSlot(
        options.instanceId,
      );
      try {
        const params =
          options.populateTabs !== undefined
            ? { populateTabs: options.populateTabs }
            : {};
        const result = await this.withTransientRetry(() =>
          connection.request("nativeListWindows", params),
        );
        return result.windows.map((win) => this.mapNativeWindow(slot, win));
      } catch (error) {
        throw classifyExtensionError(error);
      }
    }

    const slots = await this.usableWindowOpsSlots();
    const params =
      options?.populateTabs !== undefined
        ? { populateTabs: options.populateTabs }
        : {};
    const settled = await Promise.allSettled(
      slots.map(async ({ slot, connection }) => {
        const result = await this.withTransientRetry(() =>
          connection.request(
            "nativeListWindows",
            params,
            FANOUT_SLOT_TIMEOUT_MS,
          ),
        );
        return result.windows.map((win) => this.mapNativeWindow(slot, win));
      }),
    );
    const windows: NativeWindowSummary[] = [];
    let firstError: unknown;
    let succeeded = 0;
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i]!;
      if (item.status === "fulfilled") {
        succeeded++;
        windows.push(...item.value);
      } else {
        firstError ??= item.reason;
        this.options.log(
          `nativeListWindows failed on ${slots[i]!.slot.id} (${slots[i]!.slot.label}):`,
          item.reason,
        );
      }
    }
    if (succeeded === 0 && firstError !== undefined) {
      throw classifyExtensionError(firstError);
    }
    return windows;
  }

  async nativeCreateWindow(
    options: {
      url?: string;
      instanceId?: string;
      focused?: boolean;
      state?: "normal" | "minimized" | "maximized";
      incognito?: boolean;
      sessionId?: string;
      groupTitle?: string;
      groupColor?: string;
      left?: number;
      top?: number;
      width?: number;
      height?: number;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ window: NativeWindowSummary; tab?: NativeTabSummary }> {
    const { slot, connection } = await this.usableWindowOpsSlot(
      options.instanceId,
    );
    try {
      const result = await this.withTransientRetry(
        () =>
          connection.request(
            "nativeCreateWindow",
            {
              ...(options.url !== undefined ? { url: options.url } : {}),
              focused: options.focused ?? false,
              ...(options.state !== undefined ? { state: options.state } : {}),
              ...(options.incognito !== undefined
                ? { incognito: options.incognito }
                : {}),
              ...(options.sessionId !== undefined
                ? { sessionId: options.sessionId }
                : {}),
              ...(options.groupTitle !== undefined
                ? { groupTitle: options.groupTitle }
                : {}),
              ...(options.groupColor !== undefined
                ? { groupColor: options.groupColor }
                : {}),
              ...(options.left !== undefined ? { left: options.left } : {}),
              ...(options.top !== undefined ? { top: options.top } : {}),
              ...(options.width !== undefined ? { width: options.width } : {}),
              ...(options.height !== undefined
                ? { height: options.height }
                : {}),
              ...(options.waitUntil !== undefined
                ? { waitUntil: options.waitUntil }
                : {}),
              ...(options.timeoutMs !== undefined
                ? { timeoutMs: options.timeoutMs }
                : {}),
            },
            {
              timeoutMs: nativeRpcTimeout(options.timeoutMs),
              signal: options.signal,
            },
          ),
        options.signal,
      );
      const tab = result.tab
        ? this.mapNativeTab(slot, {
            ...result.tab,
            origin: "ai",
            ...(options.sessionId
              ? { sessionId: result.tab.sessionId ?? options.sessionId }
              : {}),
          })
        : undefined;
      if (result.tab) {
        await this.waitForTab(slot, result.tab.id);
      }
      return {
        window: this.mapNativeWindow(slot, result.window),
        ...(tab ? { tab } : {}),
      };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeCloseWindow(
    windowId: number,
    options: { instanceId?: string; forceAiOnly?: boolean } = {},
  ): Promise<{ closed: boolean; closedTabIds?: number[] }> {
    const { slot, connection } = await this.usableWindowOpsSlotForWindow(
      windowId,
      options.instanceId,
    );
    try {
      const result = await this.withTransientRetry(() =>
        connection.request("nativeCloseWindow", {
          windowId,
          forceAiOnly: options.forceAiOnly ?? true,
        }),
      );
      const closedTabIds = result.closedTabIds?.map((chromeTabId) => {
        const publicId = this.publicId(slot, chromeTabId);
        this.nativeTabOrigins.delete(publicId);
        return publicId;
      });
      return {
        closed: result.closed,
        ...(closedTabIds ? { closedTabIds } : {}),
      };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeUpdateWindow(
    windowId: number,
    options: {
      instanceId?: string;
      focused?: boolean;
      state?: "normal" | "minimized" | "maximized" | "fullscreen";
      left?: number;
      top?: number;
      width?: number;
      height?: number;
    },
  ): Promise<{ window: NativeWindowSummary }> {
    const { slot, connection } = await this.usableWindowOpsSlotForWindow(
      windowId,
      options.instanceId,
    );
    try {
      const result = await this.withTransientRetry(() =>
        connection.request("nativeUpdateWindow", {
          windowId,
          ...(options.focused !== undefined
            ? { focused: options.focused }
            : {}),
          ...(options.state !== undefined ? { state: options.state } : {}),
          ...(options.left !== undefined ? { left: options.left } : {}),
          ...(options.top !== undefined ? { top: options.top } : {}),
          ...(options.width !== undefined ? { width: options.width } : {}),
          ...(options.height !== undefined ? { height: options.height } : {}),
        }),
      );
      return { window: this.mapNativeWindow(slot, result.window) };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeListGroups(options?: {
    instanceId?: string;
    windowId?: number;
    sessionId?: string;
  }): Promise<NativeTabGroupSummary[]> {
    if (options?.instanceId) {
      const { slot, connection } = await this.usableWindowOpsSlot(
        options.instanceId,
      );
      try {
        const result = await this.withTransientRetry(() =>
          connection.request("nativeListGroups", {
            ...(options.windowId !== undefined
              ? { windowId: options.windowId }
              : {}),
            ...(options.sessionId !== undefined
              ? { sessionId: options.sessionId }
              : {}),
          }),
        );
        return result.groups.map((grp) => this.mapNativeGroup(slot, grp));
      } catch (error) {
        throw classifyExtensionError(error);
      }
    }

    const slots = await this.usableWindowOpsSlots();
    const settled = await Promise.allSettled(
      slots.map(async ({ slot, connection }) => {
        const result = await this.withTransientRetry(() =>
          connection.request(
            "nativeListGroups",
            {
              ...(options?.windowId !== undefined
                ? { windowId: options.windowId }
                : {}),
              ...(options?.sessionId !== undefined
                ? { sessionId: options.sessionId }
                : {}),
            },
            FANOUT_SLOT_TIMEOUT_MS,
          ),
        );
        return result.groups.map((grp) => this.mapNativeGroup(slot, grp));
      }),
    );
    const groups: NativeTabGroupSummary[] = [];
    let firstError: unknown;
    let succeeded = 0;
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i]!;
      if (item.status === "fulfilled") {
        succeeded++;
        groups.push(...item.value);
      } else {
        firstError ??= item.reason;
        this.options.log(
          `nativeListGroups failed on ${slots[i]!.slot.id} (${slots[i]!.slot.label}):`,
          item.reason,
        );
      }
    }
    if (succeeded === 0 && firstError !== undefined) {
      throw classifyExtensionError(firstError);
    }
    return groups;
  }

  async nativeUpdateGroup(
    groupId: number,
    options: {
      instanceId?: string;
      title?: string;
      color?: string;
      collapsed?: boolean;
    },
  ): Promise<{ group: NativeTabGroupSummary }> {
    const { slot, connection } = await this.usableWindowOpsSlotForGroup(
      groupId,
      options.instanceId,
    );
    try {
      const result = await this.withTransientRetry(() =>
        connection.request("nativeUpdateGroup", {
          groupId,
          ...(options.title !== undefined ? { title: options.title } : {}),
          ...(options.color !== undefined ? { color: options.color } : {}),
          ...(options.collapsed !== undefined
            ? { collapsed: options.collapsed }
            : {}),
        }),
      );
      return { group: this.mapNativeGroup(slot, result.group) };
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  on<E extends keyof BackendEvents>(
    event: E,
    listener: (data: BackendEvents[E]) => void,
  ): () => void {
    const listeners = this.listeners[event] as Set<
      (data: BackendEvents[E]) => void
    >;
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  /** Disconnects Playwright and the extensions (which reconnect to the next daemon) */
  async close(): Promise<void> {
    this.closing = true;
    await Promise.all(
      this.slots.map(async (slot) => {
        await slot.close();
        slot.connection?.close(
          RelayCloseCode.shuttingDown,
          "The daemon is exiting",
        );
      }),
    );
  }

  // --- Internals ---

  private emit<E extends keyof BackendEvents>(
    event: E,
    data: BackendEvents[E],
  ) {
    for (const listener of this.listeners[event] as Set<
      (data: BackendEvents[E]) => void
    >) {
      try {
        listener(data);
      } catch (error) {
        this.options.log(`Error in a ${event} listener:`, error);
      }
    }
  }

  private emitState() {
    this.emit("state", {
      tabs: this.tabs(),
      paused: this.paused,
      pairing: this.connectedSlots().some(
        (slot) => slot.connection!.state.pairing === "paired",
      )
        ? "paired"
        : "pending",
    });
  }

  private connectedSlots(): BrowserSlot[] {
    return this.slots.filter((slot) => slot.connection);
  }

  private slotOf(connection: ExtensionConnection): BrowserSlot | undefined {
    return this.slots.find((slot) => slot.connection === connection);
  }

  /** The browser's label while several are connected, for messages that name it */
  private labelIfSeveral(slot: BrowserSlot): string | undefined {
    return this.connectedSlots().length > 1 ? slot.label : undefined;
  }

  /** A message about one browser, prefixed with its label while several are connected */
  private named(slot: BrowserSlot, message: string): string {
    const label = this.labelIfSeveral(slot);
    return label ? `${label}: ${message}` : message;
  }

  private pairingMessage(slot: BrowserSlot): string {
    return pairingRequiredMessage(slot.connection?.pairingCode ?? undefined);
  }

  /** Removes all tab references and origin cache entries belonging to an evicted `BrowserSlot` */
  private purgeSlotRefs(slot: BrowserSlot) {
    for (const [publicId, ref] of this.refs) {
      if (ref.slot === slot) {
        this.refs.delete(publicId);
        this.nativeTabOrigins.delete(publicId);
      }
    }
    slot.publicIds.clear();
  }

  /** Bounds long-running memory by pruning oldest closed/retired tab mappings once closed entries exceed `maxClosedTabRefs` */
  private pruneStaleTabRefs() {
    const cap = this.options.maxClosedTabRefs ?? DEFAULT_MAX_CLOSED_TAB_REFS;
    if (cap <= 0) {
      return;
    }
    // Fast O(1) bailout when total refs are already well below the cap (avoids per-state Set allocations)
    if (this.refs.size <= cap && this.nativeTabOrigins.size <= cap) {
      return;
    }
    const openBySlot = new Map<BrowserSlot, Set<number>>();
    let openCount = 0;
    for (const slot of this.slots) {
      if (slot.connection) {
        const open = new Set(slot.tabs().map((tab) => tab.tabId));
        openBySlot.set(slot, open);
        openCount += open.size;
      }
    }
    const maxTotal = openCount + cap;
    if (this.refs.size <= maxTotal && this.nativeTabOrigins.size <= maxTotal) {
      return;
    }
    if (this.refs.size > maxTotal) {
      for (const [publicId, ref] of this.refs) {
        if (this.refs.size <= maxTotal) {
          break;
        }
        const openTabs = openBySlot.get(ref.slot);
        const isRetired = ref.tabId === RETIRED_TAB;
        const isClosedOnConnectedSlot =
          openTabs !== undefined &&
          !openTabs.has(ref.tabId) &&
          !ref.slot.bridge.isClaimed(ref.tabId);
        if (!isRetired && !isClosedOnConnectedSlot) {
          continue;
        }
        this.refs.delete(publicId);
        this.nativeTabOrigins.delete(publicId);
        if (
          !isRetired &&
          !ref.slot.unverified.has(ref.tabId) &&
          ref.slot.publicIds.get(ref.tabId) === publicId
        ) {
          ref.slot.publicIds.delete(ref.tabId);
        }
      }
    }
    if (this.nativeTabOrigins.size > maxTotal) {
      for (const publicId of this.nativeTabOrigins.keys()) {
        if (this.nativeTabOrigins.size <= maxTotal) {
          break;
        }
        const ref = this.refs.get(publicId);
        if (!ref || ref.tabId === RETIRED_TAB) {
          this.nativeTabOrigins.delete(publicId);
          continue;
        }
        const openTabs = openBySlot.get(ref.slot);
        if (openTabs !== undefined && !openTabs.has(ref.tabId)) {
          this.nativeTabOrigins.delete(publicId);
        }
      }
    }
  }

  /** The public ID of a browser's tab: its Chrome ID unless another browser's tab has that number already (or it belongs to a secondary slot after pruning), then a monotonically increasing spare one (`nextSpareId`). Issued once and kept */
  private publicId(slot: BrowserSlot, tabId: number): number {
    const known = slot.publicIds.get(tabId);
    if (known !== undefined) {
      return known;
    }
    let id = tabId;
    if (this.refs.has(id)) {
      while (this.refs.has(this.nextSpareId)) {
        this.nextSpareId++;
      }
      id = this.nextSpareId++;
    }
    slot.publicIds.set(tabId, id);
    this.refs.set(id, { slot, tabId });
    return id;
  }

  /** A public ID's tab, waiting (briefly) for an ID no browser reported yet */
  private async waitForRef(tabId: number): Promise<TabRef | undefined> {
    if (!this.refs.has(tabId) && this.connected) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timeout);
          off();
          resolve();
        };
        const timeout = setTimeout(done, this.options.unknownTabWaitMs ?? 1000);
        const off = this.on("state", () => {
          if (this.refs.has(tabId)) {
            done();
          }
        });
      });
    }
    return this.refs.get(tabId);
  }

  /** A tab's browser, connected and usable, or throws the message the model should see */
  private async usableTab(
    tabId: number,
  ): Promise<TabRef & { connection: ExtensionConnection }> {
    // A call right after the browser connected arrives before its first `state`, whose `hello` says `pending` for every browser
    await this.whenReady(tabId);
    const reason = this.unavailableReason();
    if (reason && !this.connected) {
      throw new Error(reason);
    }
    const ref = await this.waitForRef(tabId);
    if (!ref) {
      throw new Error(reason ?? noSuchTabMessage(tabId));
    }
    const { slot } = ref;
    if (slot.connection && !slot.stateReceived) {
      await this.whenReady(tabId);
    }
    const connection = slot.connection;
    if (!connection) {
      throw new Error(browserDisconnectedMessage(slot.label));
    }
    if (connection.state.pairing === "pending") {
      throw new Error(this.named(slot, this.pairingMessage(slot)));
    }
    if (connection.state.paused) {
      throw new Error(this.named(slot, PAUSED_MESSAGE));
    }
    return { ...ref, connection };
  }

  /** Best online usable fallback browser: focused last, else connected last */
  private fallbackSlot(): BrowserSlot | undefined {
    return this.connectedSlots()
      .filter((slot) => slot.usable)
      .sort(
        (a, b) =>
          (b.lastFocusedAt ?? 0) - (a.lastFocusedAt ?? 0) ||
          b.connectedAt - a.connectedAt,
      )[0];
  }

  /** Effective default slot: persisted global default if online & usable, else `fallbackSlot()` */
  private defaultSlot(): BrowserSlot | undefined {
    const persistedId = this.defaultInstance.instanceId;
    if (persistedId) {
      const persisted = this.connectedSlots().find(
        (slot) => slot.usable && slot.effectiveInstanceId === persistedId,
      );
      if (persisted) {
        return persisted;
      }
    }
    return this.fallbackSlot();
  }

  /** The browser `createTab()` opens in: `browser` (`instanceId`, slot `id`, or label), or by default `defaultSlot()`. Throws the message the model should see when it can't be used */
  private async usableSlot(browser?: string): Promise<BrowserSlot> {
    if (!browser) {
      await this.whenReady();
      const reason = this.unavailableReason();
      if (reason) {
        throw new Error(reason);
      }
      const slot = this.defaultSlot();
      if (!slot) {
        throw new Error(PAUSED_MESSAGE);
      }
      return slot;
    }
    await this.whenReady(undefined, { browser });
    const slot = this.resolveBrowserOrThrow(browser);
    const state = slot.connection?.state;
    if (!state) {
      const reason = this.unavailableReason();
      throw new Error(
        reason && !this.connected
          ? reason
          : browserDisconnectedMessage(slot.label),
      );
    }
    if (state.pairing === "pending" && !slot.stateReceived) {
      await this.whenReady(undefined, { browser });
    }
    const settled = slot.connection?.state;
    if (!settled) {
      throw new Error(browserDisconnectedMessage(slot.label));
    }
    if (settled.pairing === "pending") {
      throw new Error(this.named(slot, this.pairingMessage(slot)));
    }
    if (settled.paused) {
      throw new Error(this.named(slot, PAUSED_MESSAGE));
    }
    return slot;
  }

  private resolveBrowserOrThrow(selector: string): BrowserSlot {
    const found = this.findUniqueBrowserOrThrow(selector);
    if (!found) {
      throw new Error(noSuchBrowserMessage(selector));
    }
    return found;
  }

  private findUniqueBrowserOrThrow(
    selector: string,
    options?: { allowUnknownInstanceId?: boolean; openApi?: boolean },
  ): BrowserSlot | undefined {
    const trimmed = selector.trim();
    if (!trimmed) {
      return undefined;
    }
    const byInstance = this.slots.find((slot) => slot.instanceId === trimmed);
    if (byInstance) {
      return byInstance;
    }
    const byId = this.slots.find((slot) => slot.id === trimmed);
    if (byId) {
      return byId;
    }
    const lower = trimmed.toLowerCase();
    const byLabel = this.slots.filter(
      (slot) => slot.label.toLowerCase() === lower,
    );
    if (byLabel.length === 1) {
      return byLabel[0]!;
    }
    if (byLabel.length > 1) {
      const ids = byLabel.map((slot) => slot.effectiveInstanceId);
      const message = ambiguousBrowserMessage(selector, ids);
      if (options?.openApi) {
        throw new OpenApiError(409, "AMBIGUOUS_INSTANCE", message, {
          selector,
          instanceIds: ids,
        });
      }
      throw new Error(message);
    }
    if (options?.allowUnknownInstanceId) {
      return undefined;
    }
    return undefined;
  }

  private mapNativeTab(
    slot: BrowserSlot,
    tab: NativeTabInfo,
  ): NativeTabSummary {
    const publicTabId = this.publicId(slot, tab.id);
    const existingOrigin = this.nativeTabOrigins.get(publicTabId);
    if (existingOrigin !== "user") {
      this.nativeTabOrigins.set(publicTabId, tab.origin);
    }
    const effectiveOrigin = existingOrigin === "user" ? "user" : tab.origin;
    return {
      ...tab,
      id: publicTabId,
      tabId: publicTabId,
      origin: effectiveOrigin,
      browser: slot.id,
      instanceId: slot.effectiveInstanceId,
    };
  }

  private mapNativeWindow(
    slot: BrowserSlot,
    win: NativeWindowInfo,
  ): NativeWindowSummary {
    return {
      ...win,
      ...(win.activeTabId !== undefined
        ? { activeTabId: this.publicId(slot, win.activeTabId) }
        : {}),
      ...(win.tabIds !== undefined
        ? { tabIds: win.tabIds.map((id) => this.publicId(slot, id)) }
        : {}),
      browser: slot.id,
      instanceId: slot.effectiveInstanceId,
    };
  }

  private mapNativeGroup(
    slot: BrowserSlot,
    group: NativeTabGroupInfo,
  ): NativeTabGroupSummary {
    return {
      ...group,
      tabIds: group.tabIds.map((id) => this.publicId(slot, id)),
      browser: slot.id,
      instanceId: slot.effectiveInstanceId,
    };
  }

  private async withTransientRetry<T>(
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    let attempt = 0;
    for (;;) {
      try {
        return await fn();
      } catch (error) {
        if (
          signal?.aborted ||
          attempt >= TRANSIENT_RETRY_DELAYS_MS.length ||
          !(error instanceof ExtensionRpcError) ||
          error.retryable !== true
        ) {
          throw error;
        }
        const delayMs =
          typeof error.retryAfterMs === "number" &&
          Number.isFinite(error.retryAfterMs) &&
          error.retryAfterMs > 0
            ? Math.min(error.retryAfterMs, 1_000)
            : TRANSIENT_RETRY_DELAYS_MS[attempt]!;
        attempt++;
        await sleepWithSignal(delayMs, signal);
      }
    }
  }

  private async usableWindowOpsSlots(): Promise<
    Array<{ slot: BrowserSlot; connection: ExtensionConnection }>
  > {
    const slots = await this.usableSlotsForCapability(WINDOW_OPS_CAPABILITY);
    return slots;
  }

  private async usableWindowOpsSlot(browser?: string): Promise<{
    slot: BrowserSlot;
    connection: ExtensionConnection;
  }> {
    return await this.usableSlotForCapability(WINDOW_OPS_CAPABILITY, browser);
  }

  private async usableWindowOpsSlotForWindow(
    windowId: number,
    instanceId?: string,
  ): Promise<{ slot: BrowserSlot; connection: ExtensionConnection }> {
    if (instanceId) {
      return await this.usableWindowOpsSlot(instanceId);
    }
    await this.whenReady();
    const matched = this.connectedSlots().find(
      (slot) =>
        slot.usable &&
        (slot.windows().some((w) => w.windowId === windowId) ||
          slot.windowIds.has(windowId) ||
          slot.tabs().some((t) => t.windowId === windowId)),
    );
    if (matched) {
      if (!matched.supports(WINDOW_OPS_CAPABILITY)) {
        throw new ExtensionCapabilityMissingError(
          WINDOW_OPS_CAPABILITY,
          matched.label,
        );
      }
      return { slot: matched, connection: matched.connection! };
    }
    return await this.usableWindowOpsSlot(undefined);
  }

  private async usableWindowOpsSlotForGroup(
    groupId: number,
    instanceId?: string,
  ): Promise<{ slot: BrowserSlot; connection: ExtensionConnection }> {
    if (instanceId) {
      return await this.usableWindowOpsSlot(instanceId);
    }
    await this.whenReady();
    const matched = this.connectedSlots().find(
      (slot) => slot.usable && slot.groups().some((g) => g.groupId === groupId),
    );
    if (matched) {
      if (!matched.supports(WINDOW_OPS_CAPABILITY)) {
        throw new ExtensionCapabilityMissingError(
          WINDOW_OPS_CAPABILITY,
          matched.label,
        );
      }
      return { slot: matched, connection: matched.connection! };
    }
    return await this.usableWindowOpsSlot(undefined);
  }

  private async usableSlotsForCapability(capability: string): Promise<
    Array<{
      slot: BrowserSlot;
      connection: ExtensionConnection;
    }>
  > {
    await this.whenReady();
    const connected = this.connectedSlots();
    if (connected.length === 0) {
      throw new NoExtensionConnectedError(
        this.unavailableReason() ?? NO_EXTENSION_MESSAGE,
      );
    }
    const paired = connected.filter(
      (slot) => slot.connection!.state.pairing === "paired",
    );
    if (paired.length === 0) {
      throw new ExtensionNotPairedError(
        connected
          .map((slot) => this.named(slot, this.pairingMessage(slot)))
          .join("\n"),
      );
    }
    const usable = paired.filter((slot) => !slot.connection!.state.paused);
    if (usable.length === 0) {
      throw new ExtensionPausedError(PAUSED_MESSAGE);
    }
    const capable = usable.filter((slot) => slot.supports(capability));
    if (capable.length === 0) {
      throw new ExtensionCapabilityMissingError(capability, usable[0]?.label);
    }
    return capable.map((slot) => ({
      slot,
      connection: slot.connection!,
    }));
  }

  private async usableSlotForCapability(
    capability: string,
    browser?: string,
  ): Promise<{
    slot: BrowserSlot;
    connection: ExtensionConnection;
  }> {
    await this.whenReady(undefined, browser ? { browser } : undefined);
    let slot: BrowserSlot;
    if (!browser) {
      const connected = this.connectedSlots();
      if (connected.length === 0) {
        throw new NoExtensionConnectedError(
          this.unavailableReason() ?? NO_EXTENSION_MESSAGE,
        );
      }
      const paired = connected.filter(
        (other) => other.connection!.state.pairing === "paired",
      );
      if (paired.length === 0) {
        throw new ExtensionNotPairedError(
          connected
            .map((other) => this.named(other, this.pairingMessage(other)))
            .join("\n"),
        );
      }
      const def = this.defaultSlot();
      if (!def) {
        throw new ExtensionPausedError(PAUSED_MESSAGE);
      }
      slot = def;
    } else {
      const found = this.findUniqueBrowserOrThrow(browser, { openApi: true });
      if (!found) {
        throw new InstanceNotFoundError(browser);
      }
      slot = found;
      if (slot.connection && !slot.stateReceived) {
        await this.whenReady(undefined, { browser });
      }
      const state = slot.connection?.state;
      if (!state) {
        throw new BrowserDisconnectedError(
          browserDisconnectedMessage(slot.label),
        );
      }
      if (state.pairing === "pending") {
        throw new ExtensionNotPairedError(
          this.named(slot, this.pairingMessage(slot)),
        );
      }
      if (state.paused) {
        throw new ExtensionPausedError(this.named(slot, PAUSED_MESSAGE));
      }
    }
    if (!slot.supports(capability)) {
      throw new ExtensionCapabilityMissingError(capability, slot.label);
    }
    return { slot, connection: slot.connection! };
  }

  private async usableNativeSlots(): Promise<
    Array<{
      slot: BrowserSlot;
      connection: ExtensionConnection;
    }>
  > {
    return await this.usableSlotsForCapability(NATIVE_TAB_OPS_CAPABILITY);
  }

  private async usableNativeSlot(browser?: string): Promise<{
    slot: BrowserSlot;
    connection: ExtensionConnection;
  }> {
    return await this.usableSlotForCapability(
      NATIVE_TAB_OPS_CAPABILITY,
      browser,
    );
  }

  private async usableNativeTab(
    tabId: number,
  ): Promise<TabRef & { connection: ExtensionConnection }> {
    await this.whenReady(tabId);
    const connected = this.connectedSlots();
    if (connected.length === 0) {
      throw new NoExtensionConnectedError(
        this.unavailableReason() ?? NO_EXTENSION_MESSAGE,
      );
    }
    const ref = await this.waitForRef(tabId);
    if (!ref || ref.tabId === RETIRED_TAB) {
      throw new TabNotFoundError(tabId);
    }
    const { slot } = ref;
    if (slot.connection && !slot.stateReceived) {
      await this.whenReady(tabId);
    }
    const connection = slot.connection;
    if (!connection) {
      throw new BrowserDisconnectedError(
        browserDisconnectedMessage(slot.label),
      );
    }
    if (connection.state.pairing === "pending") {
      throw new ExtensionNotPairedError(
        this.named(slot, this.pairingMessage(slot)),
      );
    }
    if (connection.state.paused) {
      throw new ExtensionPausedError(this.named(slot, PAUSED_MESSAGE));
    }
    if (!slot.supports(NATIVE_TAB_OPS_CAPABILITY)) {
      throw new ExtensionCapabilityMissingError(
        NATIVE_TAB_OPS_CAPABILITY,
        slot.label,
      );
    }
    return { ...ref, connection };
  }

  /** Waits (briefly) until the browser reports the tab, or with `reported: false`, until it no longer does */
  private waitForTab(
    slot: BrowserSlot,
    tabId: number,
    timeoutMs = 3000,
    reported = true,
  ): Promise<void> {
    const settled = () =>
      slot.tabs().some((tab) => tab.tabId === tabId) === reported;
    if (settled()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timeout);
        off();
        resolve();
      };
      const timeout = setTimeout(done, timeoutMs);
      const off = this.on("state", () => {
        if (settled()) {
          done();
        }
      });
    });
  }
}

function nativeRpcTimeout(timeoutMs?: number): number {
  const base =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : 30_000;
  return Math.max(30_000, Math.min(base + 10_000, 5 * 60_000));
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new ExtensionRpcError("Request cancelled", {
              code: "CANCELLED",
              retryable: false,
            }),
      );
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new ExtensionRpcError("Request cancelled", {
              code: "CANCELLED",
              retryable: false,
            }),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
