import { type Browser, browser } from "wxt/browser";

import {
  BG_PROTECT_CAPABILITY,
  type BrowserInfo,
  CANCEL_CAPABILITY,
  type CleanupPolicy,
  DEFAULT_INSTANCE_CAPABILITY,
  DIAGNOSTICS_CAPABILITY,
  type DefaultInstanceState,
  type ExposedTabGroup,
  type ExposedWindow,
  type ExtensionDiagnostics,
  type ExtensionEvent,
  type ExtensionRequest,
  type ExtensionRequestMap,
  type ExtensionState,
  LEGACY_PORT,
  NATIVE_CAPTURE_CAPABILITY,
  NATIVE_TAB_OPS_CAPABILITY,
  type ProtectTabResult,
  RELAY_PORTS,
  RELAY_PROTOCOL_VERSION,
  STRUCTURED_ERRORS_CAPABILITY,
  type TabOrigin,
  type TabWindowState,
  WINDOW_OPS_CAPABILITY,
  createBrowserId,
  isDefaultInstanceState,
  isValidBrowserId,
  isValidRelayPort,
  pairingRequiredMessage,
} from "@browsermcp/protocol";

import { normalizeBrowserLabel } from "../browser-label";
import {
  browserIdItem,
  browserLabelItem,
  connectionStatusItem,
  lastActiveSessionItem,
  lastFocusedAtItem,
  legacyPortItem,
  legacyServerItem,
  pausedItem,
  relayPortItem,
  sessionGroupsItem,
} from "../storage";
import type {
  BrowserControlSession,
  BrowserControlView,
  ConnectionStatus,
} from "../types";
import { updateBadge } from "./badge";
import { getDeniedCdpMessage, getNavigationUrl } from "./cdp-policy";
import { createStructuredError, retryTransientChromeApi } from "./chrome-retry";
import {
  cleanupSession,
  getCleanupPolicy,
  setCleanupPolicy as persistCleanupPolicy,
} from "./cleanup-policy";
import { RelayConnection, type Welcome } from "./connection";
import { DebuggerSessions } from "./debugger";
import { ExtensionDiagnosticsStore } from "./diagnostics";
import {
  type ExposureRules,
  getTabUrl,
  isExposedTab,
  isExposedUrl,
} from "./exposure";
import { getOrCreateInstanceId } from "./instance";
import { NativeTabOps, isNativeTabOpsRequest } from "./native-ops";
import { addPairedKey, isPairedKey, verifyDaemonSignature } from "./pairing";
import {
  clearAutoDiscardableTracking,
  closeAiTab,
  createSessionTab,
  forgetGroup,
  forgetTab,
  getAiWindowIds,
  getSessionIdForGroup,
  groupTab,
  protectTabAutoDiscardable,
  reconcileSessionGroups,
  replaceTrackedTab,
  restoreTabAutoDiscardable,
  syncUpdatedGroup,
  untrackAiWindow,
  updateTabAssignment,
} from "./tab-groups";

/** What every command answers while the user has pressed **Stop** */
export const PAUSED_MESSAGE =
  "The user paused Browser MCP. Ask them to click Resume in its popup";

export const WATCHDOG_ALARM = "browser-control-watchdog";
export const WATCHDOG_PERIOD_MINUTES = 0.5;

/** How long tab changes are gathered before the extension sends `state` */
const STATE_DEBOUNCE_MS = 350;

/** Minimum interval between event-driven wake reconnect attempts */
const WAKE_RECONNECT_THROTTLE_MS = 15_000;

/** TTL for caching `extension.isAllowedFileSchemeAccess()` / `isAllowedIncognitoAccess()` in memory */
const DEFAULT_EXPOSURE_RULES_TTL_MS = 30_000;

/** The `onUpdated` changes that change what `state` reports */
const STATE_CHANGES = [
  "url",
  "title",
  "pinned",
  "groupId",
  "discarded",
  "frozen",
  "autoDiscardable",
];

/** The daemon on the other end, once it proved its key */
/** `code`: the six-digit pairing code for this connection, for a key the user didn't allow when it connected */
type Daemon = { publicKey: string; code: string | null; paired: boolean };

/**
 * Idempotently ensures the 30s (`0.5 min`) MV3 watchdog alarm exists without resetting its countdown when already scheduled.
 */
export async function ensureWatchdogAlarm(): Promise<void> {
  const existing = await browser.alarms
    ?.get(WATCHDOG_ALARM)
    .catch(() => undefined);
  if (existing && existing.periodInMinutes === WATCHDOG_PERIOD_MINUTES) {
    return;
  }
  await browser.alarms
    ?.create(WATCHDOG_ALARM, { periodInMinutes: WATCHDOG_PERIOD_MINUTES })
    ?.catch?.(() => {});
}

/**
 * What browser control reports through `onEvent`, e.g. for usage analytics:
 * - `daemon connected`: `{ protocol, daemonVersion, paired }`, on each connection to a daemon that proved its key
 * - `daemon connection failed`: `{ reason, daemonVersion? }`, when the connection's status turns into a failure (`updateServer`, `updateExtension`, `anotherBrowser`, `untrusted`) or a 0.1.x server is found (`outdatedServer`). Once per change, not per retry
 * - `daemon paired`: the user clicked **Allow**
 */
export type BrowserControlEvent =
  | "daemon connected"
  | "daemon connection failed"
  | "daemon paired";

export type BrowserControlOptions = {
  fetch?: typeof fetch;
  WebSocket?: typeof WebSocket;
  /** Tests shorten control CDP command timeout */
  controlTimeoutMs?: number;
  /** Tests shorten teardown reset timeout */
  teardownTimeoutMs?: number;
  /** Tests shorten the `Input.*` timeout */
  inputTimeoutMs?: number;
  /** Tests shorten default CDP command timeout */
  defaultCdpTimeoutMs?: number;
  /** Tests shorten slow CDP command timeout */
  slowCdpTimeoutMs?: number;
  /** Tests override consecutive timeout circuit-breaker threshold */
  maxConsecutiveTimeouts?: number;
  /** Tests override extension-side idle auto-detach timeout */
  idleDetachMs?: number;
  /** Tests override max simultaneously attached tabs per browser */
  maxAttachedTabs?: number;
  /** Tests shorten the SW-restart debugger recovery probe timeout */
  recoverProbeTimeoutMs?: number;
  /** Tests override WebSocket `bufferedAmount` backpressure threshold */
  maxBufferedBytes?: number;
  /** Tests override `getExposureRules()` in-memory cache TTL */
  exposureRulesCacheTtlMs?: number;
  /** Tests shorten `nativeCaptureVisibleTab` throttling interval */
  captureMinIntervalMs?: number;
  /** Tests shorten native `executeScript` / `sendMessage` timeout */
  scriptTimeoutMs?: number;
  /** Development and test builds: look for a 0.1.x server on `local:legacyPort` instead of `LEGACY_PORT` when it's set (the smoke test's fake one) */
  legacyPortOverride?: boolean;
  /** Called with each `BrowserControlEvent`. Browser control sends nothing anywhere itself */
  onEvent?: (event: BrowserControlEvent, properties?: object) => void;
  /** Called for each batch of agent actions that worked (the daemon's `activity`), e.g. to count towards asking for a review */
  onActivity?: () => void | Promise<void>;
};

/**
 * Browser control in the background: a thin `chrome.debugger` relay and zero-CDP native tab engine for the Browser MCP daemon (`@browsermcp/mcp`, protocol in `@browsermcp/protocol`). The daemon decides which tabs to attach; the extension reports the tabs agents may use, runs the daemon's requests and enforces every rule about tabs itself (pairing, incognito and browser pages, Stop), whatever the daemon asks
 */
