import { type Browser, browser } from "wxt/browser";

import type { ExtensionRequestMap } from "@browsermcp/protocol";

import { type FrameScan, removeExtensionFrames } from "../frames";
import { attachedTabIdsItem } from "../storage";
import type { DiagnosticEventInput } from "./diagnostics";

/** The CDP version `debugger.attach()` asks for */
const PROTOCOL_VERSION = "1.3";

/** Control / reset CDP commands (`Target.getTargetInfo`, `Emulation.*`, `*.disable`, etc.) */
const CONTROL_TIMEOUT_MS = 3_000;

/** Best-effort teardown reset timeout before `chrome.debugger.detach()` */
const TEARDOWN_TIMEOUT_MS = 500;

/** How long an `Input.*` command may take. In a tab Chrome isn't rendering (a background tab without focus emulation) it never answers, and its input lands later, when the tab is shown */
const INPUT_TIMEOUT_MS = 5_000;

/** Default timeout for ordinary CDP commands so hung tabs never leak pending commands forever */
const DEFAULT_CDP_TIMEOUT_MS = 30_000;

/** Timeout for slower CDP commands (`Runtime.evaluate`, screenshots, navigation, PDF) */
const SLOW_CDP_TIMEOUT_MS = 60_000;

/** Consecutive timeouts on the same tab before the circuit breaker detaches it */
const MAX_CONSECUTIVE_TIMEOUTS = 3;

/** Safety-net idle auto-detach window on the extension side (5 minutes without CDP activity) */
const DEFAULT_IDLE_DETACH_MS = 5 * 60_000;

/** Max simultaneously attached tabs per browser instance before evicting the least-recently-used tab */
const DEFAULT_MAX_ATTACHED_TABS = 8;

/** Probe timeout when verifying a persisted `chrome.debugger` session across MV3 service worker restarts */
const RECOVER_PROBE_TIMEOUT_MS = 1_500;

/** Global LRU bounds for `#trackedFrames` so long-running browsers never grow unbounded memory */
const MAX_TRACKED_TABS = 20;
const MAX_TRACKED_FRAMES_PER_TAB = 50;

const SLOW_CDP_METHODS = new Set([
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Runtime.awaitPromise",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Page.navigate",
  "Page.reload",
]);

function isControlCdpMethod(method: string): boolean {
  return (
    method === "Target.getTargetInfo" ||
    method === "Target.setAutoAttach" ||
    method === "Page.stopScreencast" ||
    method === "Input.setIgnoreInputEvents" ||
    method.startsWith("Emulation.") ||
    method.endsWith(".disable")
  );
}

/** Extensions whose frames on pages (e.g. a password manager's inline menu) commonly block `debugger.attach()`, by Chrome Web Store ID */
const KNOWN_EXTENSIONS: Record<string, string> = {
  aeblfdkhhhdcdjpifhhbdiojplfjncoa: "1Password",
  nngceckbapebfimnlniiiahkandclblb: "Bitwarden",
  hdokiejnpimakedhajhdlcegeplioahd: "LastPass",
  fdjamakpfbbddfjaooikfcpapjohcfmg: "Dashlane",
  kbfnbcaeplbcioakkpcpgfkobkghlhen: "Grammarly",
};

type Listeners = {
  /** A CDP event from an attached tab or one of its child sessions */
  onEvent: (event: {
    tabId: number;
    sessionId?: string;
    method: string;
    params?: unknown;
  }) => void;
  /** The browser detached a tab (closed, DevTools opened, Cancel on the debugging bar), not `detach()` */
  onDetach: (tabId: number, reason: string) => void;
  /** The set of attached tabs changed */
  onChange: () => void;
  /** Optional diagnostics sink */
  onDiagnostic?: (event: DiagnosticEventInput) => void;
};

type TrackedFrame = {
  initialUrl: string;
  currentUrl: string;
  redirected: boolean;
};

/**
 * Manages the tabs `chrome.debugger` is attached to. Persists attached tab IDs to `chrome.storage.session` so MV3 service worker restarts can probe/recover live extension sessions seamlessly (avoiding infobar flicker) or cleanly detach stale ones without ever touching user DevTools. Attaches only when the daemon asks (`attach`), never because a tab is listed or grouped.
 */
export class DebuggerSessions {
  readonly #attached = new Set<number>();
  /** Bumped by `detachAll()`, so an attach that was under way then doesn't stay */
  #generation = 0;
  /** Each tab's `Input.*` commands, run one at a time */
  readonly #inputQueues = new Map<number, Promise<unknown>>();
  /** In-flight CDP command rejectors per tab, rejected immediately when the tab detaches or is replaced */
  readonly #inflight = new Map<number, Set<(error: Error) => void>>();
  /** Tabs being let go of because Chrome refused their commands (`#releaseBlocked()`) */
  readonly #releasing = new Map<number, Promise<void>>();
  /** Tabs whose session Chrome wouldn't let go of (`#releaseBlocked()`), with how many retries have been attempted. `attach()` and `detachAll()` try too */
  readonly #stuck = new Map<number, number>();
  /** Pending retry timers for `#stuck` tabs so they can be canceled cleanly on close/stop */
  readonly #stuckTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Stuck tabs that should emit `onDetach("target_closed")` once actually released */
  readonly #stuckNotifyDetach = new Set<number>();
  /** Last CDP activity timestamp per attached tab (for idle auto-detach and LRU eviction) */
  readonly #lastActivityAt = new Map<number, number>();
  /** Per-tab idle auto-detach timers */
  readonly #idleTimers = new Map<number, ReturnType<typeof setTimeout>>();
  /** Consecutive command timeout counter per attached tab for circuit breaking */
  readonly #consecutiveTimeouts = new Map<number, number>();
  /** In-memory bounded LRU (lost on MV3 service worker restart): subframe URLs seen via `webNavigation`, so `removeExtensionFrames()` can still find iframes redirected to another extension whose DOM `src` kept the original URL */
  readonly #trackedFrames = new Map<number, Map<number, TrackedFrame>>();
  /** Serializes writes to `attachedTabIdsItem` in `storage.session` */
  #persistQueue: Promise<void> = Promise.resolve();
  readonly #listeners: Listeners;
  readonly #controlTimeoutMs: number;
  readonly #teardownTimeoutMs: number;
  readonly #inputTimeoutMs: number;
  readonly #defaultCdpTimeoutMs: number;
  readonly #slowCdpTimeoutMs: number;
  readonly #maxConsecutiveTimeouts: number;
  readonly #idleDetachMs: number;
  readonly #maxAttachedTabs: number;
  readonly #recoverProbeTimeoutMs: number;

