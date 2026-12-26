import type { RawData, WebSocket } from "ws";

import type {
  BrowserInfo,
  ExtensionEvent,
  ExtensionRequestMap,
} from "@browsermcp/protocol";

import {
  CDP_TEARDOWN_TIMEOUT_MS,
  type ExtensionConnection,
} from "@/relay/extension-connection";
import type { Logger } from "@/utils/log";
import { errorMessage } from "@/utils/rpc";

type TargetInfo = ExtensionRequestMap["attach"]["result"]["targetInfo"];

/** A CDP frame between the bridge and its client (the daemon's Playwright) */
export type CdpMessage = {
  id?: number;
  sessionId?: string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string; code?: number };
};

/** A session the client has on a tab: Playwright's (announced with the tab) or a raw one from `Target.attachToTarget` (`cdpSession()`) */
type ClientSession = {
  id: string;
  target: Target;
  /** Domains this session enabled, so one session disabling a domain doesn't turn it off under another */
  domains: Set<string>;
  /** Whether this session actively started a `Page.startScreencast` wakeup/stream */
  screencast: boolean;
  /** The browser session (`Target.attachToBrowserTarget`) it was attached from, which gets its `Target.detachedFromTarget` */
  parentSessionId?: string;
};

type InFlightCommand = {
  fail: (error: Error) => void;
};

type PendingFrameTree = {
  promise: Promise<void>;
  resolve: () => void;
};

type InputFrameNudge = {
  waitingInputs: number;
  requestPending: boolean;
  nudgeCount: number;
  timer?: NodeJS.Timeout;
};

/** A claimed tab: the debugger is attached and Playwright sees it as a target */
type Target = {
  tabId: number;
  targetInfo: TargetInfo;
  /** Playwright's session, announced with `Target.attachedToTarget` */
  primary: ClientSession;
  sessions: Map<string, ClientSession>;
  /** Chrome's own child sessions (out-of-process iframes, workers), which pass through */
  childSessions: Set<string>;
  /** Safety fallback timers that unfreeze child targets paused with `waitingForDebugger` if the client never resumes them */
  pendingUnfreeze: Map<string, NodeJS.Timeout>;
  /** In-flight CDP commands for this target, rejected immediately if the target or extension drops */
  inFlight: Set<InFlightCommand>;
  /** Frame requests shared by inputs going to the same Chrome session */
  inputFrameNudges: Map<string | undefined, InputFrameNudge>;
  /** Last time this target was attached or handled a client CDP command */
  lastActivityAt: number;
  /** Resolves when the target goes away, for commands that failed with "Detached while handling command" */
  gone: Promise<void>;
  markGone: () => void;
};

export type BridgeOptions = {
  log: Logger;
  /** The connected extension, if any */
  extension(): ExtensionConnection | null;
  /** A claimed tab went away by something other than `release()` */
  onReleased(tabId: number, reason: string): void;
  /** Called once the bridge has no claimed or reattaching tabs left */
  onIdle?(): void;
  /** Delay before re-attaching after a detach other than `canceled_by_user` (Playwright's relay uses 150 ms) */
  reattachDelayMs?: number;
  /** Do not silently auto-reattach a detached tab that has been idle for at least this long (default: 30 s) */
  reattachIdleThresholdMs?: number;
  /** Max `requestAnimationFrame` nudges per stalled `Input.*` command (default: 10 = 5 s) */
  maxInputFrameNudges?: number;
  /** Backpressure ceiling on the `/cdp` client socket `bufferedAmount` before dropping high-noise events (default: 4 MiB) */
  clientMaxBufferedBytes?: number;
  /** Safety delay before force-resuming a `waitingForDebugger` child target if the client never sends `Runtime.runIfWaitingForDebugger` (default: 5 s) */
  childUnfreezeFallbackMs?: number;
};

const REATTACH_COOLDOWN_MS = 3000;
const DEFAULT_REATTACH_IDLE_THRESHOLD_MS = 30_000;

/** Detaches that mean the agent may not use the tab now: Cancel on the debugging bar, Stop (per tab), browser page or discarded tab (`not_allowed`), or extension-initiated circuit breaker / idle timeout / max-attached eviction. Other detaches re-attach */
const NO_REATTACH_REASONS = new Set([
  "canceled_by_user",
  "paused",
  "not_allowed",
  "timeout_circuit_breaker",
  "idle_timeout",
  "max_attached_evicted",
]);
const DETACH_GRACE_MS = 1000;
/**
 * How long an `Input.*` command may wait before the bridge asks the page for an animation frame, and how often it asks again while it waits. Chrome holds a `mouseMoved` (Playwright sends one before every click and hover) until the page's next frame, and a page that changes nothing schedules none: in headless Chromium under load, a mouse move waited 1–8 s and longer, and every one was answered right after a frame was requested. `requestAnimationFrame(() => {})` does nothing else in the page
 */
const INPUT_FRAME_NUDGE_MS = 500;
const MAX_INPUT_FRAME_NUDGES = 10;
const INPUT_FRAME_NUDGE_TIMEOUT_MS = 5_000;
const DEFAULT_CHILD_UNFREEZE_FALLBACK_MS = 5_000;
const DEFAULT_CLIENT_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const DEFAULT_BROWSER_CONTEXT_ID = "browsermcp-default";