export class BrowserControl {
  readonly debugger: DebuggerSessions;
  readonly nativeOps: NativeTabOps;
  readonly connection: RelayConnection;
  readonly #diagnostics = new ExtensionDiagnosticsStore();
  readonly #swStartedAt = Date.now();
  /** Tracks each window's current and previous active tab IDs so background `_blank` popups that steal user focus can immediately restore the user's prior tab */
  readonly #activeTabByWindow = new Map<
    number,
    { current: number; previous?: number }
  >();
  /** Cached `windowId -> window.type` to avoid `tabs.query` full-window IPC on every `#requireExposedTab()` */
  readonly #windowTypeCache = new Map<number, string>();
  /** Monotonic connection generation so stale async `onDisconnect` cleanup never clobbers a rapid reconnect */
  #connectionGeneration = 0;
  /** In-memory index of tracked tab/group IDs mirrored from `sessionGroupsItem` so unrelated tab closes skip storage IPC */
  #trackedTabIds: Set<number> | null = null;
  #trackedGroupIds: Set<number> | null = null;
  /** Cached `extension.isAllowed*Access()` results to avoid hammering Browser Process IPC on every event */
  #exposureRulesCache: { rules: ExposureRules; expiresAt: number } | null =
    null;
  readonly #exposureRulesCacheTtlMs: number;
  #daemon: Daemon | null = null;
  /** Global unique default browser instance state synced from the daemon */
  #defaultInstance: DefaultInstanceState | null = null;
  /** `#getBrowserId()`'s answer, so concurrent `hello`s don't each make an ID */
  #browserId: Promise<string> | null = null;
  #stateTimer: ReturnType<typeof setTimeout> | undefined;
  #stateSending = false;
  #statePending = false;
  #lastSentStateJson: string | null = null;
  #lastWakeAttemptAt = 0;
  #onEvent: BrowserControlOptions["onEvent"];
  #onActivity: BrowserControlOptions["onActivity"];