  constructor(
    listeners: Listeners,
    options: {
      controlTimeoutMs?: number;
      teardownTimeoutMs?: number;
      inputTimeoutMs?: number;
      defaultCdpTimeoutMs?: number;
      slowCdpTimeoutMs?: number;
      maxConsecutiveTimeouts?: number;
      idleDetachMs?: number;
      maxAttachedTabs?: number;
      recoverProbeTimeoutMs?: number;
    } = {},
  ) {
    this.#listeners = listeners;
    this.#controlTimeoutMs = options.controlTimeoutMs ?? CONTROL_TIMEOUT_MS;
    this.#teardownTimeoutMs = options.teardownTimeoutMs ?? TEARDOWN_TIMEOUT_MS;
    this.#inputTimeoutMs = options.inputTimeoutMs ?? INPUT_TIMEOUT_MS;
    this.#defaultCdpTimeoutMs =
      options.defaultCdpTimeoutMs ?? DEFAULT_CDP_TIMEOUT_MS;
    this.#slowCdpTimeoutMs = options.slowCdpTimeoutMs ?? SLOW_CDP_TIMEOUT_MS;
    this.#maxConsecutiveTimeouts =
      options.maxConsecutiveTimeouts ?? MAX_CONSECUTIVE_TIMEOUTS;
    this.#idleDetachMs = options.idleDetachMs ?? DEFAULT_IDLE_DETACH_MS;
    this.#maxAttachedTabs =
      options.maxAttachedTabs ?? DEFAULT_MAX_ATTACHED_TABS;
    this.#recoverProbeTimeoutMs =
      options.recoverProbeTimeoutMs ?? RECOVER_PROBE_TIMEOUT_MS;
  }

  get attachedTabIds(): ReadonlySet<number> {
    return this.#attached;
  }

  isAttached(tabId: number): boolean {
    return this.#attached.has(tabId);
  }

