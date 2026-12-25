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
  type NativeTabInfo,
  type NativeWaitUntil,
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
  isValidBrowserId,
  isValidInstanceId,
  pairingRequiredMessage,
} from "@browsermcp/protocol";

import type {
  BackendEvents,
  BackendTab,
  BrowserBackend,
  BrowserDiagnosticsEntry,
  BrowserSummary,
  DefaultInstanceRecord,
  DefaultInstanceUpdatedBy,
  NativeTabSummary,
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

  private async adopt(connection: ExtensionConnection) {
    const { hello } = connection;
    const { name, userAgent } = hello.browser;
    const instanceId = isValidInstanceId(hello.instanceId)
      ? hello.instanceId
      : undefined;
    const browserId = isValidBrowserId(hello.browserId)
      ? hello.browserId
      : undefined;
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
        this.dropStale(known, old);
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
            this.dropStale(other, old);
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
    const max = this.options.maxBrowsers ?? MAX_BROWSERS;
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
    slot ??= this.newSlot(name, userAgent);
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
    }
    for (const tab of state.tabs) {
      const publicTabId = this.publicId(slot, tab.tabId);
      if (tab.origin !== "ai" && this.nativeTabOrigins.has(publicTabId)) {
        // Keep daemon cache aligned when a tab is dragged out of its AI group
        this.nativeTabOrigins.set(publicTabId, "user");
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
  private dropStale(slot: BrowserSlot, connection: ExtensionConnection) {
    if (slot.connection !== connection) {
      return;
    }
    this.options.log(
      `${slot.id} stopped answering; its new connection replaces it`,
    );
    this.disconnected(slot, connection);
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
    // Forget the browsers away longest beyond `REMEMBERED_BROWSERS` (their tab IDs still fail as theirs)
    const away = this.slots
      .filter((slot) => !slot.connection)
      .sort((a, b) => a.disconnectedAt - b.disconnectedAt);
    for (const slot of away.slice(
      0,
      Math.max(0, this.slots.length + 1 - REMEMBERED_BROWSERS),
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
  private disconnected(slot: BrowserSlot, connection: ExtensionConnection) {
    if (slot.connection !== connection) {
      return;
    }
    slot.urlsWhenLeft = new Map(slot.tabs().map((tab) => [tab.tabId, tab.url]));
    slot.connection = null;
    slot.unconfirmed = false;
    slot.disconnectedAt = Date.now();
    slot.onDisconnected();
    slot.bridge.releaseAll("disconnected");
    // Release Playwright's `/cdp` instance while the extension is away; it reconnects lazily on next CDP demand
    void slot.closeBrowser();
    this.broadcastDefaultInstance();
    this.emit("connection", { connected: this.connected });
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
    }));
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
    const matched = this.findBrowser(trimmed);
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
    const ready = () => {
      if (this.closing) {
        return true;
      }
      const now = Date.now();
      const connected = this.connectedSlots();
      if (
        connected.length === 0 &&
        (this.lastProblem !== null ||
          (this.rejectedExtension?.id &&
            now - this.rejectedExtension.at < REJECTED_EXTENSION_MS))
      ) {
        return true;
      }
      const tabSlot = tabId == null ? undefined : this.refs.get(tabId)?.slot;
      if (tabSlot) {
        if (tabSlot.connection) {
          return tabSlot.stateReceived || now >= stateBy;
        }
        // The tab's browser went away a moment ago: it's expected back
        if (
          tabSlot.disconnectedAt > 0 &&
          now < tabSlot.disconnectedAt + grace
        ) {
          return false;
        }
        return true;
      }
      if (options?.browser) {
        const target = this.findBrowser(options.browser);
        if (target) {
          if (target.connection) {
            return target.stateReceived || now >= stateBy;
          }
          if (
            target.disconnectedAt > 0 &&
            now < target.disconnectedAt + grace
          ) {
            return false;
          }
          return true;
        }
        if (connected.some((other) => !other.stateReceived) && now < stateBy) {
          return false;
        }
        if (connected.length > 0) {
          return !this.slots.some(
            (other) =>
              !other.connection &&
              other.disconnectedAt > 0 &&
              now < other.disconnectedAt + grace,
          );
        }
        const expectedSince = Math.max(
          this.startedAt,
          ...this.slots.map((other) => other.disconnectedAt),
        );
        return now >= expectedSince + grace;
      }
      if (connected.length > 0) {
        // Track `stateReceived` independently per slot so one settled browser doesn't mask a second reconnecting browser
        return (
          connected.every((other) => other.stateReceived) || now >= stateBy
        );
      }
      const expectedSince = Math.max(
        this.startedAt,
        ...this.slots.map((other) => other.disconnectedAt),
      );
      return now >= expectedSince + grace;
    };
    if (ready()) {
      return;
    }
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) {
          return;
        }
        done = true;
        clearInterval(interval);
        offState();
        offConnection();
        resolve();
      };
      const check = () => {
        if (ready()) {
          finish();
        }
      };
      const offState = this.on("state", check);
      const offConnection = this.on("connection", check);
      const interval = setInterval(check, 50);
      check();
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
  }): Promise<number> {
    const slot = await this.usableSlot(options.browser);
    const connection = slot.connection!;
    const { tabId } = await connection.request("createTab", {
      url: options.url,
      session: options.session,
    });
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
    // The target can go before Playwright has its Page. Then the bridge either re-attaches it (a navigation that swapped the renderer), so claim it again (bounded), or lets it go, so fail now rather than wait out the timeout. Any failure after `claim()` rolls back the bridge attachment to prevent orphan `chrome.debugger` sessions.
    slot.cancelIdleBrowserClose();
    for (let attempt = 0; attempt < MAX_PAGE_CLAIM_ATTEMPTS; attempt++) {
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
        if (slot.bridge.isClaimed(tab)) {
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
        const result = await connection.request(
          "nativeListTabs",
          options.sessionId ? { sessionId: options.sessionId } : {},
        );
        return result.tabs.map((tab) => this.mapNativeTab(slot, tab));
      } catch (error) {
        throw classifyExtensionError(error);
      }
    }

    const slots = await this.usableNativeSlots();
    const lists = await Promise.all(
      slots.map(async ({ slot, connection }) => {
        try {
          const result = await connection.request(
            "nativeListTabs",
            options?.sessionId ? { sessionId: options.sessionId } : {},
          );
          return result.tabs.map((tab) => this.mapNativeTab(slot, tab));
        } catch (error) {
          throw classifyExtensionError(error);
        }
      }),
    );
    return lists.flat();
  }

  async nativeGetTab(tabId: number): Promise<NativeTabSummary> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const { tab } = await connection.request("nativeGetTab", {
        tabId: chromeTabId,
      });
      return this.mapNativeTab(slot, tab);
    } catch (error) {
      throw classifyExtensionError(error);
    }
  }

  async nativeCreateTab(options: {
    url?: string;
    session: SessionGroupInfo;
    instanceId?: string;
    groupColor?: string;
    waitUntil?: NativeWaitUntil;
    timeoutMs?: number;
    netCapture?: NativeNetCaptureConfig;
  }): Promise<{ tab: NativeTabSummary; redirectChain: string[] }> {
    const { slot, connection } = await this.usableNativeSlot(
      options.instanceId,
    );
    try {
      const result = await connection.request(
        "nativeCreateTab",
        {
          ...(options.url !== undefined ? { url: options.url } : {}),
          session: options.session,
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
        nativeRpcTimeout(options.timeoutMs),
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
    },
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const result = await connection.request(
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
        nativeRpcTimeout(options.timeoutMs),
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
    } = {},
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }> {
    const {
      slot,
      tabId: chromeTabId,
      connection,
    } = await this.usableNativeTab(tabId);
    try {
      const result = await connection.request(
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
        nativeRpcTimeout(options.timeoutMs),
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
      const { tab } = await connection.request("nativeActivateTab", {
        tabId: chromeTabId,
        ...(options.focusWindow !== undefined
          ? { focusWindow: options.focusWindow }
          : {}),
      });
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
    },
  ): Promise<{ value: unknown }> {
    const { tabId: chromeTabId, connection } =
      await this.usableNativeTab(tabId);
    try {
      return await connection.request(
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
        nativeRpcTimeout(options.timeoutMs),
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
    },
  ): Promise<{ value: unknown }> {
    const { tabId: chromeTabId, connection } =
      await this.usableNativeTab(tabId);
    try {
      return await connection.request(
        "nativeInteract",
        {
          tabId: chromeTabId,
          action: options.action,
          ...(options.params !== undefined ? { params: options.params } : {}),
          ...(options.timeoutMs !== undefined
            ? { timeoutMs: options.timeoutMs }
            : {}),
        },
        nativeRpcTimeout(options.timeoutMs),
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
      const result = await connection.request(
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
          ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
        },
        nativeRpcTimeout(options.timeoutMs),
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

  /** The public ID of a browser's tab: its Chrome ID unless another browser's tab has that number already, then a spare one (`nextSpareId`). Issued once and kept */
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
    const trimmed = selector.trim();
    if (!trimmed) {
      throw new Error(noSuchBrowserMessage(selector));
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
      throw new Error(
        ambiguousBrowserMessage(
          selector,
          byLabel.map((slot) => slot.effectiveInstanceId),
        ),
      );
    }
    throw new Error(noSuchBrowserMessage(selector));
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

  private async usableNativeSlots(): Promise<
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
    const nativeCapable = usable.filter((slot) =>
      slot.supports(NATIVE_TAB_OPS_CAPABILITY),
    );
    if (nativeCapable.length === 0) {
      throw new ExtensionCapabilityMissingError(
        NATIVE_TAB_OPS_CAPABILITY,
        usable[0]?.label,
      );
    }
    return nativeCapable.map((slot) => ({
      slot,
      connection: slot.connection!,
    }));
  }

  private async usableNativeSlot(browser?: string): Promise<{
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
      const found = this.findBrowser(browser);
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
    if (!slot.supports(NATIVE_TAB_OPS_CAPABILITY)) {
      throw new ExtensionCapabilityMissingError(
        NATIVE_TAB_OPS_CAPABILITY,
        slot.label,
      );
    }
    return { slot, connection: slot.connection! };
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