  constructor(options: BrowserControlOptions = {}) {
    const {
      controlTimeoutMs,
      teardownTimeoutMs,
      inputTimeoutMs,
      defaultCdpTimeoutMs,
      slowCdpTimeoutMs,
      maxConsecutiveTimeouts,
      idleDetachMs,
      maxAttachedTabs,
      recoverProbeTimeoutMs,
      exposureRulesCacheTtlMs,
      captureMinIntervalMs,
      scriptTimeoutMs,
      legacyPortOverride = false,
      onEvent,
      onActivity,
      ...connectionOptions
    } = options;
    this.#exposureRulesCacheTtlMs =
      exposureRulesCacheTtlMs ?? DEFAULT_EXPOSURE_RULES_TTL_MS;
    this.#onEvent = onEvent;
    this.#onActivity = onActivity;
    this.debugger = new DebuggerSessions(
      {
        onEvent: (data) => this.#emit({ type: "cdpEvent", data }),
        onDetach: (tabId, reason) => void this.#onDebuggerDetach(tabId, reason),
        onChange: () => {
          void this.#updateBadge();
          this.#scheduleState();
        },
        onDiagnostic: (event) => this.#diagnostics.record(event),
      },
      {
        controlTimeoutMs,
        teardownTimeoutMs,
        inputTimeoutMs,
        defaultCdpTimeoutMs,
        slowCdpTimeoutMs,
        maxConsecutiveTimeouts,
        idleDetachMs,
        maxAttachedTabs,
        recoverProbeTimeoutMs,
      },
    );
    this.nativeOps = new NativeTabOps({
      requireExposedTab: (tabId) => this.#requireExposedTab(tabId),
      requireAllowedUrl: (url) => this.#requireAllowedUrl(url),
      getExposureRules: () => this.#getExposureRules(),
      scheduleState: () => this.#scheduleState(),
      detachTab: (tabId) => this.debugger.detachChecked(tabId),
      onActivityChange: () => void this.#updateBadge(),
      ...(captureMinIntervalMs !== undefined && { captureMinIntervalMs }),
      ...(scriptTimeoutMs !== undefined && { scriptTimeoutMs }),
    });
    this.connection = new RelayConnection({
      ...connectionOptions,
      getPorts: async () => {
        const port = await relayPortItem.getValue();
        return port ? [port] : RELAY_PORTS;
      },
      getLegacyPort: async () =>
        (legacyPortOverride && (await legacyPortItem.getValue())) ||
        LEGACY_PORT,
      createHello: async (challenge) => {
        const [browserId, instanceId, paused] = await Promise.all([
          this.#getBrowserId(),
          getOrCreateInstanceId(),
          pausedItem.getValue(),
        ]);
        return {
          type: "hello",
          protocol: RELAY_PROTOCOL_VERSION,
          extensionVersion: browser.runtime.getManifest().version,
          browser: getBrowserInfo(),
          browserId,
          instanceId,
          capabilities: [
            "popupWindows",
            "tabOpened",
            "tabGroups",
            "sessionCleanup",
            NATIVE_TAB_OPS_CAPABILITY,
            NATIVE_CAPTURE_CAPABILITY,
            DIAGNOSTICS_CAPABILITY,
            BG_PROTECT_CAPABILITY,
            DEFAULT_INSTANCE_CAPABILITY,
            WINDOW_OPS_CAPABILITY,
            CANCEL_CAPABILITY,
            STRUCTURED_ERRORS_CAPABILITY,
          ],
          challenge,
          // Nothing about the user (tabs, the browser's name, focus, cleanup policy) until the daemon proves a key they allowed (`onWelcome`, which sends `state` at once)
          state: { tabs: [], paused, pairing: "pending" },
        };
      },
      verifyWelcome: (welcome, challenge, port) =>
        verifyDaemonSignature({
          challenge,
          port,
          publicKey: welcome.publicKey,
          pairingCommitment: welcome.pairingCommitment,
          signature: welcome.signature,
        }),
      isPaired: (publicKey) => isPairedKey(publicKey),
      onWelcome: (welcome, port, code) => this.#onWelcome(welcome, port, code),
      onRequest: (request, signal) => this.#handleRequest(request, signal),
      setStatus: (status) => this.#setStatus(status),
      setLegacyServer: (present) => this.#setLegacyServer(present),
      onDefaultInstance: (state) => {
        this.#defaultInstance = cloneDefaultInstanceState(state);
        this.#diagnostics.record({
          type: "default_instance_sync",
          level: "info",
          data: {
            defaultInstanceId: state.defaultInstanceId,
            defaultOnline: state.defaultOnline,
          },
        });
      },
      onReconnect: () => this.#diagnostics.noteReconnect(),
      onDiagnostic: (event) => this.#diagnostics.record(event),
      onDisconnect: (reason) => {
        const disconnectGen = ++this.#connectionGeneration;
        this.#daemon = null;
        this.#defaultInstance = null;
        this.#lastSentStateJson = null;
        if (reason) {
          this.#diagnostics.noteDisconnect(reason);
        }
        const attached = [...this.debugger.attachedTabIds];
        void Promise.all([
          this.debugger.detachAll(),
          this.nativeOps.disarmAll(),
        ]).then(() => {
          // Guard against rapid reconnects: never undo `autoDiscardable: false` set by a newer connection
          if (this.#connectionGeneration !== disconnectGen) {
            return;
          }
          return Promise.all(
            attached.map((tabId) => restoreTabAutoDiscardable(tabId)),
          );
        });
        void this.#updateBadge();
      },
    });
  }

  /** Latest global default browser instance state synced from the daemon */
  get defaultInstance(): DefaultInstanceState | null {
    return this.#defaultInstance;
  }

  /**
   * Adds the listeners (synchronously, so the events that start the service worker reach them) and starts connecting. Returns a function that removes the listeners
   */
  start(): () => void {
    const onTabUpdated = (
      tabId: number,
      changeInfo: Browser.tabs.OnUpdatedInfo,
    ) => void this.#onTabUpdated(tabId, changeInfo);
    const onTabRemoved = (tabId: number) => void this.#onTabRemoved(tabId);
    const onTabActivated = (activeInfo: Browser.tabs.OnActivatedInfo) => {
      this.#recordActiveTab(activeInfo.windowId, activeInfo.tabId);
      this.#maybeWakeConnection("tab-activated");
      this.#scheduleState();
    };
    const onTabReplaced = (addedTabId: number, removedTabId: number) =>
      void this.#onTabReplaced(addedTabId, removedTabId);
    const onTabsChanged = () => this.#scheduleState();
    const onGroupRemoved = (group: Browser.tabGroups.TabGroup) => {
      if (
        this.#trackedGroupIds === null ||
        this.#trackedGroupIds.has(group.id)
      ) {
        void forgetGroup(group.id);
      }
      this.#scheduleState();
    };
    const onGroupUpdated = (group: Browser.tabGroups.TabGroup) => {
      void syncUpdatedGroup(group).then(() => this.#scheduleState());
    };
    const onGroupCreated = () => {
      this.#scheduleState();
    };
    const onCreatedNavigationTarget = (
      details: Browser.webNavigation.WebNavigationSourceCallbackDetails,
    ) => void this.#onTabOpened(details);
    const onBeforeNavigate = (
      details: Browser.webNavigation.WebNavigationBaseCallbackDetails,
    ) => {
      // Single unified `webNavigation.onBeforeNavigate` listener shared between DebuggerSessions and rule enforcement
      this.debugger.recordFrameNavigation(details, false);
      void this.#onBeforeNavigate(details);
    };
    const onAlarm = (alarm: Browser.alarms.Alarm) => {
      if (alarm.name === WATCHDOG_ALARM) {
        this.connection.watchdog();
      }
    };
    const onStartup = () => {
      void ensureWatchdogAlarm();
      this.connection.ensureRunning();
    };
    const onInstalled = () => {
      this.#exposureRulesCache = null;
      void ensureWatchdogAlarm();
      this.connection.ensureRunning();
    };
    const onFocusChanged = (windowId: number) =>
      void this.#onFocusChanged(windowId, Date.now());
    const onWindowCreated = (win: Browser.windows.Window) => {
      if (win.id !== undefined && win.type) {
        this.#windowTypeCache.set(win.id, win.type);
      }
      this.#scheduleState();
    };
    const onWindowRemoved = (windowId: number) => {
      this.#activeTabByWindow.delete(windowId);
      this.#windowTypeCache.delete(windowId);
      void untrackAiWindow(windowId);
      this.#scheduleState();
    };

    const unwatchSessions = sessionGroupsItem.watch((groups) => {
      this.#syncTrackedIndex(groups);
    });

    const removers = [
      unwatchSessions,
      this.debugger.addListeners({ skipBeforeNavigate: true }),
      this.nativeOps.addListeners(),
      addListener(browser.tabs.onUpdated, onTabUpdated),
      addListener(browser.tabs.onRemoved, onTabRemoved),
      addListener(browser.tabs.onCreated, onTabsChanged),
      addListener(browser.tabs.onActivated, onTabActivated),
      addListener(browser.tabs.onReplaced, onTabReplaced),
      addListener(browser.tabs.onAttached, onTabsChanged),
      addListener(browser.tabs.onDetached, onTabsChanged),
      // Android Chromium browsers may have no tab groups
      ...(browser.tabGroups
        ? [
            addListener(browser.tabGroups.onRemoved, onGroupRemoved),
            ...(browser.tabGroups.onUpdated
              ? [addListener(browser.tabGroups.onUpdated, onGroupUpdated)]
              : []),
            ...(browser.tabGroups.onCreated
              ? [addListener(browser.tabGroups.onCreated, onGroupCreated)]
              : []),
          ]
        : []),
      addListener(
        browser.webNavigation.onCreatedNavigationTarget,
        onCreatedNavigationTarget,
      ),
      addListener(browser.webNavigation.onBeforeNavigate, onBeforeNavigate),
      addListener(browser.alarms.onAlarm, onAlarm),
      addListener(browser.runtime.onStartup, onStartup),
      ...(browser.runtime.onInstalled
        ? [addListener(browser.runtime.onInstalled, onInstalled)]
        : []),
      addListener(browser.windows.onFocusChanged, onFocusChanged),
      ...(browser.windows?.onCreated
        ? [addListener(browser.windows.onCreated, onWindowCreated)]
        : []),
      ...(browser.windows?.onRemoved
        ? [addListener(browser.windows.onRemoved, onWindowRemoved)]
        : []),
    ];
    void ensureWatchdogAlarm();
    void this.#init();
    return () => {
      removers.forEach((remove) => remove());
      clearTimeout(this.#stateTimer);
      this.#stateTimer = undefined;
      this.#diagnostics.dispose();
      this.connection.stop();
    };
  }

  #syncTrackedIndex(
    groups: {
      sessions: Record<string, { groupIds: number[] }>;
      tabSessions: Record<number, string>;
      tabOrigins: Record<number, TabOrigin>;
    } | null,
  ): void {
    if (!groups) {
      this.#trackedTabIds = new Set();
      this.#trackedGroupIds = new Set();
      return;
    }
    const tabIds = new Set<number>();
    for (const id of Object.keys(groups.tabSessions)) {
      tabIds.add(Number(id));
    }
    for (const id of Object.keys(groups.tabOrigins)) {
      tabIds.add(Number(id));
    }
    const groupIds = new Set<number>();
    for (const session of Object.values(groups.sessions)) {
      for (const gid of session.groupIds) {
        groupIds.add(gid);
      }
    }
    this.#trackedTabIds = tabIds;
    this.#trackedGroupIds = groupIds;
  }

  async #getExposureRules(
    options: { forceRefresh?: boolean } = {},
  ): Promise<ExposureRules> {
    const now = Date.now();
    if (
      !options.forceRefresh &&
      this.#exposureRulesCache &&
      this.#exposureRulesCache.expiresAt > now
    ) {
      return this.#exposureRulesCache.rules;
    }
    const rules = await getExposureRules();
    if (this.#exposureRulesCacheTtlMs > 0) {
      this.#exposureRulesCache = {
        rules,
        expiresAt: now + this.#exposureRulesCacheTtlMs,
      };
    }
    return rules;
  }

  async #init(): Promise<void> {
    this.#diagnostics.record({
      type: "sw_start",
      level: "info",
      detail: `v${browser.runtime.getManifest().version}`,
    });
    // The service worker restarted, so a connection the popup would show is gone (BrowserMCP/mcp#192)
    const status = await connectionStatusItem.getValue();
    if (status.state === "connected") {
      await connectionStatusItem.setValue({ state: "searching" });
    }
    await Promise.all([
      getOrCreateInstanceId().catch((error: unknown) => {
        console.warn("Couldn't initialize instance ID", error);
      }),
      this.debugger
        .recoverOrCleanupStale({
          isPaused: () => pausedItem.getValue(),
          canKeepTab: (tabId) => this.#isTabExposed(tabId),
        })
        .catch((error: unknown) => {
          console.warn("Couldn't reconcile debugger sessions", error);
        }),
      reconcileSessionGroups()
        .then(() => sessionGroupsItem.getValue())
        .then((groups) => this.#syncTrackedIndex(groups))
        .catch((error: unknown) => {
          console.warn("Couldn't restore the sessions' tab groups", error);
        }),
      this.nativeOps.hydrateArmedTabs().catch((error: unknown) => {
        console.warn("Couldn't restore armed network capture tabs", error);
      }),
      this.#seedActiveTabs().catch(() => {}),
    ]);
    await this.#updateBadge();
    this.connection.ensureRunning();
  }

  async #seedActiveTabs(): Promise<void> {
    const activeTabs = await browser.tabs.query({ active: true });
    for (const tab of activeTabs) {
      if (tab.id !== undefined && !this.#activeTabByWindow.has(tab.windowId)) {
        this.#activeTabByWindow.set(tab.windowId, { current: tab.id });
      }
    }
  }

  #recordActiveTab(windowId: number, tabId: number): void {
    const existing = this.#activeTabByWindow.get(windowId);
    if (!existing) {
      this.#activeTabByWindow.set(windowId, { current: tabId });
      return;
    }
    if (existing.current !== tabId) {
      this.#activeTabByWindow.set(windowId, {
        current: tabId,
        previous: existing.current,
      });
    }
  }

  /** Throttled non-blocking wake reconnect triggered by user/tab activity when disconnected and not paused */
  #maybeWakeConnection(_source: string): void {
    if (this.connection.isConnectedOrConnecting) {
      return;
    }
    const now = Date.now();
    if (now - this.#lastWakeAttemptAt < WAKE_RECONNECT_THROTTLE_MS) {
      return;
    }
    this.#lastWakeAttemptAt = now;
    void pausedItem
      .getValue()
      .then((paused) => {
        if (!paused) {
          this.connection.ensureConnected();
        }
      })
      .catch(() => {});
  }

  /** This browser profile's ID (`hello`'s `browserId`): the one in `storage.local`, or a new one kept there */
  #getBrowserId(): Promise<string> {
    this.#browserId ??= (async () => {
      const stored = await browserIdItem.getValue();
      if (isValidBrowserId(stored)) {
        return stored;
      }
      const browserId = createBrowserId();
      await browserIdItem.setValue(browserId);
      return browserId;
    })().catch((error: unknown) => {
      // Tried again on the next `hello`
      this.#browserId = null;
      throw error;
    });
    return this.#browserId;
  }

  // --- The daemon ---

  /** `code`: the pairing code the connection agreed on with the daemon, for a key the user didn't allow; null for one they did */
  async #onWelcome(
    welcome: Welcome,
    port: number,
    code: string | null,
  ): Promise<void> {
    this.#connectionGeneration += 1;
    const { publicKey, daemonVersion, protocol } = welcome;
    const paired = code === null;
    this.#daemon = { publicKey, code, paired };
    this.#lastSentStateJson = null;
    this.#defaultInstance = isDefaultInstanceState(welcome.defaultInstance)
      ? cloneDefaultInstanceState(welcome.defaultInstance)
      : null;
    await this.#setStatus({
      state: "connected",
      port,
      daemonVersion,
      publicKey,
      ...(code !== null && { code }),
      pairing: paired ? "paired" : "pending",
    });
    this.#report("daemon connected", {
      protocol,
      daemonVersion,
      paired,
    });
    await this.#updateBadge();
    await this.#sendState({ force: true });
  }

  async #handleRequest(
    request: ExtensionRequest,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const daemon = this.#daemon;
    if (!daemon?.paired) {
      throw createStructuredError(
        pairingRequiredMessage(daemon?.code ?? undefined),
        { errorCode: "NOT_PAIRED", retryable: false },
      );
    }
    switch (request.method) {
      case "detach": {
        const { tabId } = request.params;
        await this.debugger.detach(tabId);
        await restoreTabAutoDiscardable(tabId);
        return;
      }
      case "releaseTabDebugger": {
        const { tabId, reason } = request.params;
        const detached = await this.debugger.release(tabId, reason);
        if (detached) {
          await restoreTabAutoDiscardable(tabId);
        }
        return { tabId, detached };
      }
      case "getDiagnostics":
        return this.getDiagnostics(request.params);
      case "activity":
        await lastActiveSessionItem.setValue(request.params.sessionId);
        await this.#updateBadge();
        // Each batch of agent actions that worked counts towards asking for a review
        await this.#reportActivity();
        return;
    }
    if (await pausedItem.getValue()) {
      throw createStructuredError(PAUSED_MESSAGE, {
        errorCode: "PAUSED",
        retryable: false,
      });
    }
    if (isNativeTabOpsRequest(request)) {
      return this.nativeOps.handle(request, signal);
    }
    switch (request.method) {
      case "attach": {
        const { tabId } = request.params;
        await this.#requireExposedTab(tabId);
        // Again once attached: Stop or a navigation may have come meanwhile
        const target = await this.debugger.attach(tabId, async () => {
          if (await pausedItem.getValue()) {
            throw createStructuredError(PAUSED_MESSAGE, {
              errorCode: "PAUSED",
              retryable: false,
            });
          }
          await this.#requireExposedTab(tabId);
        });
        await protectTabAutoDiscardable(tabId, false);
        return target;
      }
      case "cdp": {
        const { method, params } = request.params;
        const denied = getDeniedCdpMessage(method);
        if (denied) {
          throw new Error(denied);
        }
        const url = getNavigationUrl(method, params);
        if (url !== null) {
          await this.#requireAllowedUrl(url);
        }
        return this.debugger.send(request.params);
      }
      case "createTab":
        return this.#createTab(request.params);
      case "closeTab": {
        const { tabId } = request.params;
        await this.#requireExposedTab(tabId);
        await closeAiTab(tabId);
        return;
      }
      case "activateTab": {
        const tab = await this.#requireExposedTab(request.params.tabId);
        await focusTab(tab);
        return;
      }
      case "groupTab":
        await this.#requireExposedTab(request.params.tabId);
        await groupTab(
          request.params.tabId,
          request.params.session,
          request.params.origin,
        );
        this.#scheduleState();
        return;
      case "protectTab":
        return this.#protectTab(
          request.params.tabId,
          request.params.autoDiscardable ?? false,
        );
      case "cleanupSession": {
        const result = await cleanupSession(request.params, {
          detachTab: async (tabId) => {
            const [released] = await Promise.all([
              this.debugger.detachChecked(tabId),
              this.nativeOps.disarmTab(tabId),
            ]);
            return released;
          },
        });
        const [lastActive, groups] = await Promise.all([
          lastActiveSessionItem.getValue(),
          sessionGroupsItem.getValue(),
        ]);
        if (lastActive && !groups.sessions[lastActive]) {
          await lastActiveSessionItem.setValue(null);
        }
        await this.#updateBadge();
        this.#scheduleState();
        return result;
      }
    }
    throw new Error(
      `Unknown request: ${(request as { method: string }).method}`,
    );
  }

  /** Reads the extension's diagnostics snapshot and session ring buffer (`getDiagnostics` RPC) */
  async getDiagnostics(
    params: { maxEvents?: number } = {},
  ): Promise<ExtensionDiagnostics> {
    const [instanceId, browserId] = await Promise.all([
      getOrCreateInstanceId(),
      this.#getBrowserId().catch(() => undefined),
    ]);
    return this.#diagnostics.snapshot({
      extensionVersion: browser.runtime.getManifest().version,
      protocolVersion: RELAY_PROTOCOL_VERSION,
      instanceId,
      ...(browserId !== undefined && { browserId }),
      swStartedAt: this.#swStartedAt,
      wsConnectedAt: this.connection.connectedAt,
      attachedTabIds: [...this.debugger.attachedTabIds],
      maxEvents: params.maxEvents,
    });
  }

  async #protectTab(
    tabId: number,
    autoDiscardable: boolean,
  ): Promise<ProtectTabResult> {
    const initial = await this.#requireExposedTab(tabId);
    let updated: Browser.tabs.Tab;
    if (autoDiscardable) {
      // Only restore `autoDiscardable: true` if this extension previously set it to `false`, preserving user-configured tabs
      await restoreTabAutoDiscardable(tabId);
      updated = await browser.tabs.get(tabId).catch(() => initial);
    } else {
      updated =
        (await protectTabAutoDiscardable(tabId, false)) ??
        (await browser.tabs.get(tabId).catch(() => initial));
    }
    const win = await browser.windows.get(updated.windowId).catch(() => null);
    const lifecycleTab = updated as Browser.tabs.Tab & { frozen?: boolean };
    this.#diagnostics.record({
      type: "tab_protect",
      level: "info",
      data: {
        tabId,
        autoDiscardable: updated.autoDiscardable ?? autoDiscardable,
        windowState: toTabWindowState(win?.state),
      },
    });
    this.#scheduleState();
    return {
      tabId,
      autoDiscardable: updated.autoDiscardable ?? autoDiscardable,
      discarded: Boolean(updated.discarded),
      frozen: Boolean(lifecycleTab.frozen),
      active: Boolean(updated.active),
      windowState: toTabWindowState(win?.state),
    };
  }

  /** Throws a message for the model unless agents may open the URL */
  async #requireAllowedUrl(url: string): Promise<void> {
    const rules = await this.#getExposureRules();
    if (!isExposedUrl(url, rules.fileAccess)) {
      throw new Error(`Agents can't open ${url}: it's a browser page`);
    }
  }

  async #createTab(params: ExtensionRequestMap["createTab"]["params"]) {
    const url = params.url ?? "about:blank";
    await this.#requireAllowedUrl(url);
    const tabId = await createSessionTab(url, params.session, {
      ...(params.windowId !== undefined && { windowId: params.windowId }),
      ...(params.newWindow !== undefined && { newWindow: params.newWindow }),
      ...(params.active !== undefined && { active: params.active }),
    });
    const tab = await browser.tabs.get(tabId).catch(() => null);
    this.#scheduleState();
    return {
      tabId,
      ...(tab?.windowId !== undefined && { windowId: tab.windowId }),
    };
  }

  async #isTabExposed(tabId: number): Promise<boolean> {
    return this.#requireExposedTab(tabId).then(
      () => true,
      () => false,
    );
  }

  /** Fast check whether `tab` belongs to a normal window using `windowTypeCache` + `windows.get`, falling back to `tabs.query` on Android Chromium where `windows.get` throws */
  async #isNormalWindowTab(tab: Browser.tabs.Tab): Promise<boolean> {
    const cachedType = this.#windowTypeCache.get(tab.windowId);
    if (cachedType !== undefined) {
      return cachedType === "normal";
    }
    const win = await browser.windows.get(tab.windowId).catch(() => null);
    if (win?.type) {
      this.#windowTypeCache.set(tab.windowId, win.type);
      return win.type === "normal";
    }
    // Android Chromium browsers (Kiwi, Cromite) can't answer `windows.get()`, though `tabs.query({ windowType: "normal" })` lists their tabs
    const normalTabs = await browser.tabs.query({
      windowId: tab.windowId,
      windowType: "normal",
    });
    return normalTabs.some((normal) => normal.id === tab.id);
  }

  /** The tab, if agents may use it; throws a message for the model otherwise */
  async #requireExposedTab(tabId: number): Promise<Browser.tabs.Tab> {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab) {
      throw createStructuredError(`Tab ${tabId} doesn't exist`, {
        errorCode: "TAB_NOT_FOUND",
        retryable: false,
      });
    }
    const rules = await this.#getExposureRules();
    if (isExposedTab(tab, rules)) {
      if (!(await this.#isNormalWindowTab(tab))) {
        throw createStructuredError(
          `Agents can't use tab ${tabId}: it isn't in a normal window`,
          { errorCode: "FORBIDDEN_TAB", retryable: false },
        );
      }
      return tab;
    }
    throw createStructuredError(
      `Agents can't use tab ${tabId}: ${
        tab.incognito && !rules.incognitoAccess
          ? "it's incognito, and the extension isn't allowed in incognito"
          : "it's discarded or a browser page"
      }`,
      { errorCode: "FORBIDDEN_TAB", retryable: false },
    );
  }

  async #setStatus(status: ConnectionStatus): Promise<void> {
    const previous = await connectionStatusItem.getValue();
    if (JSON.stringify(previous) === JSON.stringify(status)) {
      return;
    }
    await connectionStatusItem.setValue(status);
    if (
      status.state !== previous.state &&
      status.state !== "connected" &&
      status.state !== "searching"
    ) {
      this.#report("daemon connection failed", {
        reason: status.state,
        ...("daemonVersion" in status && {
          daemonVersion: status.daemonVersion,
        }),
      });
    }
  }

  async #setLegacyServer(present: boolean): Promise<void> {
    if ((await legacyServerItem.getValue()) === present) {
      return;
    }
    await legacyServerItem.setValue(present);
    if (present) {
      this.#report("daemon connection failed", { reason: "outdatedServer" });
    }
    await this.#updateBadge();
  }

  /** Passes an event to `onEvent`, whose errors never get in the way of the connection */
  #report(event: BrowserControlEvent, properties?: object): void {
    try {
      this.#onEvent?.(event, properties);
    } catch (error) {
      console.warn(`Couldn't report "${event}"`, error);
    }
  }

  /** Calls `onActivity`, whose errors never fail the daemon's `activity` request: the agent's actions worked */
  async #reportActivity(): Promise<void> {
    try {
      await this.#onActivity?.();
    } catch (error) {
      console.warn("Couldn't report activity", error);
    }
  }

  // --- Events ---

  /** Sends an event to the daemon, if it's connected and paired */
  #emit(event: ExtensionEvent): void {
    if (this.#daemon?.paired) {
      this.connection.sendEvent(event);
    }
  }

  async #onDebuggerDetach(tabId: number, reason: string): Promise<void> {
    // Emit `detached` synchronously before async `tabs.update` IPC so the daemon observes detach without delay
    this.#emit({ type: "detached", data: { tabId, reason } });
    await restoreTabAutoDiscardable(tabId);
    // Cancel on Chrome's debugging bar: the user wants every agent to stop
    if (reason === "canceled_by_user") {
      await this.stop();
    }
  }

  async #onTabUpdated(
    tabId: number,
    changeInfo: Browser.tabs.OnUpdatedInfo,
  ): Promise<void> {
    this.#maybeWakeConnection("tab-updated");
    if ("groupId" in changeInfo || "pinned" in changeInfo) {
      const assignment = await updateTabAssignment(tabId);
      if (assignment) {
        this.#emit({ type: "tabAssigned", data: assignment });
      }
    }
    if (
      (changeInfo.url !== undefined || changeInfo.discarded) &&
      this.debugger.isAttached(tabId)
    ) {
      await this.#enforceTabRule(tabId);
    }
    if (STATE_CHANGES.some((key) => key in changeInfo)) {
      this.#scheduleState();
    }
  }

  async #onTabReplaced(
    addedTabId: number,
    removedTabId: number,
  ): Promise<void> {
    this.nativeOps.onTabReplaced(addedTabId, removedTabId);
    await replaceTrackedTab(addedTabId, removedTabId);
    for (const [windowId, active] of this.#activeTabByWindow) {
      if (active.current === removedTabId) {
        this.#activeTabByWindow.set(windowId, {
          current: addedTabId,
          previous: active.previous,
        });
      } else if (active.previous === removedTabId) {
        this.#activeTabByWindow.set(windowId, {
          current: active.current,
          previous: addedTabId,
        });
      }
    }
    this.#scheduleState();
  }

  /**
   * A window of this profile gained focus: records when (`lastFocusedAt`), so the daemon opens agents' new tabs in the browser the user used last, and triggers a throttled non-blocking wake reconnect if disconnected and not paused. Only normal windows the extension exposes count, where agents' tabs open: not `WINDOW_ID_NONE` (focus left the browser), DevTools or popups, nor incognito windows unless the extension is allowed there
   */
  async #onFocusChanged(windowId: number, at: number): Promise<void> {
    if (windowId === (browser.windows.WINDOW_ID_NONE ?? -1)) {
      return;
    }
    this.#maybeWakeConnection("window-focus");
    const window = await browser.windows.get(windowId).catch(() => null);
    if (window?.type !== "normal") {
      return;
    }
    if (window.incognito) {
      const rules = await this.#getExposureRules();
      if (
        !rules.incognitoAccess &&
        !(await this.#getExposureRules({ forceRefresh: true })).incognitoAccess
      ) {
        return;
      }
    }
    // Focus events' checks may finish out of order: keep the latest
    if (((await lastFocusedAtItem.getValue()) ?? 0) >= at) {
      return;
    }
    await lastFocusedAtItem.setValue(at);
    this.#scheduleState();
  }

  async #onTabRemoved(tabId: number): Promise<void> {
    this.nativeOps.onTabRemoved(tabId);
    clearAutoDiscardableTracking(tabId);
    for (const [windowId, active] of this.#activeTabByWindow) {
      if (active.current === tabId && active.previous === undefined) {
        this.#activeTabByWindow.delete(windowId);
      } else if (active.current === tabId) {
        this.#activeTabByWindow.set(windowId, { current: active.previous! });
      } else if (active.previous === tabId) {
        this.#activeTabByWindow.set(windowId, { current: active.current });
      }
    }
    if (this.#trackedTabIds === null || this.#trackedTabIds.has(tabId)) {
      await forgetTab(tabId);
    }
    this.#scheduleState();
  }

  /** Detaches a single attached tab if agents may no longer use it (e.g. navigated to a browser page or discarded) */
  async #enforceTabRule(tabId: number): Promise<void> {
    if (!this.debugger.isAttached(tabId)) {
      return;
    }
    const [rules, tab] = await Promise.all([
      this.#getExposureRules(),
      browser.tabs.get(tabId).catch(() => null),
    ]);
    if (!tab) {
      return;
    }
    if (!isExposedTab(tab, rules)) {
      await this.#detachForRules(tabId);
    }
  }

  async #detachForRules(tabId: number): Promise<void> {
    if (!this.debugger.isAttached(tabId)) {
      return;
    }
    await this.debugger.detach(tabId);
    await restoreTabAutoDiscardable(tabId);
    this.#emit({
      type: "detached",
      data: { tabId, reason: "not_allowed" },
    });
  }

  /**
   * An attached tab starts loading a page: detaches before a browser page commits, rather than after (`tabs.onUpdated`), so the daemon gets none of it
   */
  async #onBeforeNavigate({
    tabId,
    frameId,
    url,
  }: Browser.webNavigation.WebNavigationBaseCallbackDetails): Promise<void> {
    if (frameId !== 0 || !this.debugger.isAttached(tabId)) {
      return;
    }
    const rules = await this.#getExposureRules();
    if (!isExposedUrl(url, rules.fileAccess)) {
      await this.#detachForRules(tabId);
      this.#scheduleState();
    }
  }

  /**
   * A page opened a tab (`target=_blank`, `window.open`). `openerTabId` can be null, so this comes from `webNavigation.onCreatedNavigationTarget`. Reported only for openers agents use; a popup window is moved into a normal window first, since the debugger can't attach in popups, the tab joins its opener's group, gets `autoDiscardable: false`, and if a background managed tab's `_blank` stole the user's active tab focus, immediately restores the user's previous active tab.
   */
  async #onTabOpened({
    sourceTabId,
    tabId,
    url,
  }: Browser.webNavigation.WebNavigationSourceCallbackDetails): Promise<void> {
    if (!this.#daemon?.paired || (await pausedItem.getValue())) {
      return;
    }
    const groups = await sessionGroupsItem.getValue();
    const sessionId = groups.tabSessions[sourceTabId];
    if (!this.debugger.isAttached(sourceTabId) && !sessionId) {
      return;
    }
    const [opener, tab] = await Promise.all([
      browser.tabs.get(sourceTabId).catch(() => null),
      browser.tabs.get(tabId).catch(() => null),
    ]);
    if (!opener || !tab) {
      return;
    }
    // Before moving anything: tabs agents may not use stay where they are
    const rules = await this.#getExposureRules();
    if (!isExposedUrl(url, rules.fileAccess)) {
      return;
    }
    const window = await browser.windows.get(tab.windowId).catch(() => null);
    if (window?.type === "popup") {
      await moveIntoWindow(tabId, opener.windowId).catch((error: unknown) => {
        console.warn("Couldn't move a popup into a window", error);
      });
    }
    // Restore the user's previous active tab IMMEDIATELY (before async `groupTab`) if a background managed opener's `_blank` tab stole focus, verifying the user hasn't already switched tabs
    const afterMoveTab = await browser.tabs.get(tabId).catch(() => tab);
    if (afterMoveTab.active && !opener.active) {
      const tracked = this.#activeTabByWindow.get(afterMoveTab.windowId);
      const restoreTabId =
        tracked?.current === tabId ? tracked.previous : undefined;
      if (restoreTabId !== undefined && restoreTabId !== tabId) {
        const previousExists = await browser.tabs
          .get(restoreTabId)
          .catch(() => null);
        if (previousExists) {
          await retryTransientChromeApi(
            () => browser.tabs.update(restoreTabId, { active: true }),
            { label: `restore focus tab ${restoreTabId}` },
          ).catch(() => {});
        }
      }
    }
    // Protect newly opened managed child tabs from Memory Saver discarding
    await protectTabAutoDiscardable(tabId, false);
    // Child tab inherits "ai" origin ONLY if opener is "ai", else "user"
    const origin: TabOrigin =
      groups.tabOrigins[sourceTabId] === "ai" ? "ai" : "user";
    const session = sessionId ? groups.sessions[sessionId] : undefined;
    if (sessionId && session) {
      await groupTab(
        tabId,
        {
          id: sessionId,
          name: session.name,
          ...(session.clientName !== undefined && {
            clientName: session.clientName,
          }),
        },
        origin,
      ).catch((error: unknown) => {
        console.warn("Couldn't group an opened tab", error);
      });
    }
    this.#emit({
      type: "tabOpened",
      data: { tabId, openerTabId: sourceTabId, url, origin },
    });
  }

  #scheduleState(): void {
    if (this.#stateSending) {
      this.#statePending = true;
      return;
    }
    if (this.#stateTimer !== undefined) {
      return;
    }
    this.#stateTimer = setTimeout(() => {
      this.#stateTimer = undefined;
      void this.#sendState();
    }, STATE_DEBOUNCE_MS);
  }

  async #sendState(options: { force?: boolean } = {}): Promise<void> {
    if (!this.#daemon) {
      return;
    }
    if (options.force) {
      clearTimeout(this.#stateTimer);
      this.#stateTimer = undefined;
    }
    if (this.#stateSending) {
      this.#statePending = true;
      return;
    }
    this.#stateSending = true;
    try {
      do {
        this.#statePending = false;
        if (!this.#daemon) {
          return;
        }
        const data = await this.getState();
        const serialized = JSON.stringify(data);
        if (options.force || serialized !== this.#lastSentStateJson) {
          this.#lastSentStateJson = serialized;
          this.connection.sendEvent({ type: "state", data });
        }
        options = {};
      } while (this.#statePending && this.#daemon);
    } finally {
      this.#stateSending = false;
    }
  }

  /** What the extension reports to the daemon: nothing about the user (tabs, the browser's name, focus, cleanup policy) until they allowed its key */
  async getState(): Promise<ExtensionState> {
    const paused = await pausedItem.getValue();
    if (!this.#daemon?.paired) {
      return { tabs: [], paused, pairing: "pending" };
    }
    const [
      tabs,
      rawWindows,
      rawChromeGroups,
      rules,
      groups,
      aiWindowIds,
      profile,
      cleanupPolicy,
    ] = await Promise.all([
      browser.tabs.query({ windowType: "normal" }),
      browser.windows
        .getAll({ windowTypes: ["normal"] })
        .catch(() => [] as Browser.windows.Window[]),
      typeof browser.tabGroups?.query === "function"
        ? browser.tabGroups
            .query({})
            .catch(() => [] as Browser.tabGroups.TabGroup[])
        : Promise.resolve([] as Browser.tabGroups.TabGroup[]),
      this.#getExposureRules(),
      sessionGroupsItem.getValue(),
      getAiWindowIds(),
      getProfileState(),
      getCleanupPolicy(),
    ]);
    const exposedTabs = tabs.filter((tab) => isExposedTab(tab, rules));
    const tabsByWindow = new Map<number, Browser.tabs.Tab[]>();
    const tabCountByGroup = new Map<number, number>();
    for (const tab of tabs) {
      if (tab.incognito && !rules.incognitoAccess) {
        continue;
      }
      let winBucket = tabsByWindow.get(tab.windowId);
      if (!winBucket) {
        winBucket = [];
        tabsByWindow.set(tab.windowId, winBucket);
      }
      winBucket.push(tab);
      if (tab.groupId !== undefined && tab.groupId !== -1) {
        tabCountByGroup.set(
          tab.groupId,
          (tabCountByGroup.get(tab.groupId) ?? 0) + 1,
        );
      }
    }

    const windows: ExposedWindow[] = rawWindows
      .filter(
        (win): win is Browser.windows.Window & { id: number } =>
          win.id !== undefined && (!win.incognito || rules.incognitoAccess),
      )
      .map((win) => {
        const winTabs = tabsByWindow.get(win.id) ?? [];
        const allTabsAi =
          winTabs.length > 0 &&
          winTabs.every(
            (t) => t.id !== undefined && groups.tabOrigins[t.id] === "ai",
          );
        const aiOwned = aiWindowIds.has(win.id) || allTabsAi;
        return {
          windowId: win.id,
          focused: Boolean(win.focused),
          state: toTabWindowState(win.state),
          incognito: Boolean(win.incognito),
          tabCount: winTabs.length,
          ...(aiOwned && { aiOwned: true }),
          ...(typeof win.left === "number" && { left: win.left }),
          ...(typeof win.top === "number" && { top: win.top }),
          ...(typeof win.width === "number" && { width: win.width }),
          ...(typeof win.height === "number" && { height: win.height }),
        };
      });

    const exposedGroups: ExposedTabGroup[] = rawChromeGroups.map((group) => {
      const sessionId = getSessionIdForGroup(groups, group.id) ?? undefined;
      return {
        groupId: group.id,
        windowId: group.windowId,
        title: group.title ?? "",
        color: group.color ?? "grey",
        collapsed: Boolean(group.collapsed),
        ...(sessionId !== undefined && { sessionId }),
        tabCount: tabCountByGroup.get(group.id) ?? 0,
      };
    });

    return {
      paused,
      pairing: "paired",
      ...profile,
      cleanupPolicy,
      windows,
      groups: exposedGroups,
      tabs: exposedTabs.map((tab) => {
        const tabId = tab.id!;
        const sessionId = groups.tabSessions[tabId];
        const origin = groups.tabOrigins[tabId];
        const tabLifecycle = tab as Browser.tabs.Tab & { frozen?: boolean };
        return {
          tabId,
          windowId: tab.windowId,
          url: getTabUrl(tab),
          title: tab.title ?? "",
          active: tab.active,
          pinned: tab.pinned,
          ...(sessionId && { sessionId }),
          ...(origin && { origin }),
          attached: this.debugger.isAttached(tabId),
          ...(typeof tabLifecycle.frozen === "boolean" && {
            frozen: tabLifecycle.frozen,
          }),
          ...(typeof tab.autoDiscardable === "boolean" && {
            autoDiscardable: tab.autoDiscardable,
          }),
        };
      }),
    };
  }

  async #updateBadge(): Promise<void> {
    const [legacyServer, lastActiveSession, groups] = await Promise.all([
      legacyServerItem.getValue(),
      lastActiveSessionItem.getValue(),
      sessionGroupsItem.getValue(),
    ]);
    await updateBadge({
      pairingPending: this.#daemon !== null && !this.#daemon.paired,
      legacyServer,
      attachedCount: this.debugger.attachedTabIds.size,
      activeNativeCount:
        this.nativeOps.inFlightCount + this.nativeOps.armedTabCount,
      color:
        (lastActiveSession && groups.sessions[lastActiveSession]?.color) ||
        null,
    });
  }

  // --- The popup ---

  /** **Stop**: detaches every tab, so Chrome's debugging bar goes away, restores `autoDiscardable`, and refuses agents' commands until **Resume**. Never closes tabs */
  async stop(): Promise<void> {
    await pausedItem.setValue(true);
    const tabIds = [...this.debugger.attachedTabIds];
    const groups = await sessionGroupsItem.getValue();
    const restoreIds = new Set<number>([
      ...tabIds,
      ...Object.keys(groups.tabSessions).map(Number),
    ]);
    await Promise.all([this.debugger.detachAll(), this.nativeOps.disarmAll()]);
    await Promise.all(
      [...restoreIds].map((tabId) => restoreTabAutoDiscardable(tabId)),
    );
    for (const tabId of tabIds) {
      this.#emit({ type: "detached", data: { tabId, reason: "paused" } });
    }
    await this.#sendState({ force: true });
  }

  async resume(): Promise<void> {
    await pausedItem.setValue(false);
    this.connection.ensureConnected();
    await this.#sendState({ force: true });
  }

  /** **Allow**: trusts the connected daemon's key from now on */
  async allow(publicKey: string): Promise<void> {
    const daemon = this.#daemon;
    if (!daemon || daemon.publicKey !== publicKey) {
      throw new Error("This Browser MCP server is no longer connected");
    }
    await addPairedKey(publicKey);
    daemon.paired = true;
    const status = await connectionStatusItem.getValue();
    if (status.state === "connected") {
      await this.#setStatus({ ...status, pairing: "paired" });
    }
    this.#report("daemon paired");
    await this.#updateBadge();
    await this.#sendState({ force: true });
  }

  /** Sets the port to look for the daemon on (the one given to its `--port`), or `null` for `RELAY_PORTS`, and looks again */
  async setRelayPort(port: number | null): Promise<void> {
    if (port !== null && !isValidRelayPort(port)) {
      throw new Error(`Invalid port: ${port}`);
    }
    await relayPortItem.setValue(port);
    this.connection.reconnect();
  }

  /** Names this browser profile (`label`), or unsets the name with `null` or an empty one, and tells the daemon at once */
  async setLabel(label: string | null): Promise<void> {
    if (label !== null && typeof label !== "string") {
      throw new Error("Invalid browser name");
    }
    await browserLabelItem.setValue(normalizeBrowserLabel(label));
    await this.#sendState({ force: true });
  }

  /** Updates the session cleanup policy and informs a paired daemon at once */
  async setCleanupPolicy(policy: CleanupPolicy): Promise<void> {
    await persistCleanupPolicy(policy);
    await this.#sendState({ force: true });
  }

  /** Sets (`instanceId`) or clears (`null`) the global unique default browser instance via the daemon */
  async setDefaultInstance(instanceId: string | null): Promise<void> {
    if (
      instanceId !== null &&
      (typeof instanceId !== "string" || instanceId.trim().length === 0)
    ) {
      throw new Error("Invalid instance ID");
    }
    if (!this.#daemon?.paired || !this.connection.isWelcomed) {
      throw new Error("Not connected to a paired Browser MCP server");
    }
    const normalized = instanceId === null ? null : instanceId.trim();
    const sent = this.connection.sendSetDefaultInstance(normalized);
    if (!sent) {
      throw new Error("Not connected to the Browser MCP server");
    }
    // Optimistically reflect the update until the authoritative `default_instance` broadcast arrives
    const [ownInstanceId, ownLabel] = await Promise.all([
      getOrCreateInstanceId(),
      browserLabelItem.getValue(),
    ]);
    const previous = this.#defaultInstance;
    const connectedInstances = previous?.connectedInstances?.map((item) => ({
      ...item,
      isDefault: normalized !== null && item.instanceId === normalized,
    }));
    const matchedName =
      normalized === null
        ? null
        : normalized === ownInstanceId
          ? (normalizeBrowserLabel(ownLabel) ??
            connectedInstances?.find((i) => i.instanceId === normalized)
              ?.name ??
            null)
          : (connectedInstances?.find((i) => i.instanceId === normalized)
              ?.name ?? null);
    this.#defaultInstance = {
      defaultInstanceId: normalized,
      defaultBrowserName: matchedName,
      defaultOnline:
        normalized !== null &&
        (normalized === ownInstanceId ||
          Boolean(
            connectedInstances?.some((i) => i.instanceId === normalized),
          )),
      updatedAt: Date.now(),
      ...(connectedInstances !== undefined && { connectedInstances }),
    };
    this.#diagnostics.record({
      type: "default_instance_request",
      level: "info",
      data: { instanceId: normalized },
    });
  }

  async switchToTab(tabId: number): Promise<void> {
    await focusTab(await browser.tabs.get(tabId));
  }

  /** Manually cleans up a single task session from the popup UI */
  async cleanupSessionManual(sessionId: string): Promise<void> {
    await cleanupSession(
      { sessionId, reason: "manual" },
      {
        detachTab: async (tabId) => {
          const [released] = await Promise.all([
            this.debugger.detachChecked(tabId),
            this.nativeOps.disarmTab(tabId),
          ]);
          return released;
        },
      },
    );
    const [lastActive, groups] = await Promise.all([
      lastActiveSessionItem.getValue(),
      sessionGroupsItem.getValue(),
    ]);
    if (lastActive && !groups.sessions[lastActive]) {
      await lastActiveSessionItem.setValue(null);
    }
    await this.#updateBadge();
    this.#scheduleState();
  }

  /** What the popup shows */
  async getView(): Promise<BrowserControlView> {
    const [
      connection,
      legacyServer,
      paused,
      groups,
      relayPort,
      label,
      instanceId,
      cleanupPolicy,
      tabs,
      normalWindows,
      diagnostics,
    ] = await Promise.all([
      connectionStatusItem.getValue(),
      legacyServerItem.getValue(),
      pausedItem.getValue(),
      sessionGroupsItem.getValue(),
      relayPortItem.getValue(),
      browserLabelItem.getValue(),
      getOrCreateInstanceId(),
      getCleanupPolicy(),
      browser.tabs.query({}),
      browser.windows
        .getAll({ windowTypes: ["normal"] })
        .catch(() => [] as Browser.windows.Window[]),
      this.getDiagnostics({ maxEvents: 0 }).catch(() => null),
    ]);
    const tabsById = new Map(tabs.map((tab) => [tab.id, tab]));

    const sessions: BrowserControlSession[] = Object.entries(groups.sessions)
      .map(([id, session]) => ({
        id,
        name: session.name,
        ...(session.clientName !== undefined && {
          clientName: session.clientName,
        }),
        color: session.color,
        tabs: Object.entries(groups.tabSessions)
          .filter(([, sessionId]) => sessionId === id)
          .flatMap(([tabIdStr]) => {
            const tabId = Number(tabIdStr);
            const tab = tabsById.get(tabId);
            const tabLifecycle = tab as
              | (Browser.tabs.Tab & { frozen?: boolean })
              | undefined;
            return tab
              ? [
                  {
                    tabId,
                    windowId: tab.windowId,
                    title: tab.title || getTabUrl(tab),
                    url: getTabUrl(tab),
                    attached: this.debugger.isAttached(tabId),
                    origin: groups.tabOrigins[tabId] ?? "user",
                    active: Boolean(tab.active),
                    ...(typeof tabLifecycle?.frozen === "boolean" && {
                      frozen: tabLifecycle.frozen,
                    }),
                    ...(typeof tab.discarded === "boolean" && {
                      discarded: tab.discarded,
                    }),
                    ...(this.nativeOps.isNetCaptureArmed(tabId) && {
                      netCaptureArmed: true,
                    }),
                  },
                ]
              : [];
          }),
      }))
      .filter((session) => session.tabs.length > 0);

    const managedTabCount = sessions.reduce(
      (sum, session) => sum + session.tabs.length,
      0,
    );
    const windowIdsFromTabs = new Set(tabs.map((t) => t.windowId));
    const windowCount =
      normalWindows.length > 0 ? normalWindows.length : windowIdsFromTabs.size;

    const daemonVersion =
      connection.state === "connected" ||
      connection.state === "updateServer" ||
      connection.state === "updateExtension"
        ? connection.daemonVersion
        : undefined;

    return {
      connection,
      legacyServer,
      paused,
      relayPort,
      label,
      instanceId,
      ...(daemonVersion !== undefined && { daemonVersion }),
      cleanupPolicy,
      defaultInstance: this.#defaultInstance,
      windowCount,
      managedTabCount,
      ...(diagnostics && {
        diagnosticsSummary: {
          reconnectCount: diagnostics.reconnectCount,
          lastDisconnectReason: diagnostics.lastDisconnectReason,
          wsConnectedAt: diagnostics.wsConnectedAt,
          swStartedAt: diagnostics.swStartedAt,
        },
      }),
      sessions,
    };
  }
}