  /** Adds the `debugger` and frame-tracking listeners. Call it synchronously when the background starts */
  addListeners(options: { skipBeforeNavigate?: boolean } = {}): () => void {
    const onEvent = (
      source: Browser.debugger.DebuggerSession,
      method: string,
      params?: object,
    ) => {
      if (source.tabId === undefined || !this.#attached.has(source.tabId)) {
        return;
      }
      this.#listeners.onEvent({
        tabId: source.tabId,
        ...(source.sessionId && { sessionId: source.sessionId }),
        method,
        params,
      });
    };
    const onDetach = (source: Browser.debugger.Debuggee, reason: string) => {
      const { tabId } = source;
      if (tabId === undefined || !this.#attached.delete(tabId)) {
        return;
      }
      this.#clearTabState(tabId);
      this.#rejectInflight(
        tabId,
        new Error(`The debugger detached from tab ${tabId} (${reason})`),
      );
      this.#persistAttached();
      this.#listeners.onDiagnostic?.({
        type: "debugger_detach",
        level: reason === "canceled_by_user" ? "warn" : "info",
        detail: reason,
        data: { tabId, reason },
      });
      this.#listeners.onDetach(tabId, reason);
      this.#listeners.onChange();
    };
    const onBeforeNavigate = (
      details: Browser.webNavigation.WebNavigationBaseCallbackDetails,
    ) => this.recordFrameNavigation(details, false);
    const onCommitted = (
      details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
    ) => this.recordFrameNavigation(details, true);
    const onTabRemoved = (tabId: number) => {
      this.#trackedFrames.delete(tabId);
      this.#clearStuck(tabId);
      if (this.#attached.delete(tabId)) {
        this.#clearTabState(tabId);
        this.#rejectInflight(tabId, new Error(`Tab ${tabId} was closed`));
        this.#persistAttached();
        this.#listeners.onChange();
      }
    };
    const onTabReplaced = (addedTabId: number, removedTabId: number) => {
      this.#trackedFrames.delete(removedTabId);
      this.#clearStuck(removedTabId);
      if (this.#attached.delete(removedTabId)) {
        this.#clearTabState(removedTabId);
        this.#rejectInflight(
          removedTabId,
          new Error(`Tab ${removedTabId} was replaced by tab ${addedTabId}`),
        );
        this.#attached.add(addedTabId);
        this.#touchActivity(addedTabId);
        this.#persistAttached();
        this.#listeners.onDiagnostic?.({
          type: "debugger_tab_replaced",
          level: "info",
          data: { removedTabId, addedTabId },
        });
        this.#listeners.onChange();
      }
    };

    const removers: Array<() => void> = [];
    const bind = <L extends (...args: never[]) => unknown>(
      event:
        | {
            addListener: (listener: L) => void;
            removeListener: (listener: L) => void;
          }
        | undefined,
      listener: L,
    ) => {
      if (!event) {
        return;
      }
      event.addListener(listener);
      removers.push(() => event.removeListener(listener));
    };

    bind(browser.debugger?.onEvent, onEvent);
    bind(browser.debugger?.onDetach, onDetach);
    if (!options.skipBeforeNavigate) {
      bind(browser.webNavigation?.onBeforeNavigate, onBeforeNavigate);
    }
    bind(browser.webNavigation?.onCommitted, onCommitted);
    bind(browser.tabs?.onRemoved, onTabRemoved);
    bind(browser.tabs?.onReplaced, onTabReplaced);
    return () => {
      removers.forEach((remove) => remove());
      this.disposeTimers();
    };
  }

  /** Cancels all pending idle-detach and stuck-retry timers (e.g. on shutdown/test teardown) */
  disposeTimers(): void {
    for (const timer of this.#idleTimers.values()) {
      clearTimeout(timer);
    }
    this.#idleTimers.clear();
    for (const timer of this.#stuckTimers.values()) {
      clearTimeout(timer);
    }
    this.#stuckTimers.clear();
    this.#stuck.clear();
    this.#stuckNotifyDetach.clear();
  }

  /** Records subframe navigations in a bounded LRU map so redirected extension iframes can still be removed */
  recordFrameNavigation(
    {
      tabId,
      frameId,
      parentFrameId,
      url,
    }: Browser.webNavigation.WebNavigationBaseCallbackDetails,
    committed: boolean,
  ): void {
    if (frameId === 0) {
      // Clear only on commit: a download, 204 or canceled navigation leaves the current page and its subframes intact
      if (committed) {
        this.#trackedFrames.delete(tabId);
      }
      return;
    }
    // Skip prerendered and fenced main frames (`parentFrameId === -1`)
    if (parentFrameId === -1 || !url || url === "about:blank") {
      return;
    }
    const ownId = browser.runtime.id;
    if (isOtherExtensionUrl(url, ownId)) {
      const entry = this.#trackedFrames.get(tabId)?.get(frameId);
      if (entry) {
        entry.redirected = true;
      }
      return;
    }
    if (url.startsWith(`chrome-extension://${ownId}/`)) {
      return;
    }
    let tabFrames = this.#trackedFrames.get(tabId);
    if (tabFrames) {
      // Refresh tab LRU position
      this.#trackedFrames.delete(tabId);
      this.#trackedFrames.set(tabId, tabFrames);
    } else {
      if (this.#trackedFrames.size >= MAX_TRACKED_TABS) {
        const oldestTab = this.#trackedFrames.keys().next().value;
        if (oldestTab !== undefined) {
          this.#trackedFrames.delete(oldestTab);
        }
      }
      tabFrames = new Map();
      this.#trackedFrames.set(tabId, tabFrames);
    }
    const existing = tabFrames.get(frameId);
    if (existing) {
      existing.currentUrl = url;
      if (committed) {
        existing.redirected = false;
      }
      return;
    }
    // Evict oldest tracked subframe (FIFO) so long-lived SPAs keep tracking new frames
    if (tabFrames.size >= MAX_TRACKED_FRAMES_PER_TAB) {
      const oldest = tabFrames.keys().next().value;
      if (oldest !== undefined) {
        tabFrames.delete(oldest);
      }
    }
    tabFrames.set(frameId, {
      initialUrl: url,
      currentUrl: url,
      redirected: false,
    });
  }

  #getRedirectedFrameUrls(
    tabId: number,
    listed: Browser.webNavigation.GetAllFrameResultDetails[] | null,
  ): string[] {
    const tabFrames = this.#trackedFrames.get(tabId);
    if (!tabFrames?.size) {
      return [];
    }
    const ownId = browser.runtime.id;
    const live = new Map(
      (listed ?? []).map((frame) => [frame.frameId, frame.url ?? ""]),
    );
    const urls = new Set<string>();
    for (const [frameId, entry] of tabFrames) {
      const liveUrl = live.get(frameId);
      if (
        entry.redirected ||
        (liveUrl !== undefined && isOtherExtensionUrl(liveUrl, ownId))
      ) {
        urls.add(entry.initialUrl);
        urls.add(entry.currentUrl);
      }
    }
    return [...urls];
  }

  /**
   * Attaches to the tab if it isn't already, and returns its target info. `verify` runs once the debugger attached and before the tab counts as attached (its events are dropped until then): it checks again that agents may use the tab, since **Stop** or a navigation may have come while attaching. When it throws, the debugger detaches
   */
  async attach(
    tabId: number,
    verify: () => Promise<void> = async () => {},
  ): Promise<ExtensionRequestMap["attach"]["result"]> {
    await this.#releasing.get(tabId);
    if (this.#stuck.has(tabId) && !(await this.#letGoOfStuck(tabId))) {
      throw await describeAttachError(tabId, blockedError(), [
        "Chrome kept the tab's earlier debugger session, which it refuses while the frame is there",
      ]);
    }
    // Reject sleeping/discarded tabs early so `debugger.attach` / `sendCommand` never stalls on a dead renderer
    const tab = await browser.tabs?.get?.(tabId).catch(() => null);
    if (tab?.discarded) {
      throw new Error(
        `Tab ${tabId} is discarded (sleeping/frozen); activate or reload it before attaching`,
      );
    }
    if (!this.#attached.has(tabId)) {
      await this.#evictIfAtLimit(tabId);
      const generation = this.#generation;
      const checkAllowed = async () => {
        await verify();
        if (generation !== this.#generation) {
          throw new Error(`Tab ${tabId} was released while attaching`);
        }
      };
      await attachRemovingExtensionFrames(
        tabId,
        checkAllowed,
        (listed) => this.#getRedirectedFrameUrls(tabId, listed),
        this.#listeners.onDiagnostic,
      );
      try {
        await checkAllowed();
      } catch (error) {
        await browser.debugger.detach({ tabId }).catch(() => {});
        throw error;
      }
      this.#attached.add(tabId);
      this.#touchActivity(tabId);
      this.#persistAttached();
      this.#listeners.onDiagnostic?.({
        type: "debugger_attach",
        level: "info",
        data: { tabId },
      });
      this.#listeners.onChange();
    } else {
      this.#touchActivity(tabId);
    }
    try {
      return (await this.#trackInflight(
        tabId,
        withTimeout(
          browser.debugger.sendCommand({ tabId }, "Target.getTargetInfo"),
          this.#controlTimeoutMs,
          `Target.getTargetInfo timed out after ${this.#controlTimeoutMs}ms on tab ${tabId}`,
        ),
      )) as ExtensionRequestMap["attach"]["result"];
    } catch (error) {
      // Never leave a freshly attached unresponsive tab lingering attached
      await this.detachChecked(tabId).catch(() => {});
      throw error;
    }
  }

  /** Detaches `tabId` if attached, resetting input/compositor domains first and handling extension-frame blocks safely */
  async detach(tabId: number): Promise<void> {
    await this.detachChecked(tabId);
  }

  /**
   * Like `detach()`, but returns `false` when Chrome refused to detach because of another extension's frame
   * and bounded removal couldn't free it yet (so callers like `cleanupSession` won't ungroup/remove a tab
   * still holding an active `ExtensionDevToolsClientHost`).
   */
  async detachChecked(tabId: number): Promise<boolean> {
    if (this.#releasing.has(tabId)) {
      await this.#releasing.get(tabId);
      return !this.#stuck.has(tabId);
    }
    if (this.#stuck.has(tabId)) {
      return this.#letGoOfStuck(tabId);
    }
    if (!this.#attached.delete(tabId)) {
      return true;
    }
    this.#clearTabState(tabId);
    this.#rejectInflight(
      tabId,
      new Error(`The debugger detached from tab ${tabId}`),
    );
    this.#persistAttached();
    this.#listeners.onChange();

    // Best-effort reset of input/focus/screencast/autoAttach states before detaching (bounded <=500ms)
    await this.#teardownTabDomains(tabId);

    // `debugger.detach()` doesn't fire `onDetach`. It fails when the tab closed meanwhile or another extension's frame blocks it
    try {
      await browser.debugger.detach({ tabId });
      return true;
    } catch (error) {
      if (!isBlockedByExtensionFrame(error)) {
        return true;
      }
      return this.#releaseBlockedDetached(tabId, false);
    }
  }

  /**
   * Releases `chrome.debugger` from `tabId` (e.g. `auto` mode idle auto-detach).
   * Returns whether a debugger session belonging to this extension was detached.
   */
  async release(tabId: number, reason?: string): Promise<boolean> {
    await this.#releasing.get(tabId);
    if (this.#stuck.has(tabId)) {
      const released = await this.#letGoOfStuck(tabId);
      if (released) {
        this.#listeners.onDiagnostic?.({
          type: "debugger_release",
          level: "info",
          detail: reason ?? "stuck-released",
          data: { tabId, detached: true },
        });
      }
      return released;
    }
    if (this.#attached.has(tabId)) {
      const released = await this.detachChecked(tabId);
      this.#listeners.onDiagnostic?.({
        type: "debugger_release",
        level: released ? "info" : "warn",
        detail: reason ?? (released ? "released" : "release-blocked"),
        data: { tabId, detached: released },
      });
      return released;
    }
    // Check if Chrome still holds an untracked session owned by this extension
    const targets = await browser.debugger.getTargets().catch(() => []);
    const isStale = targets.some(
      (target) => target.attached && target.tabId === tabId,
    );
    if (!isStale) {
      return false;
    }
    await this.#teardownTabDomains(tabId);
    const detached = await browser.debugger.detach({ tabId }).then(
      () => true,
      async (error: unknown) => {
        if (isBlockedByExtensionFrame(error)) {
          return this.#releaseBlockedDetached(tabId, false);
        }
        return false;
      },
    );
    if (detached) {
      this.#persistAttached();
      this.#listeners.onDiagnostic?.({
        type: "debugger_release",
        level: "info",
        detail: reason ?? "stale-released",
        data: { tabId, detached: true },
      });
    }
    return detached;
  }

  /** Detaches every tab, including ones still attaching (**Stop**, or the daemon disconnected) */
  async detachAll(): Promise<void> {
    this.#generation++;
    const attached = [...this.#attached];
    const stuck = [...this.#stuck.keys()];
    await Promise.all([
      ...attached.map((tabId) => this.detachChecked(tabId)),
      ...stuck.map((tabId) => this.#letGoOfStuck(tabId)),
    ]);
  }

  /**
   * Sends a CDP command to an attached tab, or one of its child sessions.
   * - `Input.*` commands run serially per tab with a short timeout (`INPUT_TIMEOUT_MS`).
   * - All other CDP commands run with tiered timeouts (control 3s, ordinary 30s, slow 60s).
   * - Consecutive timeouts trip a per-tab circuit breaker that safely detaches the hung tab.
   * - When Chrome refuses a command for another extension's frame, `#releaseBlocked()` removes the frame and detaches cleanly without emitting false detach events while still stuck.
   */
  async send(params: ExtensionRequestMap["cdp"]["params"]): Promise<unknown> {
    const { tabId, method } = params;
    try {
      const value = await this.#send(params);
      this.#consecutiveTimeouts.delete(tabId);
      return value;
    } catch (error) {
      if (
        isBlockedByExtensionFrame(error) &&
        (this.#attached.has(tabId) || this.#releasing.has(tabId))
      ) {
        await this.#releaseBlocked(tabId);
        throw new Error(
          `Chrome refused ${method} in tab ${tabId} for another extension's frame in the page (${errorMessage(error)}), so the debugger detached from the tab to attach again without the frame`,
        );
      }
      throw error;
    }
  }

  async #send({
    tabId,
    sessionId,
    method,
    params,
  }: ExtensionRequestMap["cdp"]["params"]): Promise<unknown> {
    if (!this.#attached.has(tabId)) {
      throw new Error(`The debugger isn't attached to tab ${tabId}`);
    }
    this.#touchActivity(tabId);
    const run = () =>
      this.#trackInflight(
        tabId,
        browser.debugger.sendCommand(
          { tabId, ...(sessionId && { sessionId }) },
          method,
          params,
        ),
      );
    if (
      !method.startsWith("Input.") ||
      method === "Input.setIgnoreInputEvents"
    ) {
      const timeoutMs = this.#timeoutForMethod(method);
      return this.#withCdpTimeout(tabId, method, run(), timeoutMs);
    }
    const previous = this.#inputQueues.get(tabId) ?? Promise.resolve();
    const result = previous
      .catch(() => {})
      .then(() => {
        if (!this.#attached.has(tabId)) {
          throw new Error(`The debugger isn't attached to tab ${tabId}`);
        }
        return this.#withInputTimeout(tabId, method, run());
      });
    this.#inputQueues.set(tabId, result);
    try {
      return await result;
    } finally {
      if (this.#inputQueues.get(tabId) === result) {
        this.#inputQueues.delete(tabId);
      }
    }
  }

  #timeoutForMethod(method: string): number {
    if (isControlCdpMethod(method)) {
      return this.#controlTimeoutMs;
    }
    if (SLOW_CDP_METHODS.has(method)) {
      return this.#slowCdpTimeoutMs;
    }
    return this.#defaultCdpTimeoutMs;
  }

  async #withCdpTimeout<T>(
    tabId: number,
    method: string,
    command: Promise<T>,
    timeoutMs: number,
  ): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol("cdp-timeout");
    const result = await Promise.race([
      command,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), timeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (result !== timedOut) {
      return result;
    }
    command.catch(() => {});
    this.#noteTimeout(tabId, method, timeoutMs);
    throw new Error(`${method} timed out after ${timeoutMs}ms on tab ${tabId}`);
  }

  #noteTimeout(tabId: number, method: string, timeoutMs: number): void {
    if (!this.#attached.has(tabId)) {
      return;
    }
    const count = (this.#consecutiveTimeouts.get(tabId) ?? 0) + 1;
    this.#consecutiveTimeouts.set(tabId, count);
    this.#listeners.onDiagnostic?.({
      type: "debugger_command_timeout",
      level: "warn",
      detail: `${method} timed out (${count}/${this.#maxConsecutiveTimeouts})`,
      data: { tabId, method, timeoutMs, consecutiveTimeouts: count },
    });
    if (count >= this.#maxConsecutiveTimeouts) {
      this.#listeners.onDiagnostic?.({
        type: "debugger_circuit_breaker",
        level: "error",
        detail: `detaching tab ${tabId} after ${count} consecutive CDP timeouts`,
        data: { tabId, count, lastMethod: method },
      });
      void this.detachChecked(tabId).then((released) => {
        if (released && !this.#attached.has(tabId)) {
          this.#listeners.onDetach(tabId, "timeout_circuit_breaker");
        }
      });
    }
  }

  /**
   * Lets go of a tab whose commands Chrome refuses for another extension's frame in the page, which it does without ending the session when the frame's URL doesn't load.
   * Only notifies `onDetach("target_closed")` once Chrome actually released the session so the daemon doesn't immediately thrash `attach()` in a tight retry loop while the session is still stuck.
   */
  #releaseBlocked(tabId: number): Promise<void> {
    const pending = this.#releasing.get(tabId);
    if (pending) {
      return pending;
    }
    this.#attached.delete(tabId);
    this.#clearTabState(tabId);
    this.#rejectInflight(
      tabId,
      new Error(`Tab ${tabId} was blocked by another extension's frame`),
    );
    this.#persistAttached();
    const releasing = this.#releaseBlockedDetached(tabId, true).then(
      () => undefined,
    );
    return releasing;
  }

  #releaseBlockedDetached(
    tabId: number,
    notifyOnDetach: boolean,
  ): Promise<boolean> {
    const pending = this.#releasing.get(tabId);
    if (pending) {
      return pending.then(() => !this.#stuck.has(tabId));
    }
    let released = false;
    const releasing = (async () => {
      released = await letGoOfBlockedSession(tabId, (listed) =>
        this.#getRedirectedFrameUrls(tabId, listed),
      );
      if (!released) {
        this.#stuck.set(tabId, 0);
        if (notifyOnDetach) {
          this.#stuckNotifyDetach.add(tabId);
        }
        this.#retryStuckLater(tabId, 0);
      }
      this.#listeners.onDiagnostic?.({
        type: "debugger_blocked_released",
        level: "warn",
        data: { tabId, stuck: !released },
      });
      if (released && notifyOnDetach) {
        this.#listeners.onDetach(tabId, "target_closed");
      }
      this.#listeners.onChange();
    })().finally(() => this.#releasing.delete(tabId));
    this.#releasing.set(tabId, releasing);
    return releasing.then(() => released);
  }

  /** Tries once more to let go of a tab Chrome kept the session of. Returns whether it's let go of */
  async #letGoOfStuck(tabId: number): Promise<boolean> {
    if (!this.#stuck.has(tabId)) {
      return true;
    }
    if (
      !(await letGoOfBlockedSession(tabId, (listed) =>
        this.#getRedirectedFrameUrls(tabId, listed),
      ))
    ) {
      return false;
    }
    const shouldNotify = this.#stuckNotifyDetach.has(tabId);
    this.#clearStuck(tabId);
    if (shouldNotify) {
      this.#listeners.onDetach(tabId, "target_closed");
    }
    this.#listeners.onChange();
    return true;
  }

  #retryStuckLater(tabId: number, attempt: number): void {
    const existingTimer = this.#stuckTimers.get(tabId);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
    }
    const delayMs = STUCK_RETRY_BASE_MS * 2 ** attempt;
    const timer = setTimeout(() => {
      this.#stuckTimers.delete(tabId);
      const current = this.#stuck.get(tabId);
      if (current === undefined || this.#attached.has(tabId)) {
        return;
      }
      void this.#letGoOfStuck(tabId).then((released) => {
        if (
          !released &&
          attempt + 1 < MAX_STUCK_RETRIES &&
          this.#stuck.has(tabId)
        ) {
          this.#stuck.set(tabId, attempt + 1);
          this.#retryStuckLater(tabId, attempt + 1);
        } else if (!released) {
          this.#clearStuck(tabId);
        }
      });
    }, delayMs);
    this.#stuckTimers.set(tabId, timer);
  }

  #clearStuck(tabId: number): void {
    const timer = this.#stuckTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.#stuckTimers.delete(tabId);
    }
    this.#stuck.delete(tabId);
    this.#stuckNotifyDetach.delete(tabId);
  }

  #clearTabState(tabId: number): void {
    this.#inputQueues.delete(tabId);
    this.#consecutiveTimeouts.delete(tabId);
    this.#lastActivityAt.delete(tabId);
    const idleTimer = this.#idleTimers.get(tabId);
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      this.#idleTimers.delete(tabId);
    }
  }

  #touchActivity(tabId: number): void {
    this.#lastActivityAt.set(tabId, Date.now());
    const existing = this.#idleTimers.get(tabId);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.#idleTimers.delete(tabId);
    }
    if (this.#idleDetachMs <= 0) {
      return;
    }
    const timer = setTimeout(() => {
      this.#idleTimers.delete(tabId);
      if (!this.#attached.has(tabId)) {
        return;
      }
      this.#listeners.onDiagnostic?.({
        type: "debugger_idle_detach",
        level: "info",
        detail: `auto-detached tab ${tabId} after ${this.#idleDetachMs}ms idle`,
        data: { tabId, idleMs: this.#idleDetachMs },
      });
      void this.detachChecked(tabId).then((released) => {
        if (released && !this.#attached.has(tabId)) {
          this.#listeners.onDetach(tabId, "idle_timeout");
        }
      });
    }, this.#idleDetachMs);
    this.#idleTimers.set(tabId, timer);
  }

  async #evictIfAtLimit(incomingTabId: number): Promise<void> {
    if (
      this.#maxAttachedTabs <= 0 ||
      this.#attached.size < this.#maxAttachedTabs
    ) {
      return;
    }
    let lruTabId: number | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const id of this.#attached) {
      if (id === incomingTabId) {
        continue;
      }
      const at = this.#lastActivityAt.get(id) ?? 0;
      if (at < oldestAt) {
        oldestAt = at;
        lruTabId = id;
      }
    }
    if (lruTabId === undefined) {
      return;
    }
    this.#listeners.onDiagnostic?.({
      type: "debugger_evict_lru",
      level: "warn",
      detail: `evicting least-recently-used tab ${lruTabId} at max attached limit (${this.#maxAttachedTabs})`,
      data: {
        evictedTabId: lruTabId,
        incomingTabId,
        limit: this.#maxAttachedTabs,
      },
    });
    const released = await this.detachChecked(lruTabId);
    if (released) {
      this.#listeners.onDetach(lruTabId, "max_attached_evicted");
    }
  }

  async #teardownTabDomains(
    tabId: number,
    timeoutMs = this.#teardownTimeoutMs,
  ): Promise<void> {
    if (timeoutMs <= 0) {
      return;
    }
    const resets: Array<[string, Record<string, unknown>?]> = [
      ["Page.stopScreencast"],
      ["Emulation.setFocusEmulationEnabled", { enabled: false }],
      ["Input.setIgnoreInputEvents", { ignore: false }],
      [
        "Target.setAutoAttach",
        { autoAttach: false, waitForDebuggerOnStart: false },
      ],
    ];
    await Promise.all(
      resets.map(([method, params]) =>
        withTimeout(
          browser.debugger.sendCommand({ tabId }, method, params),
          timeoutMs,
        ).catch(() => {}),
      ),
    );
  }

  async #withInputTimeout(
    tabId: number,
    method: string,
    command: Promise<unknown>,
  ): Promise<unknown> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = Symbol("timeout");
    const result = await Promise.race([
      command,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), this.#inputTimeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
    if (result !== timedOut) {
      return result;
    }
    command.catch(() => {});
    this.#noteTimeout(tabId, method, this.#inputTimeoutMs);
    // `Runtime.evaluate` still answers in a hidden tab
    const visibility = await Promise.race([
      browser.debugger
        .sendCommand({ tabId }, "Runtime.evaluate", {
          expression: "document.visibilityState",
          returnByValue: true,
        })
        .then(
          (answer) =>
            (answer as { result?: { value?: unknown } } | undefined)?.result
              ?.value,
        ),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]).catch(() => undefined);
    throw new Error(
      `${method} didn't finish in ${this.#inputTimeoutMs / 1000} s${typeof visibility === "string" ? ` (the tab is ${visibility})` : ""}. Chrome doesn't take input in a tab it isn't rendering`,
    );
  }

  #trackInflight<T>(tabId: number, command: Promise<T>): Promise<T> {
    let set = this.#inflight.get(tabId);
    if (!set) {
      set = new Set();
      this.#inflight.set(tabId, set);
    }
    let rejectInflight!: (error: Error) => void;
    const abortPromise = new Promise<never>((_, reject) => {
      rejectInflight = reject;
    });
    set.add(rejectInflight);
    // Avoid unhandled rejection if command settles after abort
    command.catch(() => {});
    return Promise.race([command, abortPromise]).finally(() => {
      set?.delete(rejectInflight);
      if (set?.size === 0) {
        this.#inflight.delete(tabId);
      }
    });
  }

  #rejectInflight(tabId: number, error: Error): void {
    const set = this.#inflight.get(tabId);
    if (!set) {
      return;
    }
    this.#inflight.delete(tabId);
    for (const reject of set) {
      reject(error);
    }
  }

  #persistAttached(): void {
    const snapshot = [...this.#attached];
    const run = async () => {
      await attachedTabIdsItem.setValue(snapshot);
    };
    this.#persistQueue = this.#persistQueue.then(run, run).catch(() => {});
  }

  /**
   * Reconciles persisted `chrome.debugger` sessions after an MV3 service worker restart:
   * - For tabs recorded in `storage.session` that are still attached in `debugger.getTargets()`, probes liveness (`Target.getTargetInfo` + `Page.getLayoutMetrics` with a 1.5s timeout). Healthy, allowed tabs are adopted seamlessly without detaching or flashing the debugging bar; unhealthy/paused/disallowed tabs are safely detached.
   * - For any other attached page targets not in `storage.session`, attempts a safe `detach()` to clear orphaned sessions from this extension (Chrome guarantees `debugger.detach()` only detaches this extension's own `ExtensionDevToolsClientHost` and never touches user DevTools).
   */
  async recoverOrCleanupStale(
    options: {
      isPaused?: () => Promise<boolean>;
      canKeepTab?: (tabId: number) => Promise<boolean>;
    } = {},
  ): Promise<{ recoveredTabIds: number[]; detachedTabIds: number[] }> {
    const [storedIds, targets, paused] = await Promise.all([
      attachedTabIdsItem.getValue().catch(() => [] as number[]),
      browser.debugger.getTargets().catch(() => []),
      options.isPaused ? options.isPaused().catch(() => false) : false,
    ]);
    const persistedSet = new Set(storedIds);
    const recoveredTabIds: number[] = [];
    const detachedTabIds: number[] = [];

    const candidates = targets.filter(
      (target) =>
        target.attached &&
        target.tabId !== undefined &&
        (target.type === undefined || target.type === "page") &&
        !this.#attached.has(target.tabId),
    );

    await Promise.all(
      candidates.map(async (target) => {
        const tabId = target.tabId!;
        if (persistedSet.has(tabId)) {
          const allowed =
            !paused &&
            (options.canKeepTab
              ? await options.canKeepTab(tabId).catch(() => false)
              : true);
          if (allowed && (await this.#probeAttachedSession(tabId))) {
            // Reset stale CDP domains left enabled by a prior Playwright connection before adopting the session,
            // so a reconnecting Playwright receives fresh Runtime.executionContextCreated / Page events without detaching or flashing Chrome's bar
            await this.#resetRecoveredDomains(tabId);
            this.#attached.add(tabId);
            this.#touchActivity(tabId);
            recoveredTabIds.push(tabId);
            this.#listeners.onDiagnostic?.({
              type: "debugger_recover",
              level: "info",
              detail:
                "adopted live session across SW restart and reset CDP domains",
              data: { tabId },
            });
            return;
          }
          // Unhealthy, paused, or no longer allowed: detach our own session safely
          const detached = await browser.debugger.detach({ tabId }).then(
            () => true,
            () => false,
          );
          if (detached) {
            detachedTabIds.push(tabId);
          }
          this.#listeners.onDiagnostic?.({
            type: "debugger_recover_detach",
            level: "warn",
            detail: paused
              ? "detached persisted session while paused"
              : "detached stale or unresponsive persisted session",
            data: { tabId, detached },
          });
          return;
        }

        // Not in session storage: try detaching only if owned by this extension (fails harmlessly for user DevTools)
        const detached = await browser.debugger.detach({ tabId }).then(
          () => true,
          () => false,
        );
        if (detached) {
          detachedTabIds.push(tabId);
          this.#listeners.onDiagnostic?.({
            type: "debugger_stale_detach",
            level: "info",
            detail: "detached untracked orphaned session",
            data: { tabId },
          });
        }
      }),
    );

    this.#persistAttached();
    await this.#persistQueue;
    if (recoveredTabIds.length > 0) {
      this.#listeners.onChange();
    }
    return { recoveredTabIds, detachedTabIds };
  }

  /** Backward-compatible alias for `recoverOrCleanupStale()` */
  async detachStale(): Promise<void> {
    await this.recoverOrCleanupStale();
  }

  async #probeAttachedSession(tabId: number): Promise<boolean> {
    try {
      await withTimeout(
        (async () => {
          await browser.debugger.sendCommand({ tabId }, "Target.getTargetInfo");
          await browser.debugger.sendCommand(
            { tabId },
            "Page.getLayoutMetrics",
          );
        })(),
        this.#recoverProbeTimeoutMs,
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Disables CDP domains that a previous daemon/Playwright session may have left enabled before an MV3 SW restart.
   * Keeps the `chrome.debugger` attachment intact (zero infobar flicker) while guaranteeing the next Playwright client
   * receives fresh `Runtime.executionContextCreated` and domain state events when it re-enables them.
   */
  async #resetRecoveredDomains(tabId: number): Promise<void> {
    const resets: Array<[string, Record<string, unknown>?]> = [
      ["Emulation.setFocusEmulationEnabled", { enabled: false }],
      ["Input.setIgnoreInputEvents", { ignore: false }],
      ["Page.stopScreencast"],
      [
        "Target.setAutoAttach",
        { autoAttach: false, waitForDebuggerOnStart: false },
      ],
      ["Runtime.disable"],
      ["Page.disable"],
      ["DOM.disable"],
      ["Network.disable"],
      ["Log.disable"],
    ];
    await Promise.all(
      resets.map(([method, params]) =>
        withTimeout(
          browser.debugger.sendCommand({ tabId }, method, params),
          this.#recoverProbeTimeoutMs,
        ).catch(() => {}),
      ),
    );
  }
}