/** Conservative default `Network.enable` buffer limits so Chromium does not retain 100 MiB per attached tab */
export const DEFAULT_NETWORK_BUFFER_LIMITS = {
  maxTotalBufferSize: 8 * 1024 * 1024,
  maxResourceBufferSize: 2 * 1024 * 1024,
  maxPostDataSize: 512 * 1024,
} as const;

/** High-volume non-structural CDP events that may be shed under `/cdp` WebSocket backpressure (never terminal lifecycle or ACK-throttled events) */
const DROPPABLE_NOISY_CDP_EVENTS = new Set([
  "Network.dataReceived",
  "Network.resourceChangedPriority",
  "Log.entryAdded",
  "Runtime.consoleAPICalled",
  "DOM.attributeModified",
  "DOM.characterDataModified",
]);

/**
 * The CDP bridge: a CDP endpoint for Playwright's `connectOverCDP` over the extension's `chrome.debugger`. It emulates `Browser.*` and `Target.*` (which `chrome.debugger` lacks), and only tabs claimed with `claim()` become targets. Target IDs are the real ones from the extension's `attach`
 */
export class CdpBridge {
  private client: WebSocket | null = null;
  private autoAttach = false;
  private targets = new Map<number, Target>();
  private claiming = new Map<number, Promise<Target>>();
  /** Tabs waiting to re-attach after a detach, which still count as claimed */
  private reattaching = new Map<number, Promise<Target | null>>();
  private lastReattach = new Map<number, number>();
  private sessions = new Map<string, ClientSession>();
  /** Sessions from `Target.attachToBrowserTarget` */
  private browserSessions = new Set<string>();
  private childSessionTargets = new Map<string, Target>();
  /** Per session (client or child): the pending `Page.getFrameTree` reply, which `Runtime.enable` waits for */
  private frameTrees = new Map<string, PendingFrameTree>();
  private nextSessionId = 1;
  private droppedNoisyEvents = 0;
  private lastBackpressureLogAt = 0;

  constructor(private readonly options: BridgeOptions) {}

  isClaimed(tabId: number): boolean {
    return this.targets.has(tabId) || this.reattaching.has(tabId);
  }

  claimedTabs(): number[] {
    return [...new Set([...this.targets.keys(), ...this.reattaching.keys()])];
  }

  /** Whether any tab is claimed, re-attaching, or currently mid-attach (`claiming`) */
  hasActiveOrPendingClaims(): boolean {
    return (
      this.targets.size > 0 ||
      this.reattaching.size > 0 ||
      this.claiming.size > 0
    );
  }

  targetId(tabId: number): string | undefined {
    return this.targets.get(tabId)?.targetInfo.targetId;
  }

  /** Resolves when the tab's current target goes away (at once if it has none): it was released, or it detached and is re-attaching as a new target */
  whenGone(tabId: number): Promise<void> {
    return this.targets.get(tabId)?.gone ?? Promise.resolve();
  }

  /** Attaches the debugger (if needed) and announces the tab to the client. Idempotent */
  async claim(tabId: number): Promise<TargetInfo> {
    const reattaching = this.reattaching.get(tabId);
    if (reattaching) {
      await reattaching;
    }
    const existing = this.targets.get(tabId);
    if (existing) {
      return existing.targetInfo;
    }
    let claiming = this.claiming.get(tabId);
    if (!claiming) {
      claiming = this.attach(tabId).finally(() => this.claiming.delete(tabId));
      this.claiming.set(tabId, claiming);
    }
    return (await claiming).targetInfo;
  }

  /** Releases local bridge/Playwright state for a tab without sending a `detach` RPC (used by `releaseTabDebugger`) */
  async releaseLocal(tabId: number): Promise<boolean> {
    const pending = this.claiming.get(tabId) ?? this.reattaching.get(tabId);
    const wasReattaching = this.reattaching.delete(tabId);
    await pending?.catch(() => {});
    if (!this.targets.has(tabId)) {
      if (wasReattaching) {
        this.notifyIdleIfEmpty();
      }
      return wasReattaching;
    }
    this.dropTarget(tabId, "released");
    return true;
  }

  /** Releases a claimed tab: the client sees it detach, and the debugger detaches. The tab stays open */
  async release(tabId: number): Promise<void> {
    const hadLocal = await this.releaseLocal(tabId);
    if (!hadLocal) {
      return;
    }
    await this.options
      .extension()
      ?.request("detach", { tabId })
      .catch((error) => this.options.log(`Detaching tab ${tabId}:`, error));
  }

  /** Forgets every claimed tab, e.g. when the extension disconnected (its attachments went with it) */
  releaseAll(reason: string) {
    if (reason === "disconnected") {
      this.lastReattach.clear();
    }
    for (const tabId of this.claimedTabs()) {
      this.reattaching.delete(tabId);
      if (this.targets.has(tabId)) {
        this.dropTarget(tabId, reason);
      }
      this.options.onReleased(tabId, reason);
    }
  }