function cloneDefaultInstanceState(
  state: DefaultInstanceState,
): DefaultInstanceState {
  return {
    defaultInstanceId: state.defaultInstanceId,
    ...(state.defaultBrowserName !== undefined && {
      defaultBrowserName: state.defaultBrowserName,
    }),
    ...(state.defaultOnline !== undefined && {
      defaultOnline: state.defaultOnline,
    }),
    ...(state.updatedAt !== undefined && { updatedAt: state.updatedAt }),
    ...(state.connectedInstances !== undefined && {
      connectedInstances: state.connectedInstances.map((item) => ({ ...item })),
    }),
  };
}

function toTabWindowState(state: string | undefined): TabWindowState {
  switch (state) {
    case "normal":
    case "minimized":
    case "maximized":
    case "fullscreen":
    case "locked-fullscreen":
      return state;
    default:
      return "unknown";
  }
}

/** What a paired daemon's `state` says about this browser profile: its name and when it was last focused, each only once there is one */
async function getProfileState(): Promise<
  Pick<ExtensionState, "label" | "lastFocusedAt">
> {
  const [stored, lastFocusedAt] = await Promise.all([
    browserLabelItem.getValue(),
    lastFocusedAtItem.getValue(),
  ]);
  // Normalized again, in case it was set some other way (the service worker's console)
  const label = normalizeBrowserLabel(stored);
  return {
    ...(label && { label }),
    ...(lastFocusedAt !== null && { lastFocusedAt }),
  };
}