const EXTENSION_URL = /^chrome-extension:\/\/([a-p]{32})\//;

/** How often `#releaseBlocked()` removes other extensions' frames and tries to detach again in one pass (bounded to avoid sync DOM scan storms when uBO/pages immediately recreate frames) */
const MAX_DETACH_ATTEMPTS = 2;

/** Exponential retry backoff base and max retry count for stuck sessions Chrome refused to detach */
const STUCK_RETRY_BASE_MS = 2000;
const MAX_STUCK_RETRIES = 3;

/** Fallback timeout for `scripting.executeScript` when removing extension frames (prevents Edge Sleeping Tabs hang) */
const FRAME_SCRIPT_TIMEOUT_MS = 8000;

/** How often `attach()` removes other extensions' frames and tries again: a password manager may put its frame back right away */
const MAX_FRAME_REMOVALS = 2;

type RedirectedUrlLookup = (
  listed: Browser.webNavigation.GetAllFrameResultDetails[] | null,
) => string[];

function isOtherExtensionUrl(url: string, ownId: string): boolean {
  const match = EXTENSION_URL.exec(url);
  return match !== null && match[1] !== ownId;
}

/** Chrome's error for a command, attach or detach refused for another extension's frame in the page: "Cannot access a chrome-extension:// URL of different extension" */
function isBlockedByExtensionFrame(error: unknown): boolean {
  return errorMessage(error).includes("chrome-extension://");
}