  /** Closes any attached `/cdp` client socket cleanly (used when closing an idle Playwright instance) */
  detachClient() {
    const ws = this.client;
    if (!ws) {
      return;
    }
    this.client = null;
    this.autoAttach = false;
    this.browserSessions.clear();
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
      try {
        ws.close(1000, "Idle CDP client closed");
      } catch {
        // Ignore socket close errors
      }
    }
  }

  /** Accepts the client on `/cdp`. One at a time: a second one is refused */
  attachClient(ws: WebSocket) {
    if (this.client) {
      ws.close(1008, "Another CDP client is connected");
      return;
    }
    this.client = ws;
    ws.on("error", (error) =>
      this.options.log("CDP client socket error:", error),
    );
    ws.on("message", (data) => this.onClientMessage(data));
    ws.on("close", () => {
      if (this.client !== ws) {
        return;
      }
      this.client = null;
      this.autoAttach = false;
      this.browserSessions.clear();
      // A new client would enable domains Chrome already has on, and never get their initial events (e.g. execution contexts), so start over
      for (const tabId of this.claimedTabs()) {
        void this.release(tabId);
        this.options.onReleased(tabId, "disconnected");
      }
    });
  }

  /** Handles the extension's CDP events, detaches and state */
  onExtensionEvent(event: ExtensionEvent) {
    switch (event.type) {
      case "cdpEvent":
        this.onCdpEvent(event.data);
        return;
      case "detached":
        this.onDetached(event.data.tabId, event.data.reason);
        return;
      case "state": {
        const { tabs, paused } = event.data;
        const open = new Set(tabs.map((tab) => tab.tabId));
        for (const tabId of this.claimedTabs()) {
          if (paused || !open.has(tabId)) {
            this.reattaching.delete(tabId);
            const reason = paused ? "paused" : "closed";
            if (this.targets.has(tabId)) {
              this.dropTarget(tabId, reason);
            } else {
              this.notifyIdleIfEmpty();
            }
            this.options.onReleased(tabId, reason);
          }
        }
        return;
      }
      default:
        return;
    }
  }

  // --- Claiming ---

  private async attach(tabId: number): Promise<Target> {
    const extension = this.options.extension();
    if (!extension) {
      throw new Error("No browser is connected");
    }
    const { targetInfo } = await extension.request("attach", { tabId });
    // Another browser replaced this one meanwhile: its tab with this ID is another tab
    if (this.options.extension() !== extension) {
      throw new Error(
        "The browser disconnected from Browser MCP while handling the command",
      );
    }
    const existing = this.targets.get(tabId);
    if (existing) {
      return existing;
    }
    let markGone = () => {};
    const gone = new Promise<void>((resolve) => (markGone = resolve));
    const target = {
      tabId,
      targetInfo: {
        ...targetInfo,
        type: "page",
        browserContextId:
          targetInfo.browserContextId ?? DEFAULT_BROWSER_CONTEXT_ID,
      },
      sessions: new Map(),
      childSessions: new Set(),
      pendingUnfreeze: new Map(),
      inFlight: new Set(),
      inputFrameNudges: new Map(),
      lastActivityAt: Date.now(),
      gone,
      markGone,
    } as unknown as Target;
    target.primary = this.addSession(target);
    this.targets.set(tabId, target);
    if (this.autoAttach) {
      this.announce(target);
    }
    return target;
  }

  private addSession(target: Target, parentSessionId?: string): ClientSession {
    const session: ClientSession = {
      id: `browsermcp-${target.tabId}-${this.nextSessionId++}`,
      target,
      domains: new Set(),
      screencast: false,
      parentSessionId,
    };
    target.sessions.set(session.id, session);
    this.sessions.set(session.id, session);
    return session;
  }

  private announce(target: Target) {
    this.sendToClient({
      method: "Target.attachedToTarget",
      params: {
        sessionId: target.primary.id,
        targetInfo: { ...target.targetInfo, attached: true },
        waitingForDebugger: false,
      },
    });
  }

  /** Forgets a target and tells the client each of its sessions detached */
  private dropTarget(tabId: number, failReason?: string) {
    const target = this.targets.get(tabId);
    if (!target) {
      return;
    }
    this.targets.delete(tabId);
    for (const sessionId of target.inputFrameNudges.keys()) {
      this.stopInputFrameNudge(target, sessionId);
    }
    for (const timer of target.pendingUnfreeze.values()) {
      clearTimeout(timer);
    }
    target.pendingUnfreeze.clear();
    for (const child of target.childSessions) {
      this.childSessionTargets.delete(child);
      this.clearFrameTree(child);
    }
    const hadScreencast = [...target.sessions.values()].some(
      (session) => session.screencast,
    );
    const sessions = [...target.sessions.values()].reverse();
    for (const session of sessions) {
      this.sessions.delete(session.id);
      this.clearFrameTree(session.id);
      if (this.autoAttach || session !== target.primary) {
        this.sendToClient({
          sessionId: session.parentSessionId,
          method: "Target.detachedFromTarget",
          params: {
            sessionId: session.id,
            targetId: target.targetInfo.targetId,
          },
        });
      }
    }
    if (hadScreencast && failReason !== "disconnected") {
      const extension = this.options.extension();
      if (extension && extension.open !== false) {
        extension.send(
          "cdp",
          { tabId: target.tabId, method: "Page.stopScreencast" },
          () => {},
          CDP_TEARDOWN_TIMEOUT_MS,
        );
      }
    }
    // Fail-fast any commands still in flight on this target so none hang for 45s–5m
    const pending = [...target.inFlight];
    target.inFlight.clear();
    if (pending.length > 0) {
      if (failReason === "detached") {
        // Give Chrome's real in-transit error (e.g. "Target closed") a brief grace window before force-failing
        const error = new Error(
          "The tab detached from Browser MCP while handling the command",
        );
        const timer = setTimeout(() => {
          for (const command of pending) {
            command.fail(error);
          }
        }, DETACH_GRACE_MS);
        timer.unref?.();
      } else {
        const error = new Error(
          failReason === "disconnected"
            ? "The browser disconnected from Browser MCP while handling the command"
            : `The tab was ${failReason ?? "released"} while handling the command`,
        );
        for (const command of pending) {
          command.fail(error);
        }
      }
    }
    target.markGone();
    this.notifyIdleIfEmpty();
  }

  private notifyIdleIfEmpty() {
    if (this.targets.size === 0 && this.reattaching.size === 0) {
      this.options.onIdle?.();
    }
  }

  private clearFrameTree(key: string) {
    const pending = this.frameTrees.get(key);
    if (pending) {
      this.frameTrees.delete(key);
      pending.resolve();
    }
  }

  private onDetached(tabId: number, reason: string) {
    const target = this.targets.get(tabId);
    if (!target) {
      return;
    }
    const hadInFlight = target.inFlight.size > 0;
    const lastActivityAt = target.lastActivityAt;
    this.dropTarget(tabId, "detached");
    const last = this.lastReattach.get(tabId) ?? 0;
    const idleThresholdMs =
      this.options.reattachIdleThresholdMs ??
      DEFAULT_REATTACH_IDLE_THRESHOLD_MS;
    const clientConnected =
      this.client !== null && this.client.readyState === this.client.OPEN;
    const isIdle =
      !clientConnected ||
      (!hadInFlight &&
        idleThresholdMs > 0 &&
        Date.now() - lastActivityAt >= idleThresholdMs);
    if (
      NO_REATTACH_REASONS.has(reason) ||
      isIdle ||
      Date.now() - last < REATTACH_COOLDOWN_MS
    ) {
      this.options.onReleased(tabId, reason);
      return;
    }
    // Other detaches on actively used tabs (e.g. `target_closed` when a navigation swaps the renderer) re-attach, as a new target
    const now = Date.now();
    for (const [other, at] of this.lastReattach) {
      if (now - at >= REATTACH_COOLDOWN_MS) {
        this.lastReattach.delete(other);
      }
    }
    this.lastReattach.set(tabId, now);
    const entry = {} as { promise: Promise<Target | null> };
    entry.promise = (async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, this.options.reattachDelayMs ?? 150),
      );
      // Released (or the extension went away) in the meantime
      if (this.reattaching.get(tabId) !== entry.promise) {
        return null;
      }
      try {
        return await this.attach(tabId);
      } catch (error) {
        this.options.log(`Re-attaching tab ${tabId} failed:`, error);
        this.options.onReleased(tabId, reason);
        return null;
      } finally {
        if (this.reattaching.get(tabId) === entry.promise) {
          this.reattaching.delete(tabId);
          this.notifyIdleIfEmpty();
        }
      }
    })();
    this.reattaching.set(tabId, entry.promise);
  }

  // --- Events from the tab ---

  private unfreezeChildSession(
    tabId: number,
    childSessionId: string,
    detachAfter = false,
  ) {
    const extension = this.options.extension();
    if (!extension || extension.open === false) {
      return;
    }
    extension.send(
      "cdp",
      {
        tabId,
        sessionId: childSessionId,
        method: "Runtime.runIfWaitingForDebugger",
      },
      () => {
        if (!detachAfter) {
          return;
        }
        const current = this.options.extension();
        if (!current || current.open === false) {
          return;
        }
        current.send(
          "cdp",
          {
            tabId,
            method: "Target.detachFromTarget",
            params: { sessionId: childSessionId },
          },
          () => {},
          CDP_TEARDOWN_TIMEOUT_MS,
        );
      },
      CDP_TEARDOWN_TIMEOUT_MS,
    );
  }

  private clearChildUnfreeze(target: Target, childSessionId: string) {
    const timer = target.pendingUnfreeze.get(childSessionId);
    if (timer) {
      clearTimeout(timer);
      target.pendingUnfreeze.delete(childSessionId);
    }
  }

  private scheduleChildUnfreeze(target: Target, childSessionId: string) {
    this.clearChildUnfreeze(target, childSessionId);
    const delayMs =
      this.options.childUnfreezeFallbackMs ??
      DEFAULT_CHILD_UNFREEZE_FALLBACK_MS;
    if (delayMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      target.pendingUnfreeze.delete(childSessionId);
      if (
        !this.targets.has(target.tabId) ||
        !target.childSessions.has(childSessionId)
      ) {
        return;
      }
      this.options.log(
        `Child target ${childSessionId} on tab ${target.tabId} stayed waitingForDebugger for ${delayMs}ms; force-resuming`,
      );
      this.unfreezeChildSession(target.tabId, childSessionId, false);
    }, delayMs);
    timer.unref?.();
    target.pendingUnfreeze.set(childSessionId, timer);
  }

  private onCdpEvent({
    tabId,
    sessionId,
    method,
    params,
  }: {
    tabId: number;
    sessionId?: string;
    method: string;
    params?: unknown;
  }) {
    const target = this.targets.get(tabId);
    if (!target) {
      return;
    }
    // Drop orphan events from filtered (e.g. `chrome-extension://`) or already-detached child sessions
    if (sessionId && !target.childSessions.has(sessionId)) {
      return;
    }
    const eventParams = (params ?? {}) as Record<string, unknown>;
    const childSessionId =
      typeof eventParams.sessionId === "string"
        ? eventParams.sessionId
        : undefined;
    if (method === "Target.attachedToTarget" && childSessionId) {
      const targetInfo = eventParams.targetInfo as
        | { url?: unknown; type?: unknown }
        | undefined;
      const waitingForDebugger = eventParams.waitingForDebugger === true;
      const isExtensionChildTarget =
        typeof targetInfo?.url === "string" &&
        targetInfo.url.startsWith("chrome-extension://");
      // Never instrument third-party extension frames (e.g. uBlock Origin noopframe): unfreeze & detach immediately
      if (isExtensionChildTarget) {
        if (waitingForDebugger) {
          this.unfreezeChildSession(tabId, childSessionId, true);
        } else {
          const extension = this.options.extension();
          if (extension && extension.open !== false) {
            extension.send(
              "cdp",
              {
                tabId,
                method: "Target.detachFromTarget",
                params: { sessionId: childSessionId },
              },
              () => {},
              CDP_TEARDOWN_TIMEOUT_MS,
            );
          }
        }
        return;
      }
      target.childSessions.add(childSessionId);
      this.childSessionTargets.set(childSessionId, target);
      const clientReady =
        this.autoAttach &&
        this.client !== null &&
        this.client.readyState === this.client.OPEN;
      if (!clientReady) {
        if (waitingForDebugger) {
          this.unfreezeChildSession(tabId, childSessionId, false);
        }
        return;
      }
      if (waitingForDebugger) {
        this.scheduleChildUnfreeze(target, childSessionId);
      }
    } else if (method === "Target.detachedFromTarget" && childSessionId) {
      const wasTracked = target.childSessions.delete(childSessionId);
      this.childSessionTargets.delete(childSessionId);
      this.clearChildUnfreeze(target, childSessionId);
      this.clearFrameTree(childSessionId);
      this.stopInputFrameNudge(target, childSessionId);
      if (!wasTracked) {
        return;
      }
    }
    if (!this.autoAttach) {
      return;
    }
    if (sessionId) {
      this.sendToClient({ sessionId, method, params: eventParams });
      return;
    }
    for (const session of this.recipients(target, method)) {
      this.sendToClient({ sessionId: session.id, method, params: eventParams });
    }
  }

  /** A tab's events go to the sessions that enabled their domain, or to Playwright's when none did (domains without `enable`, `Target.*`, `Inspector.*`) */
  private recipients(target: Target, method: string): ClientSession[] {
    if (
      method === "Page.screencastFrame" ||
      method === "Page.screencastVisibilityChanged"
    ) {
      const screencasting = [...target.sessions.values()].filter(
        (session) => session.screencast,
      );
      if (screencasting.length > 0) {
        return screencasting;
      }
    }
    const domain = method.slice(0, method.indexOf("."));
    if (domain === "Target" || domain === "Inspector") {
      return [target.primary];
    }
    const sessions = [...target.sessions.values()].filter((session) =>
      session.domains.has(domain),
    );
    return sessions.length > 0 ? sessions : [target.primary];
  }

  // --- Commands from the client ---

  private onClientMessage(data: RawData) {
    let message: CdpMessage;
    try {
      message = JSON.parse(data.toString());
    } catch {
      return;
    }
    if (typeof message.id !== "number" || typeof message.method !== "string") {
      return;
    }
    const reply = (result: unknown) =>
      this.sendToClient({
        id: message.id,
        sessionId: message.sessionId,
        result: result ?? {},
      });
    const fail = (error: unknown) =>
      this.sendToClient({
        id: message.id,
        sessionId: message.sessionId,
        error: { message: errorMessage(error), code: -32000 },
      });
    try {
      if (message.sessionId && !this.browserSessions.has(message.sessionId)) {
        this.onSessionCommand(message, reply, fail);
      } else {
        this.onRootCommand(message, reply, fail);
      }
    } catch (error) {
      fail(error);
    }
  }

  private onRootCommand(
    message: CdpMessage,
    reply: (result: unknown) => void,
    fail: (error: unknown) => void,
  ) {
    const params = message.params ?? {};
    switch (message.method) {
      case "Browser.getVersion": {
        const browser: BrowserInfo | undefined =
          this.options.extension()?.hello.browser;
        reply({
          protocolVersion: "1.3",
          product: `Chrome/${browser?.version ?? "0.0.0.0"}`,
          revision: "",
          userAgent: browser?.userAgent ?? "Mozilla/5.0 Chrome",
          jsVersion: "",
        });
        return;
      }
      case "Browser.setDownloadBehavior":
      case "Target.setDiscoverTargets":
        reply({});
        return;
      case "Target.setAutoAttach": {
        // Announce the claimed tabs before replying, as Chrome does, so Playwright knows them once connected
        if (!this.autoAttach) {
          this.autoAttach = true;
          for (const target of this.targets.values()) {
            this.announce(target);
          }
        }
        reply({});
        return;
      }
      case "Target.getTargetInfo": {
        const targetId = params.targetId as string | undefined;
        if (!targetId) {
          reply({
            targetInfo: {
              targetId: "browser",
              type: "browser",
              title: "",
              url: "",
              attached: true,
              canAccessOpener: false,
            },
          });
          return;
        }
        const target = this.findTarget(targetId);
        if (!target) {
          fail(new Error(`No target with ID ${targetId}`));
          return;
        }
        reply({ targetInfo: { ...target.targetInfo, attached: true } });
        return;
      }
      case "Target.getTargets":
        reply({
          targetInfos: [...this.targets.values()].map((target) => ({
            ...target.targetInfo,
            attached: true,
          })),
        });
        return;
      case "Target.attachToTarget": {
        const target = this.findTarget(params.targetId as string);
        if (!target) {
          fail(new Error(`No target with ID ${String(params.targetId)}`));
          return;
        }
        reply({ sessionId: this.addSession(target, message.sessionId).id });
        return;
      }
      case "Target.attachToBrowserTarget": {
        // Playwright's `newCDPSession()` attaches to pages from a browser session of its own; commands on it are root commands
        const sessionId = `browsermcp-browser-${this.nextSessionId++}`;
        this.browserSessions.add(sessionId);
        reply({ sessionId });
        return;
      }
      case "Target.detachFromTarget": {
        const sessionId = params.sessionId as string;
        const session = this.sessions.get(sessionId);
        if (session && session !== session.target.primary) {
          this.removeSession(session);
        } else if (this.browserSessions.delete(sessionId)) {
          this.sendToClient({
            sessionId: message.sessionId,
            method: "Target.detachedFromTarget",
            params: { sessionId },
          });
        } else {
          const childTarget = this.childSessionTargets.get(sessionId);
          if (childTarget) {
            childTarget.childSessions.delete(sessionId);
            this.childSessionTargets.delete(sessionId);
            this.clearChildUnfreeze(childTarget, sessionId);
            this.clearFrameTree(sessionId);
            this.stopInputFrameNudge(childTarget, sessionId);
            const extension = this.options.extension();
            if (extension && extension.open !== false) {
              extension.send(
                "cdp",
                {
                  tabId: childTarget.tabId,
                  method: "Target.detachFromTarget",
                  params: { sessionId },
                },
                () => reply({}),
                CDP_TEARDOWN_TIMEOUT_MS,
              );
              return;
            }
          }
        }
        reply({});
        return;
      }
      case "Target.activateTarget": {
        const target = this.findTarget(params.targetId as string);
        const extension = this.options.extension();
        if (!target || !extension) {
          fail(new Error(`No target with ID ${String(params.targetId)}`));
          return;
        }
        extension
          .request("activateTab", { tabId: target.tabId })
          .then(() => reply({}), fail);
        return;
      }
      case "Target.closeTarget": {
        const target = this.findTarget(params.targetId as string);
        const extension = this.options.extension();
        if (!target || !extension) {
          reply({ success: false });
          return;
        }
        extension
          .request("closeTab", { tabId: target.tabId })
          .then(() => reply({ success: true }), fail);
        return;
      }
      case "Target.createTarget":
      case "Target.createBrowserContext":
        fail(
          new Error(
            `${message.method} isn't supported: the daemon opens tabs through the extension`,
          ),
        );
        return;
    }
    // Other browser-level commands (e.g. `Storage.getCookies`) go through the least-busy claimed tab, since `chrome.debugger` has no browser target
    let target: Target | undefined;
    for (const candidate of this.targets.values()) {
      if (
        !target ||
        candidate.inFlight.size < target.inFlight.size ||
        (candidate.inFlight.size === target.inFlight.size &&
          candidate.lastActivityAt > target.lastActivityAt)
      ) {
        target = candidate;
      }
    }
    if (!target) {
      fail(new Error(`${message.method} needs a claimed tab`));
      return;
    }
    this.forward(target, undefined, message, reply, fail);
  }

  private onSessionCommand(
    message: CdpMessage,
    reply: (result: unknown) => void,
    fail: (error: unknown) => void,
  ) {
    const sessionId = message.sessionId!;
    const method = message.method!;
    const session = this.sessions.get(sessionId);
    if (!session) {
      const target = this.childSessionTargets.get(sessionId);
      if (!target) {
        fail(new Error(`Session with given id not found: ${sessionId}`));
        return;
      }
      target.lastActivityAt = Date.now();
      if (method === "Runtime.runIfWaitingForDebugger") {
        this.clearChildUnfreeze(target, sessionId);
      }
      const effectiveMessage =
        method === "Network.enable"
          ? withDefaultNetworkBufferLimits(message)
          : message;
      this.forward(target, sessionId, effectiveMessage, reply, fail);
      return;
    }

    const target = session.target;
    target.lastActivityAt = Date.now();
    const [domain, command] = method.split(".") as [string, string];
    if (command === "enable") {
      const alreadyEnabled =
        domain === "Page" &&
        [...target.sessions.values()].some(
          (other) => other !== session && other.domains.has(domain),
        );
      session.domains.add(domain);
      if (alreadyEnabled) {
        reply({});
        return;
      }
    } else if (command === "disable") {
      session.domains.delete(domain);
      const stillUsed = [...target.sessions.values()].some((other) =>
        other.domains.has(domain),
      );
      if (stillUsed) {
        reply({});
        return;
      }
    }
    if (method === "Target.getTargetInfo" && !message.params?.targetId) {
      reply({ targetInfo: { ...target.targetInfo, attached: true } });
      return;
    }

    const explicit = message.params?.__browsermcpExplicit === true;
    let forwardedMessage =
      message.params && "__browsermcpExplicit" in message.params
        ? {
            ...message,
            params: Object.fromEntries(
              Object.entries(message.params).filter(
                ([key]) => key !== "__browsermcpExplicit",
              ),
            ),
          }
        : message;
    if (method === "Network.enable") {
      forwardedMessage = withDefaultNetworkBufferLimits(forwardedMessage);
    }

    // Strip Playwright's automatic media-query override on its primary session to avoid leaking automation fingerprints; explicit raw CDP sessions or marked calls pass through
    if (
      method === "Emulation.setEmulatedMedia" &&
      session === target.primary &&
      !explicit
    ) {
      reply({});
      return;
    }

    // Never let Playwright's internal `Page.bringToFront` steal focus from the user's active window/tab; managed background tabs return `{}` no-op unless explicitly marked
    if (method === "Page.bringToFront" && !explicit) {
      const tabState = this.options
        .extension()
        ?.state?.tabs.find((tab) => tab.tabId === target.tabId);
      if (session === target.primary || !tabState?.active) {
        reply({});
        return;
      }
    }

    // Track screencast ownership so `Page.screencastFrame` always routes back to the requesting session (even without `Page.enable`)
    if (method === "Page.startScreencast") {
      session.screencast = true;
    } else if (method === "Page.stopScreencast") {
      session.screencast = false;
      const stillScreencasting = [...target.sessions.values()].some(
        (other) => other.screencast,
      );
      if (stillScreencasting) {
        reply({});
        return;
      }
    }

    this.forward(target, undefined, forwardedMessage, reply, fail);
  }

  private stopInputFrameNudge(target: Target, sessionId: string | undefined) {
    clearInterval(target.inputFrameNudges.get(sessionId)?.timer);
    target.inputFrameNudges.delete(sessionId);
  }

  private watchInputForFrame(
    target: Target,
    sessionId: string | undefined,
    extension: ExtensionConnection,
  ): () => void {
    const maxNudges =
      this.options.maxInputFrameNudges ?? MAX_INPUT_FRAME_NUDGES;
    const nudges = target.inputFrameNudges;
    const nudge = nudges.get(sessionId) ?? {
      waitingInputs: 0,
      requestPending: false,
      nudgeCount: 0,
    };
    nudges.set(sessionId, nudge);
    nudge.waitingInputs++;

    if (!nudge.timer) {
      nudge.timer = setInterval(() => {
        if (
          this.options.extension() !== extension ||
          extension.open === false
        ) {
          this.stopInputFrameNudge(target, sessionId);
          return;
        }
        if (nudge.nudgeCount >= maxNudges) {
          clearInterval(nudge.timer);
          nudge.timer = undefined;
          return;
        }
        // A slow renderer can stall the frame request itself. Don't queue another behind it.
        if (nudge.requestPending) return;
        nudge.requestPending = true;
        nudge.nudgeCount++;
        extension.send(
          "cdp",
          {
            tabId: target.tabId,
            sessionId,
            method: "Runtime.evaluate",
            params: { expression: "void requestAnimationFrame(() => {})" },
          },
          () => {
            nudge.requestPending = false;
            if (nudge.waitingInputs === 0 && nudges.get(sessionId) === nudge) {
              nudges.delete(sessionId);
            }
          },
          INPUT_FRAME_NUDGE_TIMEOUT_MS,
        );
      }, INPUT_FRAME_NUDGE_MS);
      nudge.timer.unref?.();
    }

    return () => {
      if (--nudge.waitingInputs === 0) {
        clearInterval(nudge.timer);
        nudge.timer = undefined;
        nudge.nudgeCount = 0;
        if (!nudge.requestPending && nudges.get(sessionId) === nudge) {
          nudges.delete(sessionId);
        }
      }
    };
  }

  /** Sends a command to the tab (or one of its child sessions) through the extension */
  private forward(
    target: Target,
    childSessionId: string | undefined,
    message: CdpMessage,
    reply: (result: unknown) => void,
    fail: (error: unknown) => void,
  ) {
    const extension = this.options.extension();
    if (!extension || extension.open === false) {
      fail(new Error("No browser is connected"));
      return;
    }
    const key = message.sessionId ?? "";
    let settled = false;
    let stopWatchingInput: (() => void) | undefined;
    const [baseReply, baseFail] = [reply, fail];
    const cleanup = () => {
      stopWatchingInput?.();
      target.inFlight.delete(inFlight);
    };
    const inFlight: InFlightCommand = {
      fail: (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        baseFail(error);
      },
    };
    target.inFlight.add(inFlight);

    reply = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      baseReply(result);
    };
    fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      baseFail(error);
    };

    const send = () => {
      if (settled) {
        return;
      }
      if (
        !this.targets.has(target.tabId) ||
        this.options.extension() !== extension ||
        extension.open === false
      ) {
        fail(
          new Error(
            "The browser disconnected from Browser MCP while handling the command",
          ),
        );
        return;
      }
      if (message.method?.startsWith("Input.")) {
        stopWatchingInput = this.watchInputForFrame(
          target,
          childSessionId,
          extension,
        );
      }
      extension.send(
        "cdp",
        {
          tabId: target.tabId,
          sessionId: childSessionId,
          method: message.method!,
          params: message.params,
        },
        (error, result) => {
          if (!error) {
            reply(result);
            return;
          }
          if (
            /Detached while handling command/i.test(error.message) &&
            this.options.extension()?.open !== false
          ) {
            // Remove from target.inFlight so dropTarget's fail-fast doesn't overwrite Chrome's original error before Target.detachedFromTarget arrives
            target.inFlight.delete(inFlight);
            // Let the detach arrive first, so Playwright sees the page go away rather than a failed command
            void Promise.race([
              target.gone,
              new Promise((resolve) => setTimeout(resolve, DETACH_GRACE_MS)),
            ]).then(() => fail(error));
            return;
          }
          fail(error);
        },
      );
    };

    if (message.method === "Page.getFrameTree") {
      let delivered = () => {};
      const promise = new Promise<void>((resolve) => (delivered = resolve));
      const pending: PendingFrameTree = { promise, resolve: delivered };
      this.frameTrees.set(key, pending);
      const done = () => {
        if (this.frameTrees.get(key) === pending) {
          this.frameTrees.delete(key);
        }
        delivered();
      };
      const originalReply = reply;
      const originalFail = fail;
      reply = (result) => {
        originalReply(result);
        done();
      };
      fail = (error) => {
        originalFail(error);
        done();
      };
    }
    // Chrome reports existing execution contexts on `Runtime.enable`. Through the extension they could overtake the frame tree, and Playwright drops contexts of frames it doesn't know yet
    const frameTree =
      message.method === "Runtime.enable"
        ? this.frameTrees.get(key)
        : undefined;
    if (frameTree) {
      void frameTree.promise.then(send);
    } else {
      send();
    }
  }

  private removeSession(session: ClientSession) {
    const target = session.target;
    target.sessions.delete(session.id);
    this.sessions.delete(session.id);
    this.clearFrameTree(session.id);
    const extension = this.options.extension();
    if (session.screencast) {
      session.screencast = false;
      const stillScreencasting = [...target.sessions.values()].some(
        (other) => other.screencast,
      );
      if (!stillScreencasting && extension && extension.open !== false) {
        extension.send(
          "cdp",
          { tabId: target.tabId, method: "Page.stopScreencast" },
          () => {},
          CDP_TEARDOWN_TIMEOUT_MS,
        );
      }
    }
    for (const domain of session.domains) {
      const stillUsed = [...target.sessions.values()].some((other) =>
        other.domains.has(domain),
      );
      if (!stillUsed && extension && extension.open !== false) {
        extension.send(
          "cdp",
          { tabId: target.tabId, method: `${domain}.disable` },
          () => {},
          CDP_TEARDOWN_TIMEOUT_MS,
        );
      }
    }
    this.sendToClient({
      sessionId: session.parentSessionId,
      method: "Target.detachedFromTarget",
      params: { sessionId: session.id, targetId: target.targetInfo.targetId },
    });
  }

  private findTarget(targetId: string): Target | undefined {
    for (const target of this.targets.values()) {
      if (target.targetInfo.targetId === targetId) {
        return target;
      }
    }
    return undefined;
  }

  private sendToClient(message: CdpMessage) {
    const client = this.client;
    if (!client || client.readyState !== client.OPEN) {
      return;
    }
    const maxBufferedBytes =
      this.options.clientMaxBufferedBytes ?? DEFAULT_CLIENT_MAX_BUFFERED_BYTES;
    if (
      message.id === undefined &&
      message.method !== undefined &&
      DROPPABLE_NOISY_CDP_EVENTS.has(message.method) &&
      maxBufferedBytes > 0 &&
      (client.bufferedAmount ?? 0) > maxBufferedBytes
    ) {
      this.droppedNoisyEvents++;
      const now = Date.now();
      if (now - this.lastBackpressureLogAt >= 10_000) {
        this.lastBackpressureLogAt = now;
        this.options.log(
          `CDP client backpressure (${client.bufferedAmount} bytes buffered); dropped ${this.droppedNoisyEvents} noisy event(s), latest ${message.method}`,
        );
      }
      return;
    }
    try {
      client.send(JSON.stringify(message));
    } catch (error) {
      this.options.log("Failed sending CDP message to client:", error);
    }
  }
}

function withDefaultNetworkBufferLimits(message: CdpMessage): CdpMessage {
  const params = message.params ?? {};
  return {
    ...message,
    params: {
      ...DEFAULT_NETWORK_BUFFER_LIMITS,
      ...params,
    },
  };
}