async function getExposureRules(): Promise<ExposureRules> {
  const fileAccess = await browser.extension
    .isAllowedFileSchemeAccess()
    .then(Boolean)
    .catch(() => false);
  const incognitoAccess = await browser.extension
    .isAllowedIncognitoAccess()
    .then(Boolean)
    .catch(() => false);
  return { fileAccess, incognitoAccess };
}

/**
 * Moves a tab out of a popup window into the opener's window. Chrome moves tabs only between normal windows, so a popup's tab first goes into a new normal window of its own (`windows.create({ tabId })`), which closes once it's moved on
 */
async function moveIntoWindow(tabId: number, windowId: number): Promise<void> {
  try {
    await retryTransientChromeApi(
      () => browser.tabs.move(tabId, { windowId, index: -1 }),
      { label: `tabs.move(${tabId} -> ${windowId})` },
    );
  } catch {
    await retryTransientChromeApi(
      () => browser.windows.create({ tabId, type: "normal", focused: false }),
      { label: `windows.create(tabId=${tabId})` },
    );
    await retryTransientChromeApi(
      () => browser.tabs.move(tabId, { windowId, index: -1 }),
      { label: `tabs.move(${tabId} -> ${windowId})` },
    );
  }
}

/** Activates the tab and focuses its window, where the browser can: Android Chromium browsers have one window, which `windows.update()` may refuse */
async function focusTab(tab: Browser.tabs.Tab): Promise<void> {
  await Promise.all([
    retryTransientChromeApi(
      () => browser.tabs.update(tab.id!, { active: true }),
      { label: `focusTab tabs.update(${tab.id})` },
    ),
    retryTransientChromeApi(
      () => browser.windows.update(tab.windowId, { focused: true }),
      { label: `focusTab windows.update(${tab.windowId})` },
    ).catch((error: unknown) => {
      console.warn("Couldn't focus a window", error);
    }),
  ]);
}

function addListener<Listener extends (...args: never[]) => unknown>(
  event: {
    addListener: (listener: Listener) => void;
    removeListener: (listener: Listener) => void;
  },
  listener: Listener,
): () => void {
  event.addListener(listener);
  return () => event.removeListener(listener);
}

/** The browser's name and version, e.g. `Chrome` and `142.0.0.0`, from `navigator.userAgentData` (Chromium only) */
function getBrowserInfo(): BrowserInfo {
  const userAgentData = (
    navigator as Navigator & {
      userAgentData?: { brands: { brand: string; version: string }[] };
    }
  ).userAgentData;
  const brands = userAgentData?.brands ?? [];
  const brand =
    brands.find(({ brand }) => !/not.?a.?brand|chromium/i.test(brand)) ??
    brands.find(({ brand }) => /chromium/i.test(brand));
  return {
    name: brand?.brand.replace(/^(Google|Microsoft) /, "") ?? "Chromium",
    version: brand?.version ?? "",
    userAgent: navigator.userAgent,
  };
}