function isAlreadyAttachedError(error: unknown): boolean {
  return /another debugger is already attached/i.test(errorMessage(error));
}

function blockedError(): Error {
  return new Error(
    "Cannot access a chrome-extension:// URL of different extension",
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Removes other extensions' frames from the tab and detaches, up to `MAX_DETACH_ATTEMPTS` times, since Chrome refuses to detach while such a frame is there. Bails early if a removal scan finds nothing to remove (e.g. blocked by an unscriptable frame) so it never loops pointlessly. Returns whether Chrome let go (a detach that fails for another reason, such as a closed tab or a session Chrome already ended, counts)
 */
async function letGoOfBlockedSession(
  tabId: number,
  getRedirectedUrls: RedirectedUrlLookup,
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_DETACH_ATTEMPTS; attempt++) {
    const outcome = await removeOtherExtensionFrames(
      tabId,
      getRedirectedUrls,
    ).catch(() => ({ removed: 0, note: "removal failed" }));
    const released = await browser.debugger.detach({ tabId }).then(
      () => true,
      (error: unknown) => !isBlockedByExtensionFrame(error),
    );
    if (released) {
      return true;
    }
    if (outcome.removed === 0) {
      return false;
    }
  }
  return false;
}

/**
 * Attaches the debugger.
 * - If Chrome reports "Another debugger is already attached", attempts a single safe `detach({ tabId })`: succeeding means it was a stale session from this extension and retries `attach` immediately; failing with "not attached" means user DevTools (or another extension) owns the debugger, so it stops and explains clearly without fighting the user.
 * - When another extension's frame blocks attaching, removes the frame from the page and tries again (up to `MAX_FRAME_REMOVALS` times), then explains the failure. `checkAllowed` runs before each removal and throws when agents may no longer use the tab (**Stop**, a navigation), so a page is never changed after that.
 */
async function attachRemovingExtensionFrames(
  tabId: number,
  checkAllowed: () => Promise<void>,
  getRedirectedUrls: RedirectedUrlLookup,
  onDiagnostic?: (event: DiagnosticEventInput) => void,
): Promise<void> {
  const notes: string[] = [];
  let triedStaleDetach = false;
  for (let removals = 0; ;) {
    try {
      await browser.debugger.attach({ tabId }, PROTOCOL_VERSION);
      return;
    } catch (error) {
      if (!triedStaleDetach && isAlreadyAttachedError(error)) {
        triedStaleDetach = true;
        try {
          await browser.debugger.detach({ tabId });
          onDiagnostic?.({
            type: "debugger_reattach_after_stale_detach",
            level: "warn",
            detail: "detached stale extension session before reattaching",
            data: { tabId },
          });
          await checkAllowed();
          continue;
        } catch (detachError) {
          const detachMsg = errorMessage(detachError);
          onDiagnostic?.({
            type: "debugger_attach_occupied",
            level: "warn",
            detail: detachMsg,
            data: { tabId },
          });
          if (/not attached/i.test(detachMsg)) {
            throw new Error(
              `Couldn't attach to tab ${tabId}: DevTools or another debugger is already attached to this tab. Close DevTools on this tab and try again`,
            );
          }
          throw await describeAttachError(tabId, error, notes);
        }
      }
      const blocked = isBlockedByExtensionFrame(error);
      if (!blocked || removals >= MAX_FRAME_REMOVALS) {
        if (blocked) {
          notes.push(`the frame was still there after ${removals} removals`);
        }
        throw await describeAttachError(tabId, error, notes);
      }
      removals++;
      await checkAllowed();
      const { removed, note } = await removeOtherExtensionFrames(
        tabId,
        getRedirectedUrls,
      );
      notes.push(note);
      if (removed === 0) {
        throw await describeAttachError(tabId, error, notes);
      }
    }
  }
}

/**
 * On-demand removal of other extensions' frames from the tab and its frames via `chrome.scripting.executeScript({ target: { tabId, allFrames: true }, world: "ISOLATED" })`.
 * Runs ONLY when `debugger.attach()` / `detach()` / `sendCommand()` is actually blocked by another extension's frame, eliminating the cost of injecting a static `<all_urls>` `all_frames` `document_start` content script into every page and ad iframe in the browser. In Chrome MV3, ISOLATED-world injected scripts have native access to `chrome.dom.openOrClosedShadowRoot`.
 */
async function removeOtherExtensionFrames(
  tabId: number,
  getRedirectedUrls: RedirectedUrlLookup,
): Promise<{ removed: number; note: string }> {
  const listed = await browser.webNavigation
    .getAllFrames({ tabId })
    .catch(() => null);
  const frames = listed && listed.length > 0 ? listed : null;
  const redirectedUrls = getRedirectedUrls(frames);
  try {
    const results = await withTimeout(
      browser.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: "ISOLATED",
        func: removeExtensionFrames,
        args:
          redirectedUrls.length > 0
            ? [browser.runtime.id, redirectedUrls]
            : [browser.runtime.id],
      }),
      FRAME_SCRIPT_TIMEOUT_MS,
    );
    return summarize(
      "an on-demand injected script",
      results.flatMap(({ result }) => (result ? [result] : [])),
      results.length,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      removed: 0,
      note: `the injected script couldn't run: ${message}`,
    };
  }
}

/** Rejects when `promise` hasn't settled after `ms`: a frozen, discarded or navigating frame never answers a message */
function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message = `no answer within ${ms} ms`,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function summarize(
  source: string,
  scans: FrameScan[],
  ran = scans.length,
): { removed: number; note: string } {
  const sum = (key: "removed" | "iframes" | "shadowRoots") =>
    scans.reduce((total, scan) => total + scan[key], 0);
  const schemes = [...new Set(scans.flatMap((scan) => scan.schemes))];
  const dom = scans.some((scan) => scan.hasDom)
    ? "chrome.dom available"
    : "no chrome.dom";
  return {
    removed: sum("removed"),
    note: `${source} ran in ${ran} frames (${scans.length} answered) and removed ${sum("removed")} of ${sum("iframes")} iframes (${sum("shadowRoots")} shadow roots, ${dom}${schemes.length > 0 ? `, other iframe URLs: ${schemes.join(", ")}` : ""})`,
  };
}

/**
 * Other extensions with frames that may block attaching: the tab's frames, which `webNavigation` lists only for some (Chrome leaves out other extensions' frames), else every other extension's frame the debugger sees (type `other`, without a tab ID), since the tab's can't be told apart
 */
async function findOtherExtensionFrames(tabId: number): Promise<string[]> {
  const ownId = browser.runtime.id;
  const idsIn = (urls: string[]) => [
    ...new Set(
      urls.flatMap((url) => {
        const match = EXTENSION_URL.exec(url);
        return match && match[1] !== ownId ? [match[1]] : [];
      }),
    ),
  ];
  const frames = await browser.webNavigation
    .getAllFrames({ tabId })
    .catch(() => null);
  const inTab = idsIn((frames ?? []).map(({ url }) => url));
  if (inTab.length > 0) {
    return inTab;
  }
  const targets = await browser.debugger.getTargets().catch(() => []);
  return idsIn(
    targets
      .filter((target) => target.type === "other" && target.tabId === undefined)
      .map(({ url }) => url),
  );
}

/**
 * Explains why the debugger couldn't attach, for the model. Another extension's `chrome-extension://` frame on the page blocks attaching (remorses/playwriter#18), so it names that extension, which the user can turn off for the site. Reached when removing the frame found nothing or the frame came back
 */
async function describeAttachError(
  tabId: number,
  error: unknown,
  notes: string[] = [],
): Promise<Error> {
  const detail =
    notes.length > 0 ? ` (Removing the frame: ${notes.join("; ")})` : "";
  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes("chrome-extension://")) {
    return new Error(`Couldn't attach to tab ${tabId}: ${message}`);
  }
  const extensionIds = await findOtherExtensionFrames(tabId);
  if (extensionIds.length === 0) {
    return new Error(
      `Couldn't attach to tab ${tabId}: another extension's frame on the page blocks it. Ask the user to turn off extensions that add frames to this site (e.g. password managers' inline menus) and try again${detail}`,
    );
  }
  const names = extensionIds.map((id) =>
    KNOWN_EXTENSIONS[id]
      ? `${KNOWN_EXTENSIONS[id]} (${id})`
      : `the extension https://chromewebstore.google.com/detail/${id}`,
  );
  return new Error(
    `Couldn't attach to tab ${tabId}: a frame of ${names.join(" and ")} on the page blocks it. Ask the user to turn that extension off for this site (in its settings, or "This can read and change site data" → "When you click the extension" in chrome://extensions) and try again${detail}`,
  );
}
