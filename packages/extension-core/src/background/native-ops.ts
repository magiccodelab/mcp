import { type Browser, browser } from "wxt/browser";

import type {
  ExtensionRequest,
  ExtensionRequestMap,
  NativeCaptureFormat,
  NativeCapturedNetworkEntry,
  NativeClickParams,
  NativeDomQuietConfig,
  NativeDomQuietState,
  NativeFetchParams,
  NativeInputParams,
  NativeInteractAction,
  NativeNetCaptureConfig,
  NativeQueryParams,
  NativeScriptWorld,
  NativeScrollParams,
  NativeTabGroupInfo,
  NativeTabInfo,
  NativeTabOpsMethod,
  NativeWaitUntil,
  NativeWindowInfo,
  TabWindowState,
  WindowOpsMethod,
} from "@browsermcp/protocol";

import {
  type PersistedArmedNetTab,
  armedNetTabsItem,
  sessionGroupsItem,
} from "../storage";
import { TAB_GROUP_COLORS, type TabGroupColor } from "../types";
import {
  createStructuredError,
  retryTransientChromeApi,
  withSafeTimeout,
} from "./chrome-retry";
import { type ExposureRules, getTabUrl, isExposedTab } from "./exposure";
import {
  closeAiTab,
  createSessionTab,
  getAiWindowIds,
  getSessionIdForGroup,
  groupTab,
  protectTabAutoDiscardable,
  syncUpdatedGroup,
  trackAiWindow,
  untrackAiWindow,
  withSessionGroups,
} from "./tab-groups";

const DEFAULT_NAV_TIMEOUT_MS = 30_000;
/** Default Edge Sleeping Tabs / hung-renderer circuit-breaker timeout for `scripting.executeScript` and `tabs.sendMessage` */
const DEFAULT_SCRIPT_TIMEOUT_MS = 8_000;
const DEFAULT_WAIT_TIMEOUT_MS = 15_000;
const DEFAULT_WAIT_POLL_MS = 250;
const MAX_WAIT_POLL_MS = 1_000;
const MAX_TIMEOUT_MS = 180_000;
/** Dedup window to prevent `tabs.onUpdated(loading)` and `webNavigation.onCommitted` from double-injecting the same navigation */
const NAV_INJECT_DEDUP_MS = 1_000;
/** Minimum interval between `chrome.tabs.captureVisibleTab` calls (Chrome `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2`) */
const DEFAULT_CAPTURE_MIN_INTERVAL_MS = 550;
const DPR_PROBE_TIMEOUT_MS = 1_000;

const DEFAULT_MAX_NET_ENTRIES = 100;
const MAX_NET_ENTRIES = 500;
const DEFAULT_MAX_BODY_BYTES = 512 * 1024;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_PATTERN_CACHE_ENTRIES = 128;

/** Internal runtime message type between ISOLATED bridge and background service worker */
const NET_CAPTURE_RUNTIME_MSG = "nativeNetCaptureEntry";

const sharedUtf8Encoder = new TextEncoder();
const sharedUtf8Decoder = new TextDecoder("utf-8", { fatal: false });

type CompiledUrlPattern =
  | { kind: "all" }
  | { kind: "regex"; re: RegExp }
  | { kind: "substr"; needle: string };

const compiledPatternCache = new Map<string, CompiledUrlPattern>();

type NetCapturePayload = {
  url: string;
  method: string;
  status: number;
  contentType: string;
  body: string;
  truncated: boolean;
  timestamp: number;
};

type InjectNetTrigger = {
  kind: "arm" | "committed" | "loading" | "replaced";
  url?: string;
  documentId?: string;
  force?: boolean;
};

type ArmedNetTab = {
  tabId: number;
  config: Required<
    Pick<NativeNetCaptureConfig, "urlPatterns" | "maxEntries" | "maxBodyBytes">
  >;
  /** Random same-world CustomEvent name used to update/disarm the MAIN observer */
  mainCtrlEvent: string;
  /** Random same-world CustomEvent name used to update/disarm the ISOLATED bridge */
  isolatedCtrlEvent: string;
  /** Random postMessage property key used for MAIN -> ISOLATED delivery */
  dataChannel: string;
  /** Random per-tab token checked in runtime.onMessage */
  sessionToken: string;
  entries: NativeCapturedNetworkEntry[];
  nextIndex: number;
  injectQueue: Promise<void>;
  injectInFlight: boolean;
  lastInjectedUrl: string | null;
  lastInjectedDocumentId: string | null;
  lastInjectedAt: number;
  sawCompleteSinceLastInject: boolean;
};

export type NativeTabOpsDeps = {
  requireExposedTab: (tabId: number) => Promise<Browser.tabs.Tab>;
  requireAllowedUrl: (url: string) => Promise<void>;
  getExposureRules: () => Promise<ExposureRules>;
  scheduleState: () => void;
  /** Optional callback before closing tabs inside an AI window (e.g. detach debugger) */
  detachTab?: (tabId: number) => Promise<boolean | void>;
  /** Optional notification when in-flight native op count or armed net capture state changes */
  onActivityChange?: () => void;
  /** Override minimum spacing between `captureVisibleTab` calls (defaults to 550ms) */
  captureMinIntervalMs?: number;
  /** Override default circuit-breaker timeout for `executeScript` / `sendMessage` (defaults to 8000ms) */
  scriptTimeoutMs?: number;
};

export type NativeTabOpsRequest = Extract<
  ExtensionRequest,
  { method: NativeTabOpsMethod | WindowOpsMethod }
>;

export function isNativeTabOpsRequest(
  request: ExtensionRequest,
): request is NativeTabOpsRequest {
  return request.method.startsWith("native");
}

function compileUrlPatternCached(pattern: string): CompiledUrlPattern {
  const cached = compiledPatternCache.get(pattern);
  if (cached) {
    return cached;
  }
  const trimmed = pattern.trim();
  let compiled: CompiledUrlPattern;
  if (!trimmed || trimmed === "*") {
    compiled = { kind: "all" };
  } else if (
    trimmed.length > 2 &&
    trimmed.startsWith("/") &&
    trimmed.endsWith("/")
  ) {
    try {
      compiled = { kind: "regex", re: new RegExp(trimmed.slice(1, -1), "i") };
    } catch {
      compiled = { kind: "substr", needle: trimmed };
    }
  } else if (trimmed.includes("*")) {
    const escaped = trimmed
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*");
    compiled = { kind: "regex", re: new RegExp(escaped, "i") };
  } else {
    compiled = { kind: "substr", needle: trimmed };
  }
  if (compiledPatternCache.size >= MAX_PATTERN_CACHE_ENTRIES) {
    const oldest = compiledPatternCache.keys().next().value;
    if (oldest !== undefined) {
      compiledPatternCache.delete(oldest);
    }
  }
  compiledPatternCache.set(pattern, compiled);
  return compiled;
}

/**
 * Matches a URL against a user-supplied pattern:
 * - `""` or `"*"` matches everything
 * - `"/regex/"` compiles a case-insensitive RegExp
 * - patterns containing `*` match as wildcards
 * - plain strings match by substring (`url.includes(pattern)`)
 */
export function matchesUrlPattern(url: string, pattern: string): boolean {
  const compiled = compileUrlPatternCached(pattern);
  if (compiled.kind === "all") {
    return true;
  }
  if (compiled.kind === "regex") {
    return compiled.re.test(url);
  }
  return url.includes(compiled.needle);
}

/**
 * Zero-debugger native tab, scripting, human-like interaction, wait, and passive network capture engine.
 *
 * Uses ONLY `chrome.tabs`, `chrome.tabGroups`, `chrome.windows`, `chrome.webNavigation`,
 * and `chrome.scripting` — never `chrome.debugger` — so no debugging infobar, `Runtime.enable`,
 * Playwright utility world, or static DOM/global fingerprint is introduced.
 */
export class NativeTabOps {
  readonly #deps: NativeTabOpsDeps;
  readonly #armedTabs = new Map<number, ArmedNetTab>();
  /** Randomized per-tab ISOLATED-world symbol keys for zero-DOM-event `domQuiet` MutationObserver probes */
  readonly #domQuietCtrlEvents = new Map<number, string>();
  readonly #captureMinIntervalMs: number;
  readonly #defaultScriptTimeoutMs: number;
  /** Per-window serialization for `captureVisibleTab` so different windows capture concurrently */
  readonly #captureWindowQueues = new Map<number, Promise<unknown>>();
  /** Last capture timestamp per window to enforce per-window spacing */
  readonly #captureLastByWindow = new Map<number, number>();
  /** Global sliding-window rate limiter matching Chrome's MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND (= 2) */
  #captureQuotaQueue: Promise<unknown> = Promise.resolve();
  readonly #captureGlobalTimestamps: number[] = [];
  #armedPersistQueue: Promise<void> = Promise.resolve();
  #inFlightOps = 0;

  constructor(deps: NativeTabOpsDeps) {
    this.#deps = deps;
    this.#captureMinIntervalMs =
      deps.captureMinIntervalMs ?? DEFAULT_CAPTURE_MIN_INTERVAL_MS;
    this.#defaultScriptTimeoutMs =
      deps.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS;
  }

  /** Number of currently running native operations (for Zero-CDP badge / telemetry) */
  get inFlightCount(): number {
    return this.#inFlightOps;
  }

  /** Number of tabs currently armed with passive network capture */
  get armedTabCount(): number {
    return this.#armedTabs.size;
  }

  /** Whether passive network capture is armed on `tabId` */
  isNetCaptureArmed(tabId: number): boolean {
    return this.#armedTabs.has(tabId);
  }

  /** Restores persisted `armedNetTabsItem` control metadata after an MV3 Service Worker restart */
  async hydrateArmedTabs(): Promise<void> {
    const persisted = await armedNetTabsItem.getValue().catch(() => ({}));
    const entries = Object.values(persisted);
    if (entries.length === 0) {
      return;
    }
    let changed = false;
    await Promise.all(
      entries.map(async (item) => {
        if (this.#armedTabs.has(item.tabId)) {
          return;
        }
        const tab = await browser.tabs.get(item.tabId).catch(() => null);
        if (!tab) {
          changed = true;
          return;
        }
        this.#armedTabs.set(item.tabId, {
          tabId: item.tabId,
          config: {
            urlPatterns: [...item.config.urlPatterns],
            maxEntries: item.config.maxEntries,
            maxBodyBytes: item.config.maxBodyBytes,
          },
          mainCtrlEvent: item.mainCtrlEvent,
          isolatedCtrlEvent: item.isolatedCtrlEvent,
          dataChannel: item.dataChannel,
          sessionToken: item.sessionToken,
          entries: [],
          nextIndex: 1,
          injectQueue: Promise.resolve(),
          injectInFlight: false,
          lastInjectedUrl: getTabUrl(tab) || null,
          lastInjectedDocumentId: null,
          lastInjectedAt: 0,
          sawCompleteSinceLastInject: true,
        });
      }),
    );
    if (changed) {
      this.#persistArmedTabs();
    }
  }

  #persistArmedTabs(): void {
    const snapshot: Record<number, PersistedArmedNetTab> = {};
    for (const [tabId, armed] of this.#armedTabs) {
      snapshot[tabId] = {
        tabId,
        config: {
          urlPatterns: [...armed.config.urlPatterns],
          maxEntries: armed.config.maxEntries,
          maxBodyBytes: armed.config.maxBodyBytes,
        },
        mainCtrlEvent: armed.mainCtrlEvent,
        isolatedCtrlEvent: armed.isolatedCtrlEvent,
        dataChannel: armed.dataChannel,
        sessionToken: armed.sessionToken,
      };
    }
    const run = async () => {
      await armedNetTabsItem.setValue(snapshot);
    };
    this.#armedPersistQueue = this.#armedPersistQueue
      .then(run, run)
      .catch(() => {});
  }

  /** Registers listeners for armed-tab network capture re-injection and message collection */
  addListeners(): () => void {
    const onCommitted = (
      details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
    ) => {
      if (details.frameId !== 0) {
        return;
      }
      const armed = this.#armedTabs.get(details.tabId);
      if (!armed) {
        return;
      }
      const docId =
        typeof details.documentId === "string" && details.documentId
          ? details.documentId
          : undefined;
      if (docId && armed.lastInjectedDocumentId === docId) {
        return;
      }
      void this.#scheduleInjectNetCapture(details.tabId, {
        kind: "committed",
        url: details.url,
        documentId: docId,
      });
    };

    const onTabUpdated = (
      tabId: number,
      changeInfo: Browser.tabs.OnUpdatedInfo,
      tab?: Browser.tabs.Tab,
    ) => {
      const armed = this.#armedTabs.get(tabId);
      if (!armed) {
        return;
      }
      if (changeInfo.status === "complete") {
        armed.sawCompleteSinceLastInject = true;
        return;
      }
      if (changeInfo.status === "loading") {
        const url = changeInfo.url ?? (tab ? getTabUrl(tab) : undefined);
        void this.#scheduleInjectNetCapture(tabId, {
          kind: "loading",
          url,
        });
      }
    };

    const onTabRemoved = (tabId: number) => {
      this.onTabRemoved(tabId);
    };

    const onMessage = (
      message: unknown,
      sender: Browser.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ) => {
      if (sender.id !== browser.runtime.id) {
        return false;
      }
      const tabId = sender.tab?.id;
      if (tabId === undefined) {
        return false;
      }
      const armed = this.#armedTabs.get(tabId);
      if (!armed) {
        return false;
      }
      if (typeof message !== "object" || message === null) {
        return false;
      }
      const msg = message as {
        type?: unknown;
        token?: unknown;
        entry?: NetCapturePayload;
      };
      if (
        msg.type !== NET_CAPTURE_RUNTIME_MSG ||
        msg.token !== armed.sessionToken ||
        !msg.entry ||
        typeof msg.entry.url !== "string"
      ) {
        return false;
      }
      this.#recordCapturedEntry(armed, msg.entry);
      sendResponse({ ok: true });
      return false;
    };

    const removers: Array<() => void> = [];
    if (browser.webNavigation?.onCommitted) {
      browser.webNavigation.onCommitted.addListener(onCommitted);
      removers.push(() =>
        browser.webNavigation.onCommitted.removeListener(onCommitted),
      );
    }
    if (browser.tabs?.onUpdated) {
      browser.tabs.onUpdated.addListener(onTabUpdated);
      removers.push(() => browser.tabs.onUpdated.removeListener(onTabUpdated));
    }
    if (browser.tabs?.onRemoved) {
      browser.tabs.onRemoved.addListener(onTabRemoved);
      removers.push(() => browser.tabs.onRemoved.removeListener(onTabRemoved));
    }
    if (browser.runtime?.onMessage) {
      browser.runtime.onMessage.addListener(onMessage);
      removers.push(() => browser.runtime.onMessage.removeListener(onMessage));
    }
    return () => {
      removers.forEach((remove) => remove());
    };
  }

  onTabRemoved(tabId: number): void {
    const hadArmed = this.#armedTabs.delete(tabId);
    this.#domQuietCtrlEvents.delete(tabId);
    if (hadArmed) {
      this.#persistArmedTabs();
      this.#deps.onActivityChange?.();
    }
  }

  onTabReplaced(addedTabId: number, removedTabId: number): void {
    this.#domQuietCtrlEvents.delete(removedTabId);
    const armed = this.#armedTabs.get(removedTabId);
    if (armed) {
      this.#armedTabs.delete(removedTabId);
      armed.tabId = addedTabId;
      armed.lastInjectedDocumentId = null;
      armed.sawCompleteSinceLastInject = true;
      this.#armedTabs.set(addedTabId, armed);
      this.#persistArmedTabs();
      void this.#scheduleInjectNetCapture(addedTabId, {
        kind: "replaced",
        force: true,
      });
    }
  }

  async disarmTab(tabId: number): Promise<void> {
    if (!this.#armedTabs.has(tabId)) {
      return;
    }
    await this.#clearNetCapture({ tabId, disarm: true }).catch(() => {
      this.#armedTabs.delete(tabId);
      this.#persistArmedTabs();
    });
  }

  async disarmAll(): Promise<void> {
    const tabIds = [...this.#armedTabs.keys()];
    await Promise.all(tabIds.map((tabId) => this.disarmTab(tabId)));
  }

  async handle(
    request: NativeTabOpsRequest,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.#inFlightOps += 1;
    this.#deps.onActivityChange?.();
    try {
      switch (request.method) {
        case "nativeListTabs":
          return await this.#listTabs(request.params);
        case "nativeGetTab":
          return await this.#getTab(request.params);
        case "nativeCreateTab":
          return await this.#createTab(request.params, signal);
        case "nativeNavigateTab":
          return await this.#navigateTab(request.params, signal);
        case "nativeReloadTab":
          return await this.#reloadTab(request.params, signal);
        case "nativeActivateTab":
          return await this.#activateTab(request.params);
        case "nativeCloseTab":
          return await this.#closeTab(request.params);
        case "nativeExecuteScript":
          return await this.#executeScript(request.params);
        case "nativeInteract":
          return await this.#interact(request.params);
        case "nativeWait":
          return await this.#wait(request.params, signal);
        case "nativeNetArm":
          return await this.#armNetCapture(request.params);
        case "nativeNetRead":
          return await this.#readNetCapture(request.params);
        case "nativeNetClear":
          return await this.#clearNetCapture(request.params);
        case "nativeCaptureVisibleTab":
          return await this.#captureVisibleTab(request.params);
        case "nativeListWindows":
          return await this.#listWindows(request.params);
        case "nativeCreateWindow":
          return await this.#createWindow(request.params, signal);
        case "nativeCloseWindow":
          return await this.#closeWindow(request.params);
        case "nativeUpdateWindow":
          return await this.#updateWindow(request.params);
        case "nativeListGroups":
          return await this.#listGroups(request.params);
        case "nativeUpdateGroup":
          return await this.#updateGroup(request.params);
      }
    } finally {
      this.#inFlightOps = Math.max(0, this.#inFlightOps - 1);
      this.#deps.onActivityChange?.();
    }
  }

  // --- Tab Management ---

  async #listTabs(
    params: ExtensionRequestMap["nativeListTabs"]["params"],
  ): Promise<ExtensionRequestMap["nativeListTabs"]["result"]> {
    const [tabs, rules, groups] = await Promise.all([
      browser.tabs.query({ windowType: "normal" }),
      this.#deps.getExposureRules(),
      sessionGroupsItem.getValue(),
    ]);
    const exposed = tabs
      .filter((tab) => isExposedTab(tab, rules))
      .map((tab) => toNativeTabInfo(tab, groups))
      .filter(
        (tab) =>
          params.sessionId === undefined || tab.sessionId === params.sessionId,
      );
    return { tabs: exposed };
  }

  async #getTab(
    params: ExtensionRequestMap["nativeGetTab"]["params"],
  ): Promise<ExtensionRequestMap["nativeGetTab"]["result"]> {
    const [tab, groups] = await Promise.all([
      this.#deps.requireExposedTab(params.tabId),
      sessionGroupsItem.getValue(),
    ]);
    return { tab: toNativeTabInfo(tab, groups) };
  }

  async #createTab(
    params: ExtensionRequestMap["nativeCreateTab"]["params"],
    signal?: AbortSignal,
  ): Promise<ExtensionRequestMap["nativeCreateTab"]["result"]> {
    const targetUrl = params.url ?? "about:blank";
    await this.#deps.requireAllowedUrl(targetUrl);

    const hasTargetNavigation = Boolean(
      params.url && params.url !== "about:blank",
    );
    const waitUntil = params.waitUntil ?? "complete";
    const timeoutMs = clampTimeout(params.timeoutMs, DEFAULT_NAV_TIMEOUT_MS);

    // Always open at about:blank first when navigating to a real target URL with tracking or netCapture,
    // so tabId is known and all navigation/netCapture listeners are attached BEFORE the first request fires.
    const stageAtBlank =
      hasTargetNavigation &&
      (Boolean(params.netCapture) || waitUntil !== "none");
    const initialUrl = stageAtBlank ? "about:blank" : targetUrl;
    const tabId = await createSessionTab(initialUrl, params.session, {
      ...(params.groupColor !== undefined && { groupColor: params.groupColor }),
      ...(params.windowId !== undefined && { windowId: params.windowId }),
      ...(params.newWindow !== undefined && { newWindow: params.newWindow }),
      ...(params.active !== undefined && { active: params.active }),
    });
    this.#deps.scheduleState();

    if (params.netCapture) {
      await this.#armNetCapture({ tabId, config: params.netCapture });
    }

    if (stageAtBlank) {
      return this.#runTrackedNavigation(
        tabId,
        targetUrl,
        waitUntil,
        timeoutMs,
        async () => {
          await retryTransientChromeApi(
            () => browser.tabs.update(tabId, { url: targetUrl }),
            { label: `tabs.update(url) on tab ${tabId}` },
          );
        },
        { previousUrl: "about:blank", requireFreshLoad: true, signal },
      );
    }

    const [tab, groups] = await Promise.all([
      browser.tabs.get(tabId),
      sessionGroupsItem.getValue(),
    ]);
    const finalUrl = getTabUrl(tab);
    return {
      tab: toNativeTabInfo(tab, groups),
      redirectChain: finalUrl ? [finalUrl] : [],
    };
  }

  async #navigateTab(
    params: ExtensionRequestMap["nativeNavigateTab"]["params"],
    signal?: AbortSignal,
  ): Promise<ExtensionRequestMap["nativeNavigateTab"]["result"]> {
    const existing = await this.#deps.requireExposedTab(params.tabId);
    await this.#deps.requireAllowedUrl(params.url);

    if (params.netCapture) {
      await this.#armNetCapture({
        tabId: params.tabId,
        config: params.netCapture,
      });
    }

    const waitUntil = params.waitUntil ?? "complete";
    const timeoutMs = clampTimeout(params.timeoutMs, DEFAULT_NAV_TIMEOUT_MS);

    return this.#runTrackedNavigation(
      params.tabId,
      params.url,
      waitUntil,
      timeoutMs,
      async () => {
        await retryTransientChromeApi(
          () => browser.tabs.update(params.tabId, { url: params.url }),
          { label: `tabs.update(url) on tab ${params.tabId}` },
        );
      },
      { previousUrl: getTabUrl(existing), requireFreshLoad: true, signal },
    );
  }

  async #reloadTab(
    params: ExtensionRequestMap["nativeReloadTab"]["params"],
    signal?: AbortSignal,
  ): Promise<ExtensionRequestMap["nativeReloadTab"]["result"]> {
    const existing = await this.#deps.requireExposedTab(params.tabId);

    if (params.netCapture) {
      await this.#armNetCapture({
        tabId: params.tabId,
        config: params.netCapture,
      });
    }

    const waitUntil = params.waitUntil ?? "complete";
    const timeoutMs = clampTimeout(params.timeoutMs, DEFAULT_NAV_TIMEOUT_MS);

    return this.#runTrackedNavigation(
      params.tabId,
      getTabUrl(existing),
      waitUntil,
      timeoutMs,
      async () => {
        await retryTransientChromeApi(
          () =>
            browser.tabs.reload(params.tabId, {
              ...(params.bypassCache !== undefined && {
                bypassCache: params.bypassCache,
              }),
            }),
          { label: `tabs.reload on tab ${params.tabId}` },
        );
      },
      {
        previousUrl: getTabUrl(existing),
        requireFreshLoad: true,
        isReload: true,
        signal,
      },
    );
  }

  async #activateTab(
    params: ExtensionRequestMap["nativeActivateTab"]["params"],
  ): Promise<ExtensionRequestMap["nativeActivateTab"]["result"]> {
    const tab = await this.#deps.requireExposedTab(params.tabId);
    // Default `focusWindow` to `false` so multi-window concurrent tasks never steal OS window focus from the user or peer windows
    const focusWindow = params.focusWindow ?? false;
    await retryTransientChromeApi(
      () => browser.tabs.update(params.tabId, { active: true }),
      { label: `tabs.update(active) on tab ${params.tabId}` },
    );
    if (focusWindow) {
      await retryTransientChromeApi(
        () => browser.windows.update(tab.windowId, { focused: true }),
        { label: `windows.update(focused) on window ${tab.windowId}` },
      ).catch(() => {});
    }
    const [updated, groups] = await Promise.all([
      browser.tabs.get(params.tabId),
      sessionGroupsItem.getValue(),
    ]);
    return { tab: toNativeTabInfo(updated, groups) };
  }

  async #closeTab(
    params: ExtensionRequestMap["nativeCloseTab"]["params"],
  ): Promise<ExtensionRequestMap["nativeCloseTab"]["result"]> {
    await this.#deps.requireExposedTab(params.tabId);
    const hadArmed = this.#armedTabs.delete(params.tabId);
    this.#domQuietCtrlEvents.delete(params.tabId);
    if (hadArmed) {
      this.#persistArmedTabs();
    }
    await closeAiTab(params.tabId);
    return { closed: true };
  }

  // --- Window & Tab Group Operations (`windowOps`) ---

  async #listWindows(
    params: ExtensionRequestMap["nativeListWindows"]["params"],
  ): Promise<ExtensionRequestMap["nativeListWindows"]["result"]> {
    const [rawWindows, allTabs, rules, groups, aiWindowIds] = await Promise.all(
      [
        browser.windows
          .getAll({ windowTypes: ["normal"] })
          .catch(() => [] as Browser.windows.Window[]),
        browser.tabs.query({ windowType: "normal" }),
        this.#deps.getExposureRules(),
        sessionGroupsItem.getValue(),
        getAiWindowIds(),
      ],
    );
    const tabsByWindow = new Map<number, Browser.tabs.Tab[]>();
    for (const tab of allTabs) {
      if (tab.incognito && !rules.incognitoAccess) {
        continue;
      }
      let bucket = tabsByWindow.get(tab.windowId);
      if (!bucket) {
        bucket = [];
        tabsByWindow.set(tab.windowId, bucket);
      }
      bucket.push(tab);
    }

    const result: NativeWindowInfo[] = [];
    if (rawWindows.length > 0) {
      for (const win of rawWindows) {
        if (win.id === undefined) {
          continue;
        }
        if (win.incognito && !rules.incognitoAccess) {
          continue;
        }
        const winTabs = tabsByWindow.get(win.id) ?? [];
        const activeTab = winTabs.find((t) => t.active);
        const allTabsAi =
          winTabs.length > 0 &&
          winTabs.every(
            (t) => t.id !== undefined && groups.tabOrigins[t.id] === "ai",
          );
        const aiOwned = aiWindowIds.has(win.id) || allTabsAi;
        result.push({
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
          ...(activeTab?.id !== undefined && { activeTabId: activeTab.id }),
          ...(params.populateTabs && {
            tabIds: winTabs
              .map((t) => t.id)
              .filter((id): id is number => id !== undefined),
          }),
        });
      }
    } else {
      // Android Chromium fallback where `windows.getAll()` returns []
      for (const [windowId, winTabs] of tabsByWindow) {
        const activeTab = winTabs.find((t) => t.active);
        const allTabsAi =
          winTabs.length > 0 &&
          winTabs.every(
            (t) => t.id !== undefined && groups.tabOrigins[t.id] === "ai",
          );
        const aiOwned = aiWindowIds.has(windowId) || allTabsAi;
        result.push({
          windowId,
          focused: Boolean(activeTab),
          state: "normal",
          incognito: Boolean(winTabs[0]?.incognito),
          tabCount: winTabs.length,
          ...(aiOwned && { aiOwned: true }),
          ...(activeTab?.id !== undefined && { activeTabId: activeTab.id }),
          ...(params.populateTabs && {
            tabIds: winTabs
              .map((t) => t.id)
              .filter((id): id is number => id !== undefined),
          }),
        });
      }
    }

    return { windows: result };
  }

  async #createWindow(
    params: ExtensionRequestMap["nativeCreateWindow"]["params"],
    signal?: AbortSignal,
  ): Promise<ExtensionRequestMap["nativeCreateWindow"]["result"]> {
    const targetUrl = params.url ?? "about:blank";
    await this.#deps.requireAllowedUrl(targetUrl);
    if (params.incognito) {
      const rules = await this.#deps.getExposureRules();
      if (!rules.incognitoAccess) {
        throw createStructuredError(
          "Agents can't open an incognito window: the extension isn't allowed in incognito",
          { errorCode: "FORBIDDEN_TAB", retryable: false },
        );
      }
    }

    const state = params.state ?? "normal";
    const focused = params.focused ?? false;
    const hasTargetNavigation = Boolean(
      params.url && params.url !== "about:blank",
    );
    const waitUntil = params.waitUntil ?? "complete";
    const timeoutMs = clampTimeout(params.timeoutMs, DEFAULT_NAV_TIMEOUT_MS);
    const stageAtBlank = hasTargetNavigation && waitUntil !== "none";
    const initialUrl = stageAtBlank ? "about:blank" : targetUrl;

    const createData: Browser.windows.CreateData = {
      url: initialUrl,
      focused,
      state,
      type: "normal",
      ...(params.incognito !== undefined && { incognito: params.incognito }),
      ...(state === "normal" &&
        typeof params.left === "number" && { left: Math.round(params.left) }),
      ...(state === "normal" &&
        typeof params.top === "number" && { top: Math.round(params.top) }),
      ...(state === "normal" &&
        typeof params.width === "number" && {
          width: Math.round(params.width),
        }),
      ...(state === "normal" &&
        typeof params.height === "number" && {
          height: Math.round(params.height),
        }),
    };

    const created = await retryTransientChromeApi(
      () => browser.windows.create(createData),
      { label: "windows.create" },
    );
    if (!created || created.id === undefined) {
      throw new Error("Couldn't create a browser window");
    }
    const windowId = created.id;
    await trackAiWindow(windowId);

    const initialTab = created.tabs?.[0];
    let tabInfo: NativeTabInfo | undefined;
    if (initialTab?.id !== undefined) {
      const tabId = initialTab.id;
      // Record AI origin immediately so `nativeCloseWindow` recognizes AI ownership even before grouping
      await withSessionGroups((groups) => {
        groups.tabOrigins[tabId] = "ai";
        if (params.sessionId) {
          groups.tabSessions[tabId] = params.sessionId;
        }
      });
      await protectTabAutoDiscardable(tabId, false);
      if (params.sessionId) {
        await groupTab(
          tabId,
          {
            id: params.sessionId,
            name: params.groupTitle ?? params.sessionId,
          },
          "ai",
        ).catch((error: unknown) => {
          console.warn("Couldn't group new window tab", error);
        });
        if (
          params.groupColor &&
          (TAB_GROUP_COLORS as readonly string[]).includes(params.groupColor)
        ) {
          const groupedTab = await browser.tabs.get(tabId).catch(() => null);
          if (
            groupedTab &&
            groupedTab.groupId !== undefined &&
            groupedTab.groupId !== -1 &&
            browser.tabGroups
          ) {
            await retryTransientChromeApi(
              () =>
                browser.tabGroups.update(groupedTab.groupId, {
                  color: params.groupColor as TabGroupColor,
                }),
              {
                label: `tabGroups.update(color) on group ${groupedTab.groupId}`,
              },
            ).catch(() => {});
          }
        }
      }
      if (stageAtBlank) {
        const navResult = await this.#runTrackedNavigation(
          tabId,
          targetUrl,
          waitUntil,
          timeoutMs,
          async () => {
            await retryTransientChromeApi(
              () => browser.tabs.update(tabId, { url: targetUrl }),
              { label: `tabs.update(url) on tab ${tabId}` },
            );
          },
          { previousUrl: "about:blank", requireFreshLoad: true, signal },
        );
        tabInfo = navResult.tab;
      } else {
        const [freshTab, groups] = await Promise.all([
          browser.tabs.get(tabId).catch(() => initialTab),
          sessionGroupsItem.getValue(),
        ]);
        tabInfo = toNativeTabInfo(freshTab, groups);
      }
    }

    const latestWin = await browser.windows.get(windowId).catch(() => created);
    this.#deps.scheduleState();

    const windowInfo: NativeWindowInfo = {
      windowId,
      focused: Boolean(latestWin?.focused ?? focused),
      state: toTabWindowState(latestWin?.state ?? state),
      incognito: Boolean(latestWin?.incognito ?? params.incognito),
      tabCount: tabInfo ? 1 : (latestWin?.tabs?.length ?? 0),
      aiOwned: true,
      ...(typeof latestWin?.left === "number" && { left: latestWin.left }),
      ...(typeof latestWin?.top === "number" && { top: latestWin.top }),
      ...(typeof latestWin?.width === "number" && { width: latestWin.width }),
      ...(typeof latestWin?.height === "number" && {
        height: latestWin.height,
      }),
      ...(tabInfo && { activeTabId: tabInfo.id, tabIds: [tabInfo.id] }),
    };

    return { window: windowInfo, ...(tabInfo && { tab: tabInfo }) };
  }

  async #closeWindow(
    params: ExtensionRequestMap["nativeCloseWindow"]["params"],
  ): Promise<ExtensionRequestMap["nativeCloseWindow"]["result"]> {
    const win = await browser.windows.get(params.windowId).catch(() => null);
    if (!win) {
      throw createStructuredError(`Window ${params.windowId} doesn't exist`, {
        errorCode: "WINDOW_NOT_FOUND",
        retryable: false,
      });
    }

    const forceAiOnly = params.forceAiOnly ?? true;
    const [winTabs, groups, aiWindowIds] = await Promise.all([
      browser.tabs.query({ windowId: params.windowId }),
      sessionGroupsItem.getValue(),
      getAiWindowIds(),
    ]);

    const isTrackedAiWindow = aiWindowIds.has(params.windowId);
    if (forceAiOnly) {
      const userTabs = winTabs.filter((tab) => {
        if (tab.id === undefined) {
          return false;
        }
        if (groups.tabOrigins[tab.id] === "ai") {
          return false;
        }
        // Allow closing an AI-created window whose only remaining tab is an empty blank tab
        const url = getTabUrl(tab);
        if (
          isTrackedAiWindow &&
          winTabs.length === 1 &&
          (!url || url === "about:blank")
        ) {
          return false;
        }
        return true;
      });
      if (userTabs.length > 0) {
        throw createStructuredError(
          `Refusing to close window ${params.windowId}: it contains ${userTabs.length} user-owned tab(s). Only pure AI-owned windows can be closed automatically`,
          {
            errorCode: "USER_WINDOW_PROTECTED",
            retryable: false,
            details: {
              windowId: params.windowId,
              userTabIds: userTabs
                .map((t) => t.id)
                .filter((id): id is number => id !== undefined),
            },
          },
        );
      }
    }

    const closedTabIds = winTabs
      .map((t) => t.id)
      .filter((id): id is number => id !== undefined);

    // Detach debuggers & disarm passive net capture before removing the window
    await Promise.all(
      closedTabIds.map(async (tabId) => {
        await Promise.all([
          this.#deps.detachTab?.(tabId),
          this.disarmTab(tabId),
        ]).catch(() => {});
      }),
    );

    // Ungroup tabs before closing to avoid Chrome Saved Tab Groups ghost groups
    await Promise.all(
      winTabs
        .filter(
          (t) =>
            t.id !== undefined && t.groupId !== undefined && t.groupId !== -1,
        )
        .map((t) =>
          retryTransientChromeApi(() => browser.tabs.ungroup(t.id!), {
            label: `closeWindow ungroup(${t.id})`,
          }).catch(() => {}),
        ),
    );

    if (typeof browser.windows.remove === "function") {
      await retryTransientChromeApi(
        () => browser.windows.remove(params.windowId),
        { label: `windows.remove(${params.windowId})` },
      );
    } else {
      await Promise.all(
        closedTabIds.map((tabId) =>
          retryTransientChromeApi(() => browser.tabs.remove(tabId), {
            label: `closeWindow remove(${tabId})`,
          }).catch(() => {}),
        ),
      );
    }

    await untrackAiWindow(params.windowId);
    await withSessionGroups((g) => {
      for (const tabId of closedTabIds) {
        delete g.tabSessions[tabId];
        delete g.tabOrigins[tabId];
      }
    });
    this.#deps.scheduleState();

    return { closed: true, closedTabIds };
  }

  async #updateWindow(
    params: ExtensionRequestMap["nativeUpdateWindow"]["params"],
  ): Promise<ExtensionRequestMap["nativeUpdateWindow"]["result"]> {
    const existing = await browser.windows
      .get(params.windowId)
      .catch(() => null);
    if (!existing) {
      throw createStructuredError(`Window ${params.windowId} doesn't exist`, {
        errorCode: "WINDOW_NOT_FOUND",
        retryable: false,
      });
    }
    if (existing.type !== "normal") {
      throw createStructuredError(
        `Agents can't modify window ${params.windowId}: it isn't a normal window`,
        { errorCode: "FORBIDDEN_TAB", retryable: false },
      );
    }
    if (existing.incognito) {
      const rules = await this.#deps.getExposureRules();
      if (!rules.incognitoAccess) {
        throw createStructuredError(
          `Agents can't modify incognito window ${params.windowId}: the extension isn't allowed in incognito`,
          { errorCode: "FORBIDDEN_TAB", retryable: false },
        );
      }
    }

    const updateInfo: Browser.windows.UpdateInfo = {
      ...(params.focused !== undefined && { focused: params.focused }),
      ...(params.state !== undefined && { state: params.state }),
      ...(typeof params.left === "number" && { left: Math.round(params.left) }),
      ...(typeof params.top === "number" && { top: Math.round(params.top) }),
      ...(typeof params.width === "number" && {
        width: Math.round(params.width),
      }),
      ...(typeof params.height === "number" && {
        height: Math.round(params.height),
      }),
    };

    const updated = await retryTransientChromeApi(
      () => browser.windows.update(params.windowId, updateInfo),
      { label: `windows.update(${params.windowId})` },
    );

    const [winTabs, groups, aiWindowIds] = await Promise.all([
      browser.tabs.query({ windowId: params.windowId }),
      sessionGroupsItem.getValue(),
      getAiWindowIds(),
    ]);
    const activeTab = winTabs.find((t) => t.active);
    const allTabsAi =
      winTabs.length > 0 &&
      winTabs.every(
        (t) => t.id !== undefined && groups.tabOrigins[t.id] === "ai",
      );
    this.#deps.scheduleState();

    return {
      window: {
        windowId: params.windowId,
        focused: Boolean(
          updated?.focused ?? params.focused ?? existing.focused,
        ),
        state: toTabWindowState(
          updated?.state ?? params.state ?? existing.state,
        ),
        incognito: Boolean(updated?.incognito ?? existing.incognito),
        tabCount: winTabs.length,
        ...(aiWindowIds.has(params.windowId) || allTabsAi
          ? { aiOwned: true }
          : {}),
        ...(typeof updated?.left === "number" && { left: updated.left }),
        ...(typeof updated?.top === "number" && { top: updated.top }),
        ...(typeof updated?.width === "number" && { width: updated.width }),
        ...(typeof updated?.height === "number" && { height: updated.height }),
        ...(activeTab?.id !== undefined && { activeTabId: activeTab.id }),
      },
    };
  }

  async #listGroups(
    params: ExtensionRequestMap["nativeListGroups"]["params"],
  ): Promise<ExtensionRequestMap["nativeListGroups"]["result"]> {
    if (typeof browser.tabGroups?.query !== "function") {
      return { groups: [] };
    }
    const [chromeGroups, allTabs, rules, sessionGroups] = await Promise.all([
      browser.tabGroups
        .query({
          ...(params.windowId !== undefined && { windowId: params.windowId }),
        })
        .catch(() => [] as Browser.tabGroups.TabGroup[]),
      browser.tabs.query({ windowType: "normal" }),
      this.#deps.getExposureRules(),
      sessionGroupsItem.getValue(),
    ]);

    const tabsByGroup = new Map<number, number[]>();
    for (const tab of allTabs) {
      if (
        tab.id === undefined ||
        tab.groupId === undefined ||
        tab.groupId === -1
      ) {
        continue;
      }
      if (tab.incognito && !rules.incognitoAccess) {
        continue;
      }
      let bucket = tabsByGroup.get(tab.groupId);
      if (!bucket) {
        bucket = [];
        tabsByGroup.set(tab.groupId, bucket);
      }
      bucket.push(tab.id);
    }

    const mapped: NativeTabGroupInfo[] = [];
    for (const group of chromeGroups) {
      const sessionId =
        getSessionIdForGroup(sessionGroups, group.id) ?? undefined;
      if (params.sessionId !== undefined && sessionId !== params.sessionId) {
        continue;
      }
      const tabIds = tabsByGroup.get(group.id) ?? [];
      mapped.push({
        groupId: group.id,
        windowId: group.windowId,
        title: group.title ?? "",
        color: group.color ?? "grey",
        collapsed: Boolean(group.collapsed),
        ...(sessionId !== undefined && { sessionId }),
        tabCount: tabIds.length,
        tabIds,
      });
    }
    return { groups: mapped };
  }

  async #updateGroup(
    params: ExtensionRequestMap["nativeUpdateGroup"]["params"],
  ): Promise<ExtensionRequestMap["nativeUpdateGroup"]["result"]> {
    if (!browser.tabGroups) {
      throw createStructuredError(
        "Tab groups are not supported in this browser",
        { errorCode: "UNSUPPORTED", retryable: false },
      );
    }
    const existing = await browser.tabGroups
      .get(params.groupId)
      .catch(() => null);
    if (!existing) {
      throw createStructuredError(`Group ${params.groupId} doesn't exist`, {
        errorCode: "GROUP_NOT_FOUND",
        retryable: false,
      });
    }

    const updateProps: Browser.tabGroups.UpdateProperties = {
      ...(params.title !== undefined && { title: params.title }),
      ...(params.collapsed !== undefined && { collapsed: params.collapsed }),
      ...(params.color !== undefined &&
        (TAB_GROUP_COLORS as readonly string[]).includes(params.color) && {
          color: params.color as TabGroupColor,
        }),
    };

    const updated =
      (await retryTransientChromeApi(
        () => browser.tabGroups.update(params.groupId, updateProps),
        { label: `tabGroups.update(${params.groupId})` },
      )) ??
      ({
        ...existing,
        ...(params.title !== undefined && { title: params.title }),
        ...(params.collapsed !== undefined && { collapsed: params.collapsed }),
        ...(params.color !== undefined && { color: params.color }),
      } as Browser.tabGroups.TabGroup);
    await syncUpdatedGroup(updated);
    this.#deps.scheduleState();

    const [groupTabs, sessionGroups] = await Promise.all([
      browser.tabs.query({ windowId: updated.windowId }),
      sessionGroupsItem.getValue(),
    ]);
    const tabIds = groupTabs
      .filter((t) => t.id !== undefined && t.groupId === updated.id)
      .map((t) => t.id!);
    const sessionId =
      getSessionIdForGroup(sessionGroups, updated.id) ?? undefined;

    return {
      group: {
        groupId: updated.id,
        windowId: updated.windowId,
        title: updated.title ?? "",
        color: updated.color ?? "grey",
        collapsed: Boolean(updated.collapsed),
        ...(sessionId !== undefined && { sessionId }),
        tabCount: tabIds.length,
        tabIds,
      },
    };
  }

  // --- Zero-CDP Active Viewport Capture (`chrome.tabs.captureVisibleTab`) ---

  /**
   * Acquires a slot in the global sliding-window rate limiter matching Chrome's
   * `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2` (2 calls per sliding window),
   * allowing 2 different windows to capture concurrently without exceeding quota.
   */
  #acquireGlobalCaptureSlot(): Promise<void> {
    const run = async () => {
      if (this.#captureMinIntervalMs <= 0) {
        return;
      }
      const windowMs =
        this.#captureMinIntervalMs === DEFAULT_CAPTURE_MIN_INTERVAL_MS
          ? 1_050
          : this.#captureMinIntervalMs * 2;
      const now = Date.now();
      while (
        this.#captureGlobalTimestamps.length > 0 &&
        now - this.#captureGlobalTimestamps[0]! >= windowMs
      ) {
        this.#captureGlobalTimestamps.shift();
      }
      if (this.#captureGlobalTimestamps.length >= 2) {
        const waitMs = windowMs - (now - this.#captureGlobalTimestamps[0]!);
        if (waitMs > 0) {
          await sleep(waitMs);
        }
        const after = Date.now();
        while (
          this.#captureGlobalTimestamps.length > 0 &&
          after - this.#captureGlobalTimestamps[0]! >= windowMs
        ) {
          this.#captureGlobalTimestamps.shift();
        }
      }
      this.#captureGlobalTimestamps.push(Date.now());
    };
    const next = this.#captureQuotaQueue.then(run, run);
    this.#captureQuotaQueue = next.catch(() => {});
    return next;
  }

  /** Serializes captures targeting the SAME window while allowing DIFFERENT windows to capture concurrently */
  #enqueueWindowCapture<T>(windowId: number, fn: () => Promise<T>): Promise<T> {
    const previous =
      this.#captureWindowQueues.get(windowId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.catch(() => {});
    this.#captureWindowQueues.set(windowId, tail);
    void tail.finally(() => {
      if (this.#captureWindowQueues.get(windowId) === tail) {
        this.#captureWindowQueues.delete(windowId);
      }
    });
    return next;
  }

  async #captureVisibleTab(
    params: ExtensionRequestMap["nativeCaptureVisibleTab"]["params"],
  ): Promise<ExtensionRequestMap["nativeCaptureVisibleTab"]["result"]> {
    if (typeof browser.tabs.captureVisibleTab !== "function") {
      return {
        ok: false,
        fallbackReason: "unsupported",
        message: "chrome.tabs.captureVisibleTab is not available",
      };
    }

    // Lock-free pre-validation (runs outside window/quota queues)
    const rawTab = await browser.tabs.get(params.tabId).catch(() => null);
    if (!rawTab) {
      return {
        ok: false,
        fallbackReason: "error",
        message: `Tab ${params.tabId} doesn't exist`,
      };
    }
    const rawLifecycle = rawTab as Browser.tabs.Tab & { frozen?: boolean };
    if (rawTab.discarded || rawLifecycle.frozen) {
      return {
        ok: false,
        fallbackReason: "tab-not-active",
        message: rawTab.discarded
          ? `Tab ${params.tabId} is discarded`
          : `Tab ${params.tabId} is frozen`,
      };
    }

    // Enforce exposure rules (never capture browser internal pages or unallowed incognito tabs)
    const tab = await this.#deps.requireExposedTab(params.tabId);
    if (!tab.active) {
      return {
        ok: false,
        fallbackReason: "tab-not-active",
        message: `Tab ${params.tabId} is not active in its window`,
      };
    }

    const win = await browser.windows.get(tab.windowId).catch(() => null);
    if (win?.state === "minimized") {
      return {
        ok: false,
        fallbackReason: "window-not-visible",
        message: `Window ${tab.windowId} is minimized`,
      };
    }

    const format: NativeCaptureFormat =
      params.format === "jpeg" ? "jpeg" : "png";
    const quality =
      format === "jpeg" && typeof params.quality === "number"
        ? Math.max(0, Math.min(100, Math.round(params.quality)))
        : undefined;

    // Start DPR probe concurrently outside the capture lock so slow renderers never block other windows
    const dprPromise = this.#readTabDpr(params.tabId);

    const captured = await this.#enqueueWindowCapture(
      tab.windowId,
      async () => {
        // Per-window spacing prevents back-to-back captures on the same window from racing Chrome's compositor
        if (this.#captureMinIntervalMs > 0) {
          const lastWinAt = this.#captureLastByWindow.get(tab.windowId) ?? 0;
          if (lastWinAt > 0) {
            const elapsed = Date.now() - lastWinAt;
            if (elapsed < this.#captureMinIntervalMs) {
              await sleep(this.#captureMinIntervalMs - elapsed);
            }
          }
        }

        // Acquire global 2-calls/sec sliding-window slot only for the actual captureVisibleTab call
        await this.#acquireGlobalCaptureSlot();

        // Re-check tab & window state right before capturing in case the user switched tabs while queued
        const preTab = await browser.tabs.get(params.tabId).catch(() => null);
        const preLifecycle = preTab as
          | (Browser.tabs.Tab & { frozen?: boolean })
          | null;
        if (
          !preTab ||
          !preTab.active ||
          preTab.windowId !== tab.windowId ||
          preTab.discarded ||
          preLifecycle?.frozen
        ) {
          return {
            ok: false as const,
            fallbackReason: "tab-not-active" as const,
            message: "Target tab became inactive before capture",
          };
        }
        const preWin = await browser.windows
          .get(preTab.windowId)
          .catch(() => null);
        if (preWin?.state === "minimized") {
          return {
            ok: false as const,
            fallbackReason: "window-not-visible" as const,
            message: `Window ${preTab.windowId} became minimized before capture`,
          };
        }

        this.#captureLastByWindow.set(preTab.windowId, Date.now());
        let dataUrl: string;
        try {
          dataUrl = await withTimeout(
            browser.tabs.captureVisibleTab(preTab.windowId, {
              format,
              ...(quality !== undefined && { quality }),
            }),
            this.#defaultScriptTimeoutMs,
            `captureVisibleTab timed out after ${this.#defaultScriptTimeoutMs}ms`,
          );
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          if (/MAX_CAPTURE_VISIBLE_TAB|quota|rate/i.test(message)) {
            return {
              ok: false as const,
              fallbackReason: "rate-limited" as const,
              message,
            };
          }
          if (/minimized|not visible|no active|cannot capture/i.test(message)) {
            return {
              ok: false as const,
              fallbackReason: "window-not-visible" as const,
              message,
            };
          }
          return {
            ok: false as const,
            fallbackReason: "error" as const,
            message,
          };
        }

        // Post-capture verification: guarantee the target tab stayed active throughout the capture
        const postTab = await browser.tabs.get(params.tabId).catch(() => null);
        const postLifecycle = postTab as
          | (Browser.tabs.Tab & { frozen?: boolean })
          | null;
        if (
          !postTab ||
          !postTab.active ||
          postTab.windowId !== preTab.windowId ||
          postTab.discarded ||
          postLifecycle?.frozen
        ) {
          return {
            ok: false as const,
            fallbackReason: "tab-not-active" as const,
            message: "Active tab changed during capture",
          };
        }

        return { ok: true as const, dataUrl };
      },
    );

    if (!captured.ok) {
      return captured;
    }

    // Decode dimensions & collect DPR outside the lock
    const parsed = parseImageDataUrl(captured.dataUrl, format);
    if (!parsed) {
      return {
        ok: false,
        fallbackReason: "error",
        message: "captureVisibleTab returned an invalid image data URL",
      };
    }

    const dims = readImageDimensions(parsed.data, parsed.mimeType);
    const dpr = await dprPromise;

    return {
      ok: true,
      data: parsed.data,
      mimeType: parsed.mimeType,
      ...(dpr !== undefined && { dpr }),
      ...(dims && { width: dims.width, height: dims.height }),
    };
  }

  async #readTabDpr(tabId: number): Promise<number | undefined> {
    if (typeof browser.scripting?.executeScript !== "function") {
      return undefined;
    }
    try {
      const res = await this.#executeScriptWithTimeout<number>(
        {
          target: { tabId },
          world: "ISOLATED",
          func: () => window.devicePixelRatio,
        },
        DPR_PROBE_TIMEOUT_MS,
        "readTabDpr",
      );
      const value = res[0]?.result;
      return typeof value === "number" && Number.isFinite(value) && value > 0
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  }

  // --- Navigation & Redirect Tracking ---

  async #runTrackedNavigation(
    tabId: number,
    initialUrl: string,
    waitUntil: NativeWaitUntil,
    timeoutMs: number,
    trigger: () => Promise<void>,
    options: {
      previousUrl?: string;
      requireFreshLoad?: boolean;
      isReload?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<{ tab: NativeTabInfo; redirectChain: string[] }> {
    const signal = options.signal;
    if (signal?.aborted) {
      throw abortReasonToError(signal.reason);
    }
    const chain: string[] = [];
    const pushUrl = (url: string | undefined) => {
      if (!url || url === "about:blank") {
        return;
      }
      if (chain.at(-1) !== url) {
        chain.push(url);
      }
    };
    pushUrl(initialUrl);

    if (waitUntil === "none") {
      await trigger();
      const [tab, groups] = await Promise.all([
        browser.tabs.get(tabId),
        sessionGroupsItem.getValue(),
      ]);
      pushUrl(getTabUrl(tab));
      return { tab: toNativeTabInfo(tab, groups), redirectChain: chain };
    }

    const isSameDocumentHash =
      !options.isReload &&
      Boolean(options.previousUrl) &&
      isSameDocumentHashNavigation(options.previousUrl!, initialUrl);
    const expectsNonBlank = Boolean(initialUrl && initialUrl !== "about:blank");
    const isBlankUrl = (url: string | undefined) =>
      !url || url === "about:blank";
    const needsFreshLoad = Boolean(
      options.isReload || options.requireFreshLoad,
    );

    let settled = false;
    let sawLoadingOrCommit = false;
    let resolveDone!: () => void;
    let rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });

    const finish = () => {
      if (!settled) {
        settled = true;
        resolveDone();
      }
    };
    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        rejectDone(error);
      }
    };

    const onBeforeNavigate = (
      details: Browser.webNavigation.WebNavigationBaseCallbackDetails,
    ) => {
      if (details.tabId === tabId && details.frameId === 0) {
        if (expectsNonBlank && isBlankUrl(details.url)) {
          return;
        }
        sawLoadingOrCommit = true;
        pushUrl(details.url);
      }
    };
    const onCommitted = (
      details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
    ) => {
      if (details.tabId === tabId && details.frameId === 0) {
        if (expectsNonBlank && isBlankUrl(details.url)) {
          return;
        }
        sawLoadingOrCommit = true;
        pushUrl(details.url);
        if (waitUntil === "loading") {
          finish();
        }
      }
    };
    const onCompleted = (
      details: Browser.webNavigation.WebNavigationFramedCallbackDetails,
    ) => {
      if (details.tabId === tabId && details.frameId === 0) {
        if (expectsNonBlank && isBlankUrl(details.url)) {
          return;
        }
        pushUrl(details.url);
        if (needsFreshLoad && !sawLoadingOrCommit) {
          return;
        }
        if (waitUntil === "complete" || waitUntil === "loading") {
          finish();
        }
      }
    };
    const onHistoryUpdated = (
      details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
    ) => {
      if (details.tabId === tabId && details.frameId === 0) {
        pushUrl(details.url);
      }
    };
    const onRefFragmentUpdated = (
      details: Browser.webNavigation.WebNavigationTransitionCallbackDetails,
    ) => {
      if (details.tabId === tabId && details.frameId === 0) {
        pushUrl(details.url);
        finish();
      }
    };
    const onErrorOccurred = (
      details: Browser.webNavigation.WebNavigationFramedErrorCallbackDetails,
    ) => {
      if (details.tabId === tabId && details.frameId === 0) {
        pushUrl(details.url);
        if (details.error && details.error !== "net::ERR_ABORTED") {
          fail(
            new Error(`Navigation failed on tab ${tabId}: ${details.error}`),
          );
        }
      }
    };
    const onTabUpdated = (
      updatedTabId: number,
      changeInfo: Browser.tabs.OnUpdatedInfo,
      tab: Browser.tabs.Tab,
    ) => {
      if (updatedTabId !== tabId) {
        return;
      }
      if (changeInfo.url) {
        pushUrl(changeInfo.url);
        if (
          isSameDocumentHash &&
          urlsMatchRoughly(changeInfo.url, initialUrl)
        ) {
          finish();
          return;
        }
      }
      if (changeInfo.status === "loading") {
        const loadingUrl = changeInfo.url ?? getTabUrl(tab);
        if (expectsNonBlank && isBlankUrl(loadingUrl)) {
          return;
        }
        sawLoadingOrCommit = true;
        if (waitUntil === "loading") {
          finish();
        }
      } else if (changeInfo.status === "complete") {
        const completedUrl = getTabUrl(tab);
        if (expectsNonBlank && isBlankUrl(completedUrl)) {
          return;
        }
        pushUrl(completedUrl);
        if (needsFreshLoad && !sawLoadingOrCommit) {
          return;
        }
        if (waitUntil === "complete" || waitUntil === "loading") {
          finish();
        }
      }
    };
    const onTabRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) {
        fail(new Error(`Tab ${tabId} was closed during navigation`));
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

    bind(browser.webNavigation?.onBeforeNavigate, onBeforeNavigate);
    bind(browser.webNavigation?.onCommitted, onCommitted);
    bind(browser.webNavigation?.onCompleted, onCompleted);
    bind(browser.webNavigation?.onHistoryStateUpdated, onHistoryUpdated);
    bind(
      browser.webNavigation?.onReferenceFragmentUpdated,
      onRefFragmentUpdated,
    );
    bind(browser.webNavigation?.onErrorOccurred, onErrorOccurred);
    bind(browser.tabs?.onUpdated, onTabUpdated);
    bind(browser.tabs?.onRemoved, onTabRemoved);
    if (signal) {
      const onAbort = () => fail(abortReasonToError(signal.reason));
      signal.addEventListener("abort", onAbort, { once: true });
      removers.push(() => signal.removeEventListener("abort", onAbort));
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await trigger();

      // Only short-circuit synchronously for same-document hash updates or when a caller
      // explicitly opts out of waiting for a fresh navigation lifecycle. Never treat the old
      // document's stale `status === "complete"` as completion of a newly triggered reload/navigate.
      if (!settled && (isSameDocumentHash || !options.requireFreshLoad)) {
        const immediateTab = await browser.tabs.get(tabId).catch(() => null);
        if (immediateTab) {
          const currentUrl = getTabUrl(immediateTab);
          pushUrl(currentUrl);
          if (
            isSameDocumentHash &&
            currentUrl !== "" &&
            urlsMatchRoughly(currentUrl, initialUrl)
          ) {
            finish();
          } else if (
            !options.requireFreshLoad &&
            waitUntil === "loading" &&
            (immediateTab.status === "loading" ||
              immediateTab.status === "complete")
          ) {
            finish();
          } else if (
            !options.requireFreshLoad &&
            waitUntil === "complete" &&
            immediateTab.status === "complete" &&
            currentUrl !== "" &&
            urlsMatchRoughly(currentUrl, initialUrl)
          ) {
            finish();
          }
        }
      }

      if (!settled) {
        await Promise.race([
          done,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              const latest = chain.at(-1) ?? initialUrl;
              reject(
                new Error(
                  `Timed out after ${timeoutMs}ms waiting for tab ${tabId} to reach "${waitUntil}" (${latest})`,
                ),
              );
            }, timeoutMs);
          }),
        ]);
      }
    } finally {
      clearTimeout(timer);
      removers.forEach((remove) => remove());
    }

    const [finalTab, groups] = await Promise.all([
      browser.tabs.get(tabId),
      sessionGroupsItem.getValue(),
    ]);
    pushUrl(getTabUrl(finalTab));
    return {
      tab: toNativeTabInfo(finalTab, groups),
      redirectChain: chain,
    };
  }

  // --- Script Execution ---

  #executeScriptWithTimeout<T = unknown>(
    injection: Parameters<typeof browser.scripting.executeScript>[0],
    timeoutMs: number,
    label: string,
  ): Promise<Browser.scripting.InjectionResult<T>[]> {
    return withTimeout(
      browser.scripting.executeScript(injection) as Promise<
        Browser.scripting.InjectionResult<T>[]
      >,
      timeoutMs,
      `${label} timed out after ${timeoutMs}ms (tab may be sleeping or frozen; increase timeout with --timeout <ms> or timeoutMs)`,
    );
  }

  async #executeScript(
    params: ExtensionRequestMap["nativeExecuteScript"]["params"],
  ): Promise<ExtensionRequestMap["nativeExecuteScript"]["result"]> {
    await this.#deps.requireExposedTab(params.tabId);
    const world: NativeScriptWorld = params.world ?? "MAIN";
    const timeoutMs = clampTimeout(
      params.timeoutMs,
      this.#defaultScriptTimeoutMs,
    );
    const args = params.args ?? [];

    const results = await this.#executeScriptWithTimeout(
      {
        target: { tabId: params.tabId },
        world,
        func: runDynamicCodeInTab,
        args: [params.code, args, world],
      },
      timeoutMs,
      `nativeExecuteScript on tab ${params.tabId}`,
    );

    const frameResult = results[0]?.result as
      | { ok: true; value: unknown }
      | { ok: false; error: string; isCsp?: boolean }
      | undefined;

    if (!frameResult) {
      throw new Error(
        `Script execution returned no result on tab ${params.tabId}`,
      );
    }
    if (!frameResult.ok) {
      throw new Error(frameResult.error);
    }
    return { value: frameResult.value };
  }

  // --- CSP-Immune Built-In Human-Like Interactions ---

  async #interact(
    params: ExtensionRequestMap["nativeInteract"]["params"],
  ): Promise<ExtensionRequestMap["nativeInteract"]["result"]> {
    await this.#deps.requireExposedTab(params.tabId);
    const timeoutMs = clampTimeout(
      params.timeoutMs,
      this.#defaultScriptTimeoutMs,
    );
    const action: NativeInteractAction = params.action;
    const rawParams = params.params ?? {};

    let injection: Parameters<typeof browser.scripting.executeScript>[0];
    switch (action) {
      case "query":
        injection = {
          target: { tabId: params.tabId },
          world: "ISOLATED",
          func: interactQueryInTab,
          args: [rawParams as NativeQueryParams],
        };
        break;
      case "scroll":
        injection = {
          target: { tabId: params.tabId },
          world: "ISOLATED",
          func: interactScrollInTab,
          args: [rawParams as NativeScrollParams],
        };
        break;
      case "click":
        injection = {
          target: { tabId: params.tabId },
          world: "ISOLATED",
          func: interactClickInTab,
          args: [rawParams as NativeClickParams],
        };
        break;
      case "input":
        injection = {
          target: { tabId: params.tabId },
          world: "ISOLATED",
          func: interactInputInTab,
          args: [rawParams as NativeInputParams],
        };
        break;
      case "fetch":
        injection = {
          target: { tabId: params.tabId },
          world: "MAIN",
          func: interactFetchInTab,
          args: [rawParams as NativeFetchParams],
        };
        break;
      default:
        throw new Error(`Unsupported nativeInteract action: ${String(action)}`);
    }

    const results = await this.#executeScriptWithTimeout(
      injection,
      timeoutMs,
      `nativeInteract(${action}) on tab ${params.tabId}`,
    );

    const frameResult = results[0]?.result as
      | { ok: true; value: unknown }
      | { ok: false; error: string }
      | undefined;

    if (!frameResult) {
      throw new Error(
        `nativeInteract(${action}) returned no result on tab ${params.tabId}`,
      );
    }
    if (!frameResult.ok) {
      throw new Error(frameResult.error);
    }
    return { value: frameResult.value };
  }

  // --- Wait ---

  #getDomQuietCtrlEvent(tabId: number): string {
    let ctrlEvent = this.#domQuietCtrlEvents.get(tabId);
    if (!ctrlEvent) {
      ctrlEvent = `q${randomHex(12)}`;
      this.#domQuietCtrlEvents.set(tabId, ctrlEvent);
    }
    return ctrlEvent;
  }

  async #wait(
    params: ExtensionRequestMap["nativeWait"]["params"],
    signal?: AbortSignal,
  ): Promise<ExtensionRequestMap["nativeWait"]["result"]> {
    if (signal?.aborted) {
      throw abortReasonToError(signal.reason);
    }
    let urlRegex: RegExp | null = null;
    if (params.urlRegex !== undefined) {
      try {
        urlRegex = new RegExp(params.urlRegex);
      } catch (error) {
        throw new Error(
          `Invalid urlRegex "${params.urlRegex}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const timeoutMs = clampTimeout(params.timeoutMs, DEFAULT_WAIT_TIMEOUT_MS);
    const hasExplicitPoll = params.pollMs !== undefined;
    const basePollMs = Math.max(
      50,
      Math.min(2000, params.pollMs ?? DEFAULT_WAIT_POLL_MS),
    );
    const maxPollMs = hasExplicitPoll
      ? Math.max(basePollMs, Math.min(MAX_WAIT_POLL_MS, basePollMs * 3))
      : MAX_WAIT_POLL_MS;
    const domWorld: NativeScriptWorld = params.world ?? "ISOLATED";
    const domQuietConfig = normalizeDomQuietConfig(params.domQuiet);
    const needsDomCheck =
      params.selector !== undefined ||
      params.text !== undefined ||
      params.goneText !== undefined;
    const hasExplicitCondition =
      params.urlIncludes !== undefined ||
      urlRegex !== null ||
      needsDomCheck ||
      params.netCaptureMatch !== undefined ||
      domQuietConfig !== null;

    const waitAbort = new AbortController();
    const onParentAbort = () => waitAbort.abort(signal?.reason);
    signal?.addEventListener("abort", onParentAbort, { once: true });
    const onTabRemoved = (removedTabId: number) => {
      if (removedTabId === params.tabId) {
        waitAbort.abort(
          createStructuredError(
            `Tab ${params.tabId} was closed while waiting`,
            {
              errorCode: "TAB_NOT_FOUND",
              retryable: false,
            },
          ),
        );
      }
    };
    browser.tabs?.onRemoved?.addListener(onTabRemoved);

    const deadline = Date.now() + timeoutMs;
    let lastUrl = "";
    let attempt = 0;
    let consecutiveScriptTimeouts = 0;

    try {
      for (;;) {
        if (waitAbort.signal.aborted) {
          throw abortReasonToError(waitAbort.signal.reason);
        }
        const tab = await this.#deps.requireExposedTab(params.tabId);
        if (tab.discarded) {
          throw createStructuredError(
            `Tab ${params.tabId} was discarded while waiting`,
            { errorCode: "FORBIDDEN_TAB", retryable: false },
          );
        }
        const currentUrl = getTabUrl(tab);
        lastUrl = currentUrl;

        let ok = true;
        let matchedCapture: NativeCapturedNetworkEntry | undefined;
        let domQuietState: NativeDomQuietState | undefined;

        if (!hasExplicitCondition) {
          ok = (tab.status ?? "complete") === "complete";
        }
        if (ok && params.urlIncludes !== undefined) {
          ok = currentUrl.includes(params.urlIncludes);
        }
        if (ok && urlRegex !== null) {
          ok = urlRegex.test(currentUrl);
        }
        if (ok && params.netCaptureMatch !== undefined) {
          const armed = this.#armedTabs.get(params.tabId);
          const matches = armed
            ? armed.entries.filter((entry) =>
                matchesUrlPattern(entry.url, params.netCaptureMatch!),
              )
            : [];
          matchedCapture = matches.at(-1);
          ok = matchedCapture !== undefined;
        }
        if (ok && needsDomCheck) {
          try {
            const domResults = await this.#executeScriptWithTimeout<boolean>(
              {
                target: { tabId: params.tabId },
                world: domWorld,
                func: checkWaitDomInTab,
                args: [
                  {
                    selector: params.selector,
                    text: params.text,
                    goneText: params.goneText,
                  },
                ],
              },
              Math.min(
                this.#defaultScriptTimeoutMs,
                Math.max(500, deadline - Date.now()),
              ),
              `DOM wait check on tab ${params.tabId}`,
            );
            consecutiveScriptTimeouts = 0;
            ok = Boolean(domResults[0]?.result);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (/timed out/i.test(msg)) {
              consecutiveScriptTimeouts += 1;
              if (consecutiveScriptTimeouts >= 2) {
                throw createStructuredError(
                  `Tab ${params.tabId} stopped responding during wait (${msg})`,
                  { errorCode: "TIMEOUT", retryable: true },
                );
              }
            }
            // Tab may be mid-navigation; retry until deadline
            ok = false;
          }
        }
        if (ok && domQuietConfig !== null) {
          const probeBudgetMs = Math.min(
            this.#defaultScriptTimeoutMs,
            Math.max(500, deadline - Date.now()),
          );
          try {
            const ctrlEvent = this.#getDomQuietCtrlEvent(params.tabId);
            const probeResults =
              await this.#executeScriptWithTimeout<NativeDomQuietState>(
                {
                  target: { tabId: params.tabId },
                  world: "ISOLATED",
                  func: probeDomQuietInTab,
                  args: [
                    ctrlEvent,
                    domQuietConfig.quietMs,
                    domQuietConfig.selector ?? null,
                    probeBudgetMs,
                  ],
                },
                probeBudgetMs + 500,
                `DOM quiet probe on tab ${params.tabId}`,
              );
            consecutiveScriptTimeouts = 0;
            const state = probeResults[0]?.result;
            if (!state || typeof state.epoch !== "number") {
              ok = false;
            } else if (state.hidden) {
              // Background tab: never wait inside the throttled page timer — return immediately so the host can sleep unthrottled and re-poll with `sinceEpoch`
              const settledByEpoch =
                domQuietConfig.sinceEpoch !== undefined &&
                state.epoch === domQuietConfig.sinceEpoch;
              const groups = await sessionGroupsItem.getValue();
              return {
                matched: settledByEpoch,
                tab: toNativeTabInfo(tab, groups),
                ...(matchedCapture !== undefined && {
                  capture: matchedCapture,
                }),
                domQuiet: {
                  epoch: state.epoch,
                  hidden: true,
                  ...(settledByEpoch && { quietForMs: domQuietConfig.quietMs }),
                  settled: settledByEpoch,
                },
              };
            } else {
              domQuietState = state;
              ok = Boolean(state.settled);
            }
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            if (/timed out/i.test(msg)) {
              consecutiveScriptTimeouts += 1;
              if (consecutiveScriptTimeouts >= 2) {
                throw createStructuredError(
                  `Tab ${params.tabId} stopped responding during DOM quiet probe (${msg})`,
                  { errorCode: "TIMEOUT", retryable: true },
                );
              }
            }
            // Tab may be mid-navigation or temporarily unresponsive; retry until deadline
            ok = false;
          }
        }

        if (ok) {
          const groups = await sessionGroupsItem.getValue();
          return {
            matched: true,
            tab: toNativeTabInfo(tab, groups),
            ...(matchedCapture !== undefined && { capture: matchedCapture }),
            ...(domQuietState !== undefined && { domQuiet: domQuietState }),
          };
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw createStructuredError(
            `Timed out after ${timeoutMs}ms waiting on tab ${params.tabId} (${lastUrl || "about:blank"})`,
            { errorCode: "TIMEOUT", retryable: true },
          );
        }
        const nextDelay = Math.min(
          maxPollMs,
          Math.round(basePollMs * Math.pow(1.4, Math.min(attempt, 6))),
        );
        attempt += 1;
        await sleepAbortable(Math.min(nextDelay, remaining), waitAbort.signal);
      }
    } finally {
      signal?.removeEventListener("abort", onParentAbort);
      browser.tabs?.onRemoved?.removeListener(onTabRemoved);
    }
  }

  // --- Per-Tab Passive Network Capture ---

  async #armNetCapture(
    params: ExtensionRequestMap["nativeNetArm"]["params"],
  ): Promise<ExtensionRequestMap["nativeNetArm"]["result"]> {
    await this.#deps.requireExposedTab(params.tabId);
    const normalized = normalizeNetConfig(params.config);
    let armed = this.#armedTabs.get(params.tabId);
    if (!armed) {
      armed = {
        tabId: params.tabId,
        config: normalized,
        mainCtrlEvent: `m${randomHex(12)}`,
        isolatedCtrlEvent: `i${randomHex(12)}`,
        dataChannel: `d${randomHex(12)}`,
        sessionToken: randomHex(16),
        entries: [],
        nextIndex: 1,
        injectQueue: Promise.resolve(),
        injectInFlight: false,
        lastInjectedUrl: null,
        lastInjectedDocumentId: null,
        lastInjectedAt: 0,
        sawCompleteSinceLastInject: false,
      };
      this.#armedTabs.set(params.tabId, armed);
    } else {
      armed.config = normalized;
      if (params.config.clearExisting) {
        armed.entries = [];
        armed.nextIndex = 1;
      }
    }

    this.#persistArmedTabs();
    this.#deps.onActivityChange?.();
    await this.#scheduleInjectNetCapture(params.tabId, {
      kind: "arm",
      force: true,
    });
    return { armed: true, tabId: params.tabId };
  }

  async #readNetCapture(
    params: ExtensionRequestMap["nativeNetRead"]["params"],
  ): Promise<ExtensionRequestMap["nativeNetRead"]["result"]> {
    await this.#deps.requireExposedTab(params.tabId);
    const armed = this.#armedTabs.get(params.tabId);
    if (!armed) {
      return { entries: [], total: 0 };
    }
    const total = armed.entries.length;
    const matched = armed.entries.filter(
      (entry) =>
        (params.sinceIndex === undefined || entry.index > params.sinceIndex) &&
        (params.pattern === undefined ||
          matchesUrlPattern(entry.url, params.pattern)),
    );
    if (params.consume && matched.length > 0) {
      const consumedIndexes = new Set(matched.map((entry) => entry.index));
      armed.entries = armed.entries.filter(
        (entry) => !consumedIndexes.has(entry.index),
      );
    }
    return { entries: matched, total };
  }

  async #clearNetCapture(
    params: ExtensionRequestMap["nativeNetClear"]["params"],
  ): Promise<ExtensionRequestMap["nativeNetClear"]["result"]> {
    const armed = this.#armedTabs.get(params.tabId);
    if (!armed) {
      return { cleared: 0, disarmed: Boolean(params.disarm) };
    }
    const cleared = armed.entries.length;
    armed.entries = [];
    armed.nextIndex = 1;

    if (params.disarm) {
      // Remove from #armedTabs BEFORE awaiting injectQueue so any in-flight/queued injection
      // immediately observes disarm and aborts, then run #disarmInTab strictly after it settles.
      this.#armedTabs.delete(params.tabId);
      this.#persistArmedTabs();
      this.#deps.onActivityChange?.();
      await armed.injectQueue.catch(() => {});
      await this.#disarmInTab(armed).catch(() => {});
      return { cleared, disarmed: true };
    }
    return { cleared, disarmed: false };
  }

  #recordCapturedEntry(armed: ArmedNetTab, payload: NetCapturePayload): void {
    const matched =
      armed.config.urlPatterns.length === 0 ||
      armed.config.urlPatterns.some((pattern) =>
        matchesUrlPattern(payload.url, pattern),
      );
    if (!matched) {
      return;
    }

    const { text: body, truncated } = truncateUtf8(
      payload.body,
      armed.config.maxBodyBytes,
      payload.truncated,
    );
    const entry: NativeCapturedNetworkEntry = {
      index: armed.nextIndex++,
      url: payload.url,
      method: payload.method,
      status: payload.status,
      contentType: payload.contentType,
      body,
      truncated,
      timestamp: payload.timestamp || Date.now(),
    };
    armed.entries.push(entry);
    if (armed.entries.length > armed.config.maxEntries) {
      armed.entries.splice(0, armed.entries.length - armed.config.maxEntries);
    }
  }

  #scheduleInjectNetCapture(
    tabId: number,
    trigger: InjectNetTrigger,
  ): Promise<void> {
    const armed = this.#armedTabs.get(tabId);
    if (!armed) {
      return Promise.resolve();
    }
    if (!trigger.force && trigger.kind === "loading") {
      const now = Date.now();
      if (
        !armed.sawCompleteSinceLastInject &&
        (armed.injectInFlight ||
          (armed.lastInjectedUrl !== null &&
            (!trigger.url || trigger.url === armed.lastInjectedUrl) &&
            now - armed.lastInjectedAt < NAV_INJECT_DEDUP_MS))
      ) {
        return armed.injectQueue;
      }
    }
    const next = armed.injectQueue
      .catch(() => {})
      .then(() => this.#injectNetCaptureNow(armed, trigger));
    armed.injectQueue = next;
    return next;
  }

  async #injectNetCaptureNow(
    armed: ArmedNetTab,
    trigger: InjectNetTrigger,
  ): Promise<void> {
    if (this.#armedTabs.get(armed.tabId) !== armed) {
      return;
    }
    if (
      !trigger.force &&
      trigger.documentId &&
      trigger.documentId === armed.lastInjectedDocumentId
    ) {
      return;
    }
    armed.injectInFlight = true;
    try {
      const tab = await browser.tabs.get(armed.tabId).catch(() => null);
      if (this.#armedTabs.get(armed.tabId) !== armed) {
        return;
      }
      if (!tab) {
        this.#armedTabs.delete(armed.tabId);
        return;
      }
      const url = getTabUrl(tab);
      // Avoid injecting into about:blank or disallowed browser pages; onCommitted will inject once navigated
      if (!url || url === "about:blank") {
        return;
      }
      if (!trigger.force) {
        const now = Date.now();
        if (
          trigger.documentId &&
          trigger.documentId === armed.lastInjectedDocumentId
        ) {
          return;
        }
        const sameRecentUrl =
          !armed.sawCompleteSinceLastInject &&
          armed.lastInjectedUrl === url &&
          now - armed.lastInjectedAt < NAV_INJECT_DEDUP_MS;
        if (
          sameRecentUrl &&
          (trigger.kind === "loading" ||
            (trigger.kind === "committed" && !trigger.documentId))
        ) {
          return;
        }
      }
      const rules = await this.#deps.getExposureRules();
      if (this.#armedTabs.get(armed.tabId) !== armed) {
        return;
      }
      if (!isExposedTab(tab, rules)) {
        return;
      }

      // 1. Install/update ISOLATED-world bridge first so no postMessage from MAIN is missed
      const isolatedResults = await this.#executeScriptWithTimeout(
        {
          target: { tabId: armed.tabId },
          world: "ISOLATED",
          injectImmediately: true,
          func: installIsolatedNetBridgeInTab,
          args: [
            armed.isolatedCtrlEvent,
            armed.dataChannel,
            NET_CAPTURE_RUNTIME_MSG,
            armed.sessionToken,
            false,
          ],
        },
        this.#defaultScriptTimeoutMs,
        `installIsolatedNetBridge on tab ${armed.tabId}`,
      ).catch(() => null);

      if (this.#armedTabs.get(armed.tabId) !== armed) {
        return;
      }

      // 2. Install/update MAIN-world read-only Proxy observer (zero window globals, zero mutation)
      const mainResults = await this.#executeScriptWithTimeout(
        {
          target: { tabId: armed.tabId },
          world: "MAIN",
          injectImmediately: true,
          func: installMainNetObserverInTab,
          args: [
            armed.mainCtrlEvent,
            armed.dataChannel,
            armed.config.urlPatterns,
            armed.config.maxBodyBytes,
            false,
          ],
        },
        this.#defaultScriptTimeoutMs,
        `installMainNetObserver on tab ${armed.tabId}`,
      ).catch(() => null);

      if (this.#armedTabs.get(armed.tabId) === armed) {
        const injectedDocId =
          mainResults?.[0]?.documentId ??
          isolatedResults?.[0]?.documentId ??
          trigger.documentId ??
          null;
        armed.lastInjectedUrl = url;
        if (injectedDocId) {
          armed.lastInjectedDocumentId = injectedDocId;
        }
        armed.lastInjectedAt = Date.now();
        armed.sawCompleteSinceLastInject = false;
      }
    } finally {
      armed.injectInFlight = false;
    }
  }

  async #disarmInTab(armed: ArmedNetTab): Promise<void> {
    await Promise.all([
      this.#executeScriptWithTimeout(
        {
          target: { tabId: armed.tabId },
          world: "MAIN",
          injectImmediately: true,
          func: installMainNetObserverInTab,
          args: [armed.mainCtrlEvent, armed.dataChannel, [], 0, true],
        },
        this.#defaultScriptTimeoutMs,
        `disarmMainNetObserver on tab ${armed.tabId}`,
      ).catch(() => {}),
      this.#executeScriptWithTimeout(
        {
          target: { tabId: armed.tabId },
          world: "ISOLATED",
          injectImmediately: true,
          func: installIsolatedNetBridgeInTab,
          args: [
            armed.isolatedCtrlEvent,
            armed.dataChannel,
            NET_CAPTURE_RUNTIME_MSG,
            armed.sessionToken,
            true,
          ],
        },
        this.#defaultScriptTimeoutMs,
        `disarmIsolatedNetBridge on tab ${armed.tabId}`,
      ).catch(() => {}),
    ]);
  }
}

// ============================================================================
// Pure Injected Page Functions (self-contained: zero outer closure references)
// ============================================================================

/**
 * Evaluates user-provided JS expression, function, or statement block inside the tab.
 * Catches CSP (`EvalError`) and runtime errors cleanly so detailed diagnostics cross executeScript.
 */
async function runDynamicCodeInTab(
  code: string,
  args: unknown[],
  world: string,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  const serializeSafe = (val: unknown): unknown => {
    if (val === undefined) {
      return null;
    }
    if (
      val === null ||
      typeof val === "string" ||
      typeof val === "number" ||
      typeof val === "boolean"
    ) {
      return val;
    }
    try {
      return JSON.parse(JSON.stringify(val));
    } catch {
      return String(val);
    }
  };

  try {
    const AsyncFunction = Object.getPrototypeOf(async function () {})
      .constructor as new (
      ...fnArgs: string[]
    ) => (...callArgs: unknown[]) => Promise<unknown>;

    let fn: ((...callArgs: unknown[]) => unknown) | null = null;
    try {
      const exprBuilder = new Function(
        `return (\n${code}\n);`,
      ) as () => unknown;
      const evaluated = exprBuilder();
      if (typeof evaluated === "function") {
        const result = await (evaluated as (...callArgs: unknown[]) => unknown)(
          ...args,
        );
        return { ok: true, value: serializeSafe(result) };
      }
      return { ok: true, value: serializeSafe(await evaluated) };
    } catch (exprError) {
      if (!(exprError instanceof SyntaxError)) {
        throw exprError;
      }
      fn = new AsyncFunction("args", code);
    }
    const result = await fn(args);
    return { ok: true, value: serializeSafe(result) };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const isCsp =
      error instanceof EvalError ||
      /unsafe-eval|Content Security Policy|Refused to evaluate/i.test(msg);
    if (isCsp) {
      return {
        ok: false,
        error:
          world === "ISOLATED"
            ? `MV3 extension CSP blocks dynamic string evaluation in ISOLATED world (${msg}); use world: "MAIN" or CSP-immune nativeInteract`
            : `Page CSP blocked dynamic script evaluation (${msg}); use CSP-immune nativeInteract`,
      };
    }
    return { ok: false, error: msg };
  }
}

/** CSP-immune DOM/page inspection primitive (`nativeInteract` action: `query`) */
function interactQueryInTab(
  params: NativeQueryParams,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    const DEFAULT_MAX_QUERY_LENGTH = 50_000;
    const NO_TRUNCATE_MAX_LENGTH = 30_000_000;
    const hasValidMaxLength =
      typeof params.maxLength === "number" &&
      Number.isFinite(params.maxLength) &&
      params.maxLength > 0;
    const maxLength = params.noTruncate
      ? hasValidMaxLength
        ? Math.min(Math.floor(params.maxLength!), NO_TRUNCATE_MAX_LENGTH)
        : NO_TRUNCATE_MAX_LENGTH
      : hasValidMaxLength
        ? Math.min(Math.floor(params.maxLength!), NO_TRUNCATE_MAX_LENGTH)
        : DEFAULT_MAX_QUERY_LENGTH;

    const wantsHtml = Boolean(params.includeHtml || params.outerHtml);
    const wantsAttrOnly = typeof params.attr === "string" && !wantsHtml;
    const isPrimaryField = (field: "text" | "html" | "value"): boolean => {
      if (wantsAttrOnly) {
        return false;
      }
      if (wantsHtml) {
        return field === "html";
      }
      return field === "text" || field === "value";
    };

    const truncation = { any: false, maxOriginalLength: 0 };
    const docTruncatedFields: Partial<
      Record<"text" | "html" | "value", number>
    > = {};
    const capText = (
      field: "text" | "html" | "value",
      value: string,
      tracker?: {
        truncated: boolean;
        totalLength: number;
        fields: Partial<Record<"text" | "html" | "value", number>>;
      },
    ) => {
      if (value.length > maxLength) {
        if (tracker) {
          tracker.fields[field] = value.length;
        } else {
          docTruncatedFields[field] = value.length;
        }
        if (isPrimaryField(field)) {
          truncation.any = true;
          if (value.length > truncation.maxOriginalLength) {
            truncation.maxOriginalLength = value.length;
          }
          if (tracker) {
            tracker.truncated = true;
            if (value.length > tracker.totalLength) {
              tracker.totalLength = value.length;
            }
          }
        }
        return value.slice(0, maxLength);
      }
      return value;
    };

    const isVisible = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        return false;
      }
      const style = window.getComputedStyle(el);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0"
      );
    };

    const serializeEl = (el: Element) => {
      const rect = el.getBoundingClientRect();
      const htmlEl = el as HTMLElement;
      const inputEl = el as HTMLInputElement;
      const tracker = {
        truncated: false,
        totalLength: 0,
        fields: {} as Partial<Record<"text" | "html" | "value", number>>,
      };
      const item: Record<string, unknown> = {
        tag: el.tagName.toLowerCase(),
        text: capText(
          "text",
          (htmlEl.innerText ?? el.textContent ?? "").trim(),
          tracker,
        ),
        visible: isVisible(el),
        rect: {
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      };
      if (typeof params.attr === "string") {
        item.attr = el.getAttribute(params.attr);
      }
      if (wantsHtml) {
        item.html = capText(
          "html",
          params.outerHtml ? el.outerHTML : el.innerHTML,
          tracker,
        );
      }
      if ("value" in inputEl && typeof inputEl.value === "string") {
        item.value = capText("value", inputEl.value, tracker);
      }
      if (tracker.truncated) {
        item.truncated = true;
        item.totalLength = tracker.totalLength;
      }
      if (Object.keys(tracker.fields).length > 0) {
        item.truncatedFields = tracker.fields;
      }
      return item;
    };

    if (!params.selector) {
      const text = capText("text", (document.body?.innerText ?? "").trim());
      const html = wantsHtml
        ? capText("html", document.documentElement.outerHTML)
        : undefined;
      const root = document.scrollingElement ?? document.documentElement;
      return {
        ok: true,
        value: {
          url: window.location.href,
          title: document.title,
          readyState: document.readyState,
          text,
          ...(html !== undefined && { html }),
          scrollTop: Math.round(root.scrollTop),
          scrollHeight: Math.round(root.scrollHeight),
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          ...(truncation.any && {
            truncated: true,
            totalLength: truncation.maxOriginalLength,
          }),
          ...(Object.keys(docTruncatedFields).length > 0 && {
            truncatedFields: docTruncatedFields,
          }),
        },
      };
    }

    const nodes = Array.from(document.querySelectorAll(params.selector));
    if (params.all) {
      const limit = 200;
      const items = nodes.slice(0, limit).map(serializeEl);
      return {
        ok: true,
        value: {
          found: nodes.length > 0,
          count: nodes.length,
          items,
          ...(truncation.any && {
            truncated: true,
            totalLength: truncation.maxOriginalLength,
          }),
        },
      };
    }
    const first = nodes[0];
    if (!first) {
      return { ok: true, value: { found: false, count: 0 } };
    }
    return {
      ok: true,
      value: {
        found: true,
        count: nodes.length,
        ...serializeEl(first),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** CSP-immune human-paced segmented smooth scroll (`nativeInteract` action: `scroll`). Automatically skips Chrome-throttled page `setTimeout` animations in background (`document.hidden`) tabs or when `fast: true` */
async function interactScrollInTab(
  rawParams: NativeScrollParams & { px?: number; fast?: boolean },
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    const fastMode = Boolean(rawParams.fast || document.hidden);
    const sleepMs = (ms: number) =>
      fastMode || ms <= 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => setTimeout(resolve, ms));
    const yieldMicro = () =>
      new Promise<void>((resolve) => {
        if (typeof MessageChannel === "function") {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => resolve();
          ch.port2.postMessage(0);
        } else {
          Promise.resolve().then(resolve);
        }
      });
    const randBetween = (min: number, max: number) =>
      min + Math.random() * Math.max(0, max - min);

    const root = document.scrollingElement ?? document.documentElement;
    let container: Element = root;
    if (rawParams.selector) {
      const found = document.querySelector(rawParams.selector);
      if (!found) {
        return {
          ok: false,
          error: `Scroll container not found: ${rawParams.selector}`,
        };
      }
      container = found;
    }

    const isRoot = container === root;
    const minDelay =
      typeof rawParams.minStepDelayMs === "number"
        ? Math.max(0, rawParams.minStepDelayMs)
        : 40;
    const maxDelay =
      typeof rawParams.maxStepDelayMs === "number"
        ? Math.max(minDelay, rawParams.maxStepDelayMs)
        : Math.max(minDelay, 120);

    const smoothStepTo = async (targetTop: number, stepCount: number) => {
      const startTop = container.scrollTop;
      const totalDelta = targetTop - startTop;
      if (Math.abs(totalDelta) < 1) {
        return;
      }
      if (fastMode) {
        const clamped = Math.max(0, Math.round(targetTop));
        if (isRoot) {
          window.scrollTo(window.scrollX, clamped);
        } else {
          container.scrollTop = clamped;
        }
        await yieldMicro();
        return;
      }
      const steps = Math.max(1, Math.min(30, stepCount));
      for (let i = 1; i <= steps; i++) {
        // Ease-in-out cubic with tiny jitter
        const t = i / steps;
        const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
        const jitter =
          i < steps
            ? (Math.random() - 0.5) * Math.min(18, Math.abs(totalDelta) * 0.05)
            : 0;
        const nextTop = Math.max(
          0,
          Math.round(startTop + totalDelta * eased + jitter),
        );
        if (isRoot) {
          window.scrollTo(window.scrollX, nextTop);
        } else {
          container.scrollTop = nextTop;
        }
        if (i < steps) {
          await sleepMs(Math.round(randBetween(minDelay, maxDelay)));
        }
      }
    };

    const startScrollTop = container.scrollTop;
    const direction = rawParams.direction ?? "down";
    const viewportH = isRoot ? window.innerHeight : container.clientHeight;
    const defaultSteps =
      typeof rawParams.steps === "number" && rawParams.steps > 0
        ? Math.round(rawParams.steps)
        : Math.round(randBetween(4, 7));

    if (rawParams.toBottom || direction === "bottom") {
      const maxScrolls =
        typeof rawParams.maxScrolls === "number" && rawParams.maxScrolls > 0
          ? Math.min(30, Math.round(rawParams.maxScrolls))
          : rawParams.toBottom
            ? 8
            : 1;
      for (let round = 0; round < maxScrolls; round++) {
        const beforeHeight = container.scrollHeight;
        const maxTop = Math.max(0, beforeHeight - viewportH);
        const stepDist = Math.round(viewportH * randBetween(0.72, 0.92));
        const nextTarget =
          !fastMode &&
          rawParams.toBottom &&
          maxTop - container.scrollTop > stepDist * 1.4
            ? Math.min(maxTop, container.scrollTop + stepDist)
            : maxTop;
        await smoothStepTo(nextTarget, defaultSteps);
        if (fastMode) {
          await yieldMicro();
        } else {
          await sleepMs(Math.round(randBetween(250, 550)));
        }
        const atEnd =
          container.scrollTop + viewportH >= container.scrollHeight - 2;
        if (atEnd && container.scrollHeight <= beforeHeight + 2) {
          break;
        }
      }
    } else if (direction === "top") {
      await smoothStepTo(0, defaultSteps);
    } else {
      const requestedDistance =
        typeof rawParams.distance === "number"
          ? rawParams.distance
          : typeof rawParams.px === "number"
            ? rawParams.px
            : Math.round(viewportH * randBetween(0.7, 0.9));
      const signed =
        direction === "up"
          ? -Math.abs(requestedDistance)
          : Math.abs(requestedDistance);
      const maxTop = Math.max(0, container.scrollHeight - viewportH);
      const targetTop = Math.max(
        0,
        Math.min(maxTop, container.scrollTop + signed),
      );
      await smoothStepTo(targetTop, defaultSteps);
    }

    const finalTop = Math.round(container.scrollTop);
    const finalHeight = Math.round(container.scrollHeight);
    const clientHeight = Math.round(viewportH);
    return {
      ok: true,
      value: {
        scrollTop: finalTop,
        scrollHeight: finalHeight,
        clientHeight,
        atBottom: finalTop + clientHeight >= finalHeight - 2,
        moved: Math.round(finalTop - startScrollTop),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** CSP-immune human-like click primitive (`nativeInteract` action: `click`). Uses realistic screen coordinates, `detail: 1`, and skips throttled page timers in background tabs */
async function interactClickInTab(
  params: NativeClickParams & { fast?: boolean },
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    const fastMode = Boolean(params.fast || document.hidden);
    const sleepMs = (ms: number) =>
      fastMode || ms <= 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => setTimeout(resolve, ms));
    const randBetween = (min: number, max: number) =>
      min + Math.random() * Math.max(0, max - min);

    const isVisible = (el: Element): boolean => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return false;
      }
      const style = window.getComputedStyle(el);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0"
      );
    };

    const getText = (el: Element) =>
      ((el as HTMLElement).innerText ?? el.textContent ?? "")
        .replace(/\s+/g, " ")
        .trim();

    const matchesText = (el: Element, needle: string, exact: boolean) => {
      const txt = getText(el);
      return exact ? txt === needle : txt.includes(needle);
    };

    const index =
      typeof params.index === "number" && params.index >= 0 ? params.index : 0;
    const exact = Boolean(params.exact);
    let candidates: Element[] = [];

    if (params.selector) {
      candidates = Array.from(document.querySelectorAll(params.selector));
      if (params.text) {
        candidates = candidates.filter((el) =>
          matchesText(el, params.text!, exact),
        );
      }
    } else if (params.text) {
      const needle = params.text.trim();
      const all = Array.from(
        document.querySelectorAll(
          'button, a, [role="button"], [role="tab"], [role="menuitem"], input[type="button"], input[type="submit"], label, li, span, div',
        ),
      );
      const matching = all.filter(
        (el) => isVisible(el) && matchesText(el, needle, exact),
      );
      // Prefer the deepest matching elements (exclude ancestors that contain another matching descendant),
      // while promoting inner text spans to their enclosing interactive control when its text also matches.
      const deepest = matching.filter(
        (el) => !matching.some((other) => other !== el && el.contains(other)),
      );
      const promoted = (deepest.length > 0 ? deepest : matching).map((el) => {
        const interactive = el.closest(
          'button, a, [role="button"], [role="tab"], [role="menuitem"], label',
        );
        if (
          interactive &&
          interactive !== el &&
          isVisible(interactive) &&
          matchesText(interactive, needle, exact)
        ) {
          return interactive;
        }
        return el;
      });
      candidates = Array.from(new Set(promoted));
    } else {
      return {
        ok: false,
        error: "nativeInteract(click) requires selector or text",
      };
    }

    const visibleCandidates = candidates.filter(isVisible);
    const target =
      visibleCandidates[index] ?? candidates[index] ?? visibleCandidates[0];
    if (!target) {
      return {
        ok: false,
        error: `Click target not found (${params.selector ?? params.text ?? ""})`,
      };
    }

    if (params.scrollIntoView !== false) {
      const rect = target.getBoundingClientRect();
      if (
        rect.top < 0 ||
        rect.bottom > window.innerHeight ||
        rect.left < 0 ||
        rect.right > window.innerWidth
      ) {
        target.scrollIntoView({
          block: "center",
          inline: "center",
          behavior: fastMode ? "auto" : "smooth",
        });
        await sleepMs(Math.round(randBetween(80, 160)));
      }
    }

    const rect = target.getBoundingClientRect();
    const maxJitter =
      typeof params.jitterPx === "number" ? Math.max(0, params.jitterPx) : 4;
    const jx = Math.min(maxJitter, rect.width * 0.25);
    const jy = Math.min(maxJitter, rect.height * 0.25);
    const clientX = Math.round(
      rect.left + rect.width / 2 + randBetween(-jx, jx),
    );
    const clientY = Math.round(
      rect.top + rect.height / 2 + randBetween(-jy, jy),
    );
    const chromeOffsetY = Math.max(
      0,
      (typeof window.outerHeight === "number" ? window.outerHeight : 0) -
        (typeof window.innerHeight === "number" ? window.innerHeight : 0),
    );
    const screenX = Math.round(
      (typeof window.screenX === "number" ? window.screenX : 0) + clientX,
    );
    const screenY = Math.round(
      (typeof window.screenY === "number" ? window.screenY : 0) +
        chromeOffsetY +
        clientY,
    );
    const approachClientX = Math.max(0, clientX - 2);
    const approachClientY = Math.max(0, clientY - 1);

    const hoverMouseInit: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: approachClientX,
      clientY: approachClientY,
      screenX: screenX - 2,
      screenY: screenY - 1,
      button: 0,
      buttons: 0,
      detail: 0,
    };

    const mouseInit: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX,
      clientY,
      screenX,
      screenY,
      button: 0,
      buttons: 1,
      detail: 1,
    };

    const pointerInit: PointerEventInit = {
      ...mouseInit,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      width: 1,
      height: 1,
      pressure: 0.5,
    };

    if (typeof PointerEvent === "function") {
      target.dispatchEvent(
        new PointerEvent("pointerover", {
          ...pointerInit,
          ...hoverMouseInit,
          pressure: 0,
        }),
      );
      target.dispatchEvent(
        new PointerEvent("pointerenter", {
          ...pointerInit,
          ...hoverMouseInit,
          bubbles: false,
          pressure: 0,
        }),
      );
      target.dispatchEvent(
        new PointerEvent("pointermove", {
          ...pointerInit,
          buttons: 0,
          detail: 0,
          pressure: 0,
        }),
      );
    }
    target.dispatchEvent(new MouseEvent("mouseover", hoverMouseInit));
    target.dispatchEvent(
      new MouseEvent("mouseenter", {
        ...hoverMouseInit,
        bubbles: false,
      }),
    );
    target.dispatchEvent(
      new MouseEvent("mousemove", { ...mouseInit, buttons: 0, detail: 0 }),
    );
    await sleepMs(Math.round(randBetween(15, 45)));

    if (typeof PointerEvent === "function") {
      target.dispatchEvent(new PointerEvent("pointerdown", pointerInit));
    }
    target.dispatchEvent(new MouseEvent("mousedown", mouseInit));
    if (target instanceof HTMLElement && typeof target.focus === "function") {
      target.focus({ preventScroll: true });
    }
    await sleepMs(Math.round(randBetween(35, 95)));

    const upMouseInit: MouseEventInit = { ...mouseInit, buttons: 0, detail: 1 };
    if (typeof PointerEvent === "function") {
      target.dispatchEvent(
        new PointerEvent("pointerup", {
          ...pointerInit,
          buttons: 0,
          pressure: 0,
        }),
      );
    }
    target.dispatchEvent(new MouseEvent("mouseup", upMouseInit));
    target.dispatchEvent(new MouseEvent("click", upMouseInit));

    return {
      ok: true,
      value: {
        clicked: true,
        tag: target.tagName.toLowerCase(),
        text: getText(target).slice(0, 120),
        x: clientX,
        y: clientY,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** CSP-immune React/Vue/ElementUI-compatible input primitive (`nativeInteract` action: `input`). Dispatches `beforeinput` + physical `code` and automatically switches to instant batch insert in background (`document.hidden`) tabs to avoid Chrome's 1000ms timer throttling */
async function interactInputInTab(
  rawParams: NativeInputParams & { text?: string; fast?: boolean },
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    const fastMode = Boolean(rawParams.fast || document.hidden);
    const sleepMs = (ms: number) =>
      fastMode || ms <= 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => setTimeout(resolve, ms));
    const randBetween = (min: number, max: number) =>
      min + Math.random() * Math.max(0, max - min);
    const keyCodeForChar = (ch: string): string => {
      if (ch === " ") return "Space";
      if (/^[a-zA-Z]$/.test(ch)) return `Key${ch.toUpperCase()}`;
      if (/^[0-9]$/.test(ch)) return `Digit${ch}`;
      const map: Record<string, string> = {
        "-": "Minus",
        "=": "Equal",
        "[": "BracketLeft",
        "]": "BracketRight",
        "\\": "Backslash",
        ";": "Semicolon",
        "'": "Quote",
        ",": "Comma",
        ".": "Period",
        "/": "Slash",
        "`": "Backquote",
      };
      return map[ch] ?? "";
    };

    const selector = rawParams.selector;
    const value =
      typeof rawParams.value === "string"
        ? rawParams.value
        : typeof rawParams.text === "string"
          ? rawParams.text
          : undefined;
    if (!selector || value === undefined) {
      return {
        ok: false,
        error: "nativeInteract(input) requires selector and value",
      };
    }

    const el = document.querySelector(selector);
    if (!el || !(el instanceof HTMLElement)) {
      return {
        ok: false,
        error: `Input element not found: ${selector}`,
      };
    }

    el.scrollIntoView({
      block: "center",
      inline: "center",
      behavior: fastMode ? "auto" : "smooth",
    });
    await sleepMs(Math.round(randBetween(40, 100)));
    el.focus({ preventScroll: true });

    const setNativeValue = (target: HTMLElement, nextValue: string) => {
      if (target instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "value",
        )?.set;
        if (setter) {
          setter.call(target, nextValue);
        } else {
          target.value = nextValue;
        }
      } else if (target instanceof HTMLTextAreaElement) {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLTextAreaElement.prototype,
          "value",
        )?.set;
        if (setter) {
          setter.call(target, nextValue);
        } else {
          target.value = nextValue;
        }
      } else if (target.isContentEditable) {
        target.textContent = nextValue;
      } else {
        (target as unknown as { value?: string }).value = nextValue;
      }
    };

    const getCurrentValue = (target: HTMLElement): string => {
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement
      ) {
        return target.value;
      }
      return target.textContent ?? "";
    };

    const fireBeforeInput = (
      target: HTMLElement,
      inputType: string,
      data: string | null,
    ) => {
      if (typeof InputEvent === "function") {
        target.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            composed: true,
            inputType,
            data,
          }),
        );
      }
    };

    const fireInputEvent = (
      target: HTMLElement,
      inputType: string,
      data: string | null,
    ) => {
      if (typeof InputEvent === "function") {
        target.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType,
            data,
          }),
        );
      } else {
        target.dispatchEvent(
          new Event("input", { bubbles: true, composed: true }),
        );
      }
    };

    const shouldClear = rawParams.clear !== false;
    if (shouldClear) {
      fireBeforeInput(el, "deleteContentBackward", null);
      setNativeValue(el, "");
      fireInputEvent(el, "deleteContentBackward", null);
      await sleepMs(Math.round(randBetween(20, 50)));
    }

    const minDelay =
      typeof rawParams.charDelayMinMs === "number"
        ? Math.max(0, rawParams.charDelayMinMs)
        : 15;
    const maxDelay =
      typeof rawParams.charDelayMaxMs === "number"
        ? Math.max(minDelay, rawParams.charDelayMaxMs)
        : Math.max(minDelay, 55);

    const basePrefix = shouldClear ? "" : getCurrentValue(el);
    if (!fastMode && value.length <= 64 && maxDelay > 0) {
      let current = basePrefix;
      for (const ch of value) {
        const code = keyCodeForChar(ch);
        el.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: ch,
            ...(code && { code }),
            bubbles: true,
            cancelable: true,
          }),
        );
        fireBeforeInput(el, "insertText", ch);
        current += ch;
        setNativeValue(el, current);
        fireInputEvent(el, "insertText", ch);
        el.dispatchEvent(
          new KeyboardEvent("keyup", {
            key: ch,
            ...(code && { code }),
            bubbles: true,
            cancelable: true,
          }),
        );
        await sleepMs(Math.round(randBetween(minDelay, maxDelay)));
      }
    } else {
      fireBeforeInput(el, "insertText", value);
      setNativeValue(el, basePrefix + value);
      fireInputEvent(el, "insertText", value);
    }

    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));

    if (rawParams.submit) {
      await sleepMs(Math.round(randBetween(60, 140)));
      const enterInit: KeyboardEventInit = {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      };
      const notPrevented = el.dispatchEvent(
        new KeyboardEvent("keydown", enterInit),
      );
      el.dispatchEvent(new KeyboardEvent("keypress", enterInit));
      el.dispatchEvent(new KeyboardEvent("keyup", enterInit));
      if (
        notPrevented &&
        (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
        el.form
      ) {
        el.form.requestSubmit?.();
      }
    }

    return {
      ok: true,
      value: {
        ok: true,
        value: getCurrentValue(el),
        tag: el.tagName.toLowerCase(),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** CSP-immune MAIN-world same-origin fetch (`nativeInteract` action: `fetch`) */
async function interactFetchInTab(
  params: NativeFetchParams,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  try {
    if (!params.url) {
      return { ok: false, error: "nativeInteract(fetch) requires url" };
    }
    const response = await window.fetch(params.url, {
      method: params.method ?? "GET",
      headers: params.headers,
      body: params.body,
      credentials: params.credentials ?? "include",
    });
    const contentType = response.headers.get("content-type") ?? "";
    const text = await response.text();
    let body: unknown = text;
    if (params.responseType === "json") {
      try {
        body = JSON.parse(text);
      } catch (error) {
        return {
          ok: false,
          error: `Failed to parse JSON response (${response.status}): ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
    return {
      ok: true,
      value: {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
        url: response.url,
        contentType,
        body,
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Lightweight ISOLATED-world zero-reflow DOM condition check for `nativeWait` */
function checkWaitDomInTab(cond: {
  selector?: string;
  text?: string;
  goneText?: string;
}): boolean {
  const isElementVisible = (el: Element): boolean => {
    if (typeof el.hasAttribute === "function" && el.hasAttribute("hidden")) {
      return false;
    }
    if (
      typeof el.getAttribute === "function" &&
      el.getAttribute("aria-hidden") === "true"
    ) {
      return false;
    }
    if (typeof el.getBoundingClientRect === "function") {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        return false;
      }
    }
    if (
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function"
    ) {
      const style = window.getComputedStyle(el);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.opacity === "0"
      ) {
        return false;
      }
    }
    return true;
  };

  if (cond.selector !== undefined) {
    if (typeof document.querySelectorAll === "function") {
      const matches = Array.from(document.querySelectorAll(cond.selector));
      if (!matches.some(isElementVisible)) {
        return false;
      }
    } else {
      const matched = document.querySelector(cond.selector);
      if (!matched || !isElementVisible(matched)) {
        return false;
      }
    }
  }
  if (cond.text !== undefined || cond.goneText !== undefined) {
    const root = document.body ?? document.documentElement;
    // Use `textContent` + `getComputedStyle` instead of `innerText` to avoid triggering Forced Synchronous Layout on every poll
    const rawText = root?.textContent ?? "";
    const hasDocumentText = (needle: string): boolean => {
      if (!needle) {
        return true;
      }
      if (!rawText.includes(needle)) {
        return false;
      }
      if (!root || typeof document.createTreeWalker !== "function") {
        return true;
      }
      const skipTags = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE"]);
      const isSkippedAncestor = (node: Node | null): boolean => {
        let cur: Node | null = node;
        while (cur && cur !== root) {
          if (cur.nodeType === 1) {
            const el = cur as Element;
            if (
              skipTags.has(el.tagName) ||
              (typeof el.hasAttribute === "function" &&
                el.hasAttribute("hidden")) ||
              (typeof el.getAttribute === "function" &&
                el.getAttribute("aria-hidden") === "true")
            ) {
              return true;
            }
            if (
              typeof window !== "undefined" &&
              typeof window.getComputedStyle === "function"
            ) {
              const style = window.getComputedStyle(el);
              if (
                style.display === "none" ||
                style.visibility === "hidden" ||
                style.opacity === "0"
              ) {
                return true;
              }
            }
          }
          cur = cur.parentNode;
        }
        return false;
      };
      // `4` === NodeFilter.SHOW_TEXT (literal avoids relying on global NodeFilter in minimal stubs)
      const walker = document.createTreeWalker(root, 4);
      let combined = "";
      let current = walker.nextNode();
      while (current) {
        const value = current.nodeValue;
        if (value && !isSkippedAncestor(current.parentNode)) {
          if (value.includes(needle)) {
            return true;
          }
          combined += value;
          if (combined.includes(needle)) {
            return true;
          }
        }
        current = walker.nextNode();
      }
      return false;
    };
    if (cond.text !== undefined && !hasDocumentText(cond.text)) {
      return false;
    }
    if (cond.goneText !== undefined && hasDocumentText(cond.goneText)) {
      return false;
    }
  }
  return true;
}

/**
 * Self-contained ISOLATED-world `MutationObserver` DOM-quiet probe (zero `window.__browsermcp_*` globals).
 * - Observes structural/text mutations (`childList`, `subtree`, `characterData`) without `attributes: true` so CSS animations/hover/loading spinners cannot trigger callback storms.
 * - Throttles subscriber notifications and passes live state directly without dispatching redundant `CustomEvent`s.
 * - Enforces both an idle cleanup timer (30s) and an absolute hard-lifetime self-destruct timer (120s) plus `pagehide` teardown so observers never leak after unexpected detaches.
 * - Immediately returns `{ epoch, hidden: true, settled: false }` when `document.hidden === true` so background tabs never block on Chrome's 1Hz+ throttled timers.
 */
async function probeDomQuietInTab(
  ctrlEvent: string,
  quietMs: number,
  selector: string | null,
  maxWaitMs: number,
): Promise<NativeDomQuietState> {
  type LiveSnapshot = {
    epoch: number;
    lastMutationAt: number;
  };
  type ProbeController = {
    updateSelector: (sel: string | null) => void;
    getSnapshot: () => LiveSnapshot;
    subscribe: (cb: (snap: LiveSnapshot) => void) => () => void;
  };

  // Store controller on ISOLATED-world `globalThis` via randomized Symbol key (100% invisible to MAIN world and dispatches zero DOM events on shared `window`)
  const slotKey = Symbol.for(ctrlEvent);
  const isolatedStore = globalThis as unknown as Record<
    symbol,
    ProbeController | undefined
  >;

  let controller = isolatedStore[slotKey];
  if (!controller) {
    let epoch = 0;
    let lastMutationAt = performance.now();
    let currentSelector = selector;
    let cleanedUp = false;
    const subscribers = new Set<(snap: LiveSnapshot) => void>();
    const IDLE_CLEANUP_MS = 30_000;
    const HARD_LIFETIME_MS = 120_000;
    const OBSERVER_THROTTLE_MS = 50;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let notifyTimer: ReturnType<typeof setTimeout> | undefined;
    let lastNotifiedAt = 0;

    const getTarget = (sel: string | null): Node =>
      (sel ? document.querySelector(sel) : null) ??
      document.documentElement ??
      document;

    const flushNotify = () => {
      notifyTimer = undefined;
      if (cleanedUp || subscribers.size === 0) {
        return;
      }
      lastNotifiedAt = performance.now();
      const snap: LiveSnapshot = { epoch, lastMutationAt };
      for (const cb of subscribers) {
        cb(snap);
      }
    };

    const observer = new MutationObserver(() => {
      if (cleanedUp) {
        return;
      }
      epoch += 1;
      lastMutationAt = performance.now();
      if (subscribers.size === 0) {
        return;
      }
      const sinceLast = lastMutationAt - lastNotifiedAt;
      if (sinceLast >= OBSERVER_THROTTLE_MS) {
        clearTimeout(notifyTimer);
        flushNotify();
      } else if (notifyTimer === undefined) {
        notifyTimer = setTimeout(
          flushNotify,
          Math.max(0, OBSERVER_THROTTLE_MS - sinceLast),
        );
      }
    });

    const observeTarget = (sel: string | null) => {
      observer.disconnect();
      const target = getTarget(sel);
      if (target) {
        // Deliberately omit `attributes: true` to prevent high-frequency style/class animations from flooding the main thread
        observer.observe(target, {
          childList: true,
          subtree: true,
          characterData: true,
        });
      }
    };

    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      clearTimeout(notifyTimer);
      observer.disconnect();
      subscribers.clear();
      if (isolatedStore[slotKey] === controller) {
        delete isolatedStore[slotKey];
      }
      window.removeEventListener("pagehide", cleanup);
    };

    const bumpIdleTimer = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(cleanup, IDLE_CLEANUP_MS);
    };

    controller = {
      updateSelector: (sel: string | null) => {
        if (cleanedUp) {
          return;
        }
        if (sel !== currentSelector) {
          currentSelector = sel;
          observeTarget(currentSelector);
        }
        bumpIdleTimer();
      },
      getSnapshot: () => {
        bumpIdleTimer();
        return { epoch, lastMutationAt };
      },
      subscribe: (cb: (snap: LiveSnapshot) => void) => {
        subscribers.add(cb);
        return () => subscribers.delete(cb);
      },
    };

    isolatedStore[slotKey] = controller;
    observeTarget(currentSelector);
    bumpIdleTimer();
    const hardTimer = setTimeout(cleanup, HARD_LIFETIME_MS);
    window.addEventListener("pagehide", cleanup, { once: true });
  } else {
    controller.updateSelector(selector);
  }

  const readLatest = (): LiveSnapshot => controller!.getSnapshot();
  const initialSnap = readLatest();

  if (document.hidden) {
    return { epoch: initialSnap.epoch, hidden: true, settled: false };
  }

  const effectiveQuietMs = Math.max(0, quietMs);
  const initialQuietFor = Math.max(
    0,
    Math.round(performance.now() - initialSnap.lastMutationAt),
  );
  if (effectiveQuietMs === 0 || initialQuietFor >= effectiveQuietMs) {
    return {
      epoch: initialSnap.epoch,
      hidden: false,
      quietForMs: initialQuietFor,
      settled: true,
    };
  }

  const boundedWaitMs = Math.max(
    effectiveQuietMs,
    Math.min(maxWaitMs, Math.max(effectiveQuietMs + 1_000, 2_000)),
  );

  return new Promise<NativeDomQuietState>((resolve) => {
    let settled = false;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanups: Array<() => void> = [];

    const finish = (result: NativeDomQuietState) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(quietTimer);
      for (const cleanup of cleanups) {
        cleanup();
      }
      resolve(result);
    };

    const onVisibility = () => {
      if (document.hidden) {
        const latest = readLatest();
        finish({ epoch: latest.epoch, hidden: true, settled: false });
      }
    };

    const armQuietTimer = (hint?: LiveSnapshot) => {
      clearTimeout(quietTimer);
      const latest = hint ?? readLatest();
      const elapsed = performance.now() - latest.lastMutationAt;
      const wait = Math.max(0, effectiveQuietMs - elapsed);
      quietTimer = setTimeout(() => {
        const nowState = readLatest();
        if (document.hidden) {
          finish({ epoch: nowState.epoch, hidden: true, settled: false });
          return;
        }
        const quietForMs = Math.max(
          0,
          Math.round(performance.now() - nowState.lastMutationAt),
        );
        if (quietForMs >= effectiveQuietMs) {
          finish({
            epoch: nowState.epoch,
            hidden: false,
            quietForMs,
            settled: true,
          });
        } else {
          armQuietTimer(nowState);
        }
      }, wait);
    };

    document.addEventListener("visibilitychange", onVisibility);
    cleanups.push(() =>
      document.removeEventListener("visibilitychange", onVisibility),
    );
    const unsubscribe = controller!.subscribe((snap) => {
      if (!settled) {
        armQuietTimer(snap);
      }
    });
    cleanups.push(unsubscribe);
    const capTimer = setTimeout(() => {
      const latest = readLatest();
      const quietForMs = Math.max(
        0,
        Math.round(performance.now() - latest.lastMutationAt),
      );
      finish({
        epoch: latest.epoch,
        hidden: Boolean(document.hidden),
        quietForMs,
        settled: !document.hidden && quietForMs >= effectiveQuietMs,
      });
    }, boundedWaitMs);
    cleanups.push(() => clearTimeout(capTimer));
    armQuietTimer(initialSnap);
  });
}

/**
 * ISOLATED-world passive network capture bridge:
 * listens for same-window postMessage frames tagged with per-tab random `dataChannel`
 * and forwards them to the background Service Worker via `chrome.runtime.sendMessage`.
 * Uses an ISOLATED-world private Symbol slot on `window` for idempotent re-config / disarm (zero shared DOM `CustomEvent` dispatched).
 */
function installIsolatedNetBridgeInTab(
  ctrlEvent: string,
  dataChannel: string,
  runtimeMsgType: string,
  sessionToken: string,
  disarm: boolean,
): void {
  type BridgeController = {
    update: (nextChannel: string, nextToken: string) => void;
    teardown: () => void;
  };
  const slotKey = Symbol.for(ctrlEvent);
  const isolatedStore = globalThis as unknown as Record<
    symbol,
    BridgeController | undefined
  >;
  const existing = isolatedStore[slotKey];
  if (existing) {
    if (disarm) {
      existing.teardown();
    } else {
      existing.update(dataChannel, sessionToken);
    }
    return;
  }
  if (disarm) {
    return;
  }

  let activeDataChannel = dataChannel;
  let activeToken = sessionToken;
  let tornDown = false;

  const teardown = () => {
    if (tornDown) {
      return;
    }
    tornDown = true;
    window.removeEventListener("message", onMessage);
    if (isolatedStore[slotKey] === controller) {
      delete isolatedStore[slotKey];
    }
  };

  const onMessage = (event: MessageEvent) => {
    if (tornDown || event.source !== window) {
      return;
    }
    const payload = event.data;
    if (
      typeof payload !== "object" ||
      payload === null ||
      !(activeDataChannel in payload)
    ) {
      return;
    }
    const entry = (payload as Record<string, unknown>)[activeDataChannel];
    try {
      const rt = (
        globalThis as unknown as {
          chrome?: {
            runtime?: {
              sendMessage?: (msg: unknown) => Promise<unknown> | void;
            };
          };
        }
      ).chrome?.runtime;
      const result = rt?.sendMessage?.({
        type: runtimeMsgType,
        token: activeToken,
        entry,
      });
      if (result && typeof (result as Promise<unknown>).catch === "function") {
        (result as Promise<unknown>).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (/Extension context invalidated/i.test(msg)) {
            teardown();
          }
        });
      }
    } catch (err) {
      // Extension context may have reloaded; self-clean to avoid lingering listeners
      const msg = err instanceof Error ? err.message : String(err);
      if (/Extension context invalidated/i.test(msg)) {
        teardown();
      }
    }
  };

  const controller: BridgeController = {
    update: (nextChannel: string, nextToken: string) => {
      activeDataChannel = nextChannel;
      activeToken = nextToken;
    },
    teardown,
  };
  isolatedStore[slotKey] = controller;
  window.addEventListener("message", onMessage);
}

/**
 * MAIN-world passive read-only fetch + XMLHttpRequest observer:
 * - Zero `window.__browsermcp*` globals or DOM mutations
 * - Uses `Proxy` + closure-private `WeakMap` (no own properties added to `window` or `xhr`)
 * - Strictly read-only: skips SSE/streaming/binary/oversized responses without calling `res.clone()`,
 *   and reads normal responses via bounded `ReadableStream.getReader()` + immediate `cancel()`
 * - Pre-compiles URL matchers on arm/update and enforces strict UTF-8 byte truncation before `postMessage`
 * - Safe against secondary wrappers (e.g. uBlock Origin scriptlets) and non-writable properties on install/disarm
 */
function installMainNetObserverInTab(
  ctrlEvent: string,
  dataChannel: string,
  urlPatterns: string[],
  maxBodyBytes: number,
  disarm: boolean,
): void {
  const probe = {
    handled: false,
    disarm,
    dataChannel,
    urlPatterns,
    maxBodyBytes,
  };
  window.dispatchEvent(new CustomEvent(ctrlEvent, { detail: probe }));
  if (probe.handled || disarm) {
    return;
  }

  type CompiledMatcher =
    | { kind: "all" }
    | { kind: "regex"; re: RegExp }
    | { kind: "substr"; needle: string };

  const STREAM_READ_TIMEOUT_MS = 8_000;
  const MAX_CONTENT_LENGTH_BYTES = 20 * 1024 * 1024;
  const SKIP_CONTENT_TYPES = [
    "text/event-stream",
    "application/x-ndjson",
    "application/stream+json",
    "multipart/x-mixed-replace",
    "application/octet-stream",
    "application/pdf",
    "application/zip",
    "application/wasm",
    "video/",
    "audio/",
    "image/",
    "font/",
  ];

  const utf8Encoder = new TextEncoder();
  const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
  const activeReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();

  const compileMatchers = (patterns: string[]): CompiledMatcher[] => {
    if (patterns.length === 0) {
      return [{ kind: "all" }];
    }
    const result: CompiledMatcher[] = [];
    for (const raw of patterns) {
      const p = raw.trim();
      if (!p || p === "*") {
        return [{ kind: "all" }];
      }
      if (p.length > 2 && p.startsWith("/") && p.endsWith("/")) {
        try {
          result.push({ kind: "regex", re: new RegExp(p.slice(1, -1), "i") });
        } catch {
          result.push({ kind: "substr", needle: p });
        }
      } else if (p.includes("*")) {
        try {
          const re = new RegExp(
            p
              .split("*")
              .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
              .join(".*"),
            "i",
          );
          result.push({ kind: "regex", re });
        } catch {
          result.push({ kind: "substr", needle: p });
        }
      } else {
        result.push({ kind: "substr", needle: p });
      }
    }
    return result;
  };

  let disarmed = false;
  let activeChannel = dataChannel;
  let compiledMatchers = compileMatchers(urlPatterns);
  let activeMaxBytes = maxBodyBytes > 0 ? maxBodyBytes : 512 * 1024;

  const matches = (url: string): boolean => {
    for (const matcher of compiledMatchers) {
      if (matcher.kind === "all") {
        return true;
      }
      if (matcher.kind === "regex") {
        if (matcher.re.test(url)) {
          return true;
        }
      } else if (url.includes(matcher.needle)) {
        return true;
      }
    }
    return false;
  };

  const isSkippedContentType = (rawContentType: string): boolean => {
    const ct = rawContentType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
    if (!ct) {
      return false;
    }
    for (const entry of SKIP_CONTENT_TYPES) {
      if (entry.endsWith("/") ? ct.startsWith(entry) : ct === entry) {
        return true;
      }
    }
    return false;
  };

  const shouldSkipFetchResponse = (res: Response): boolean => {
    if (res.type === "opaque" || res.type === "opaqueredirect") {
      return true;
    }
    const contentType = res.headers?.get?.("content-type") ?? "";
    if (isSkippedContentType(contentType)) {
      return true;
    }
    const contentLengthRaw = res.headers?.get?.("content-length");
    if (contentLengthRaw) {
      const contentLength = Number(contentLengthRaw);
      const maxAllowed = Math.max(MAX_CONTENT_LENGTH_BYTES, activeMaxBytes * 8);
      if (Number.isFinite(contentLength) && contentLength > maxAllowed) {
        return true;
      }
    }
    return false;
  };

  const utf8SafeSliceEnd = (bytes: Uint8Array, limit: number): number => {
    if (bytes.byteLength <= limit) {
      return bytes.byteLength;
    }
    let end = limit;
    while (end > 0 && (bytes[end - 1]! & 0xc0) === 0x80) {
      end -= 1;
    }
    if (end === 0) {
      return 0;
    }
    const lead = bytes[end - 1]!;
    const charLen =
      (lead & 0x80) === 0
        ? 1
        : (lead & 0xe0) === 0xc0
          ? 2
          : (lead & 0xf0) === 0xe0
            ? 3
            : (lead & 0xf8) === 0xf0
              ? 4
              : 1;
    return end - 1 + charLen > limit ? end - 1 : limit;
  };

  const truncateUtf8Text = (
    rawBody: string,
    maxBytes: number,
    alreadyTruncated: boolean,
  ): { body: string; truncated: boolean } => {
    if (!rawBody || rawBody.length * 3 <= maxBytes) {
      return { body: rawBody, truncated: alreadyTruncated };
    }
    // Every UTF-16 code unit encodes to >= 1 UTF-8 byte, so slicing to `maxBytes` code units is a safe upper bound
    const preSliced = rawBody.length > maxBytes;
    const candidate = preSliced ? rawBody.slice(0, maxBytes) : rawBody;
    const encoded = utf8Encoder.encode(candidate);
    if (!preSliced && encoded.byteLength <= maxBytes) {
      return { body: rawBody, truncated: alreadyTruncated };
    }
    const safeEnd = utf8SafeSliceEnd(encoded, maxBytes);
    return {
      body: utf8Decoder.decode(encoded.subarray(0, safeEnd)),
      truncated: true,
    };
  };

  const readBoundedStream = async (
    reader: ReadableStreamDefaultReader<Uint8Array>,
    byteLimit: number,
  ): Promise<{ body: string; truncated: boolean } | null> => {
    activeReaders.add(reader);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void reader.cancel().catch(() => {});
    }, STREAM_READ_TIMEOUT_MS);
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let truncated = false;
    try {
      for (;;) {
        if (disarmed || timedOut) {
          void reader.cancel().catch(() => {});
          break;
        }
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value || value.byteLength === 0) {
          continue;
        }
        const remaining = byteLimit - totalBytes;
        if (value.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(value.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          void reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    } catch {
      // Stream aborted or errored; emit whatever partial data was captured unless disarmed
    } finally {
      clearTimeout(timer);
      activeReaders.delete(reader);
      try {
        reader.releaseLock();
      } catch {
        // Reader may already be released/canceled
      }
    }
    if (disarmed) {
      return null;
    }
    if (timedOut) {
      truncated = true;
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const safeEnd = truncated
      ? utf8SafeSliceEnd(merged, byteLimit)
      : totalBytes;
    return {
      body: utf8Decoder.decode(merged.subarray(0, safeEnd)),
      truncated,
    };
  };

  const resolveUrl = (input: string): string => {
    try {
      return new URL(input, window.location.href).href;
    } catch {
      return input;
    }
  };

  const emit = (
    url: string,
    method: string,
    status: number,
    contentType: string,
    rawBody: string,
    alreadyTruncated = false,
  ) => {
    if (disarmed) {
      return;
    }
    try {
      const { body, truncated } = truncateUtf8Text(
        rawBody,
        activeMaxBytes,
        alreadyTruncated,
      );
      const targetOrigin =
        window.location.origin && window.location.origin !== "null"
          ? window.location.origin
          : "*";
      window.postMessage(
        {
          [activeChannel]: {
            url,
            method: (method || "GET").toUpperCase(),
            status,
            contentType: contentType || "",
            body,
            truncated,
            timestamp: Date.now(),
          },
        },
        targetOrigin,
      );
    } catch {
      // Never interfere with page execution
    }
  };

  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSend = XMLHttpRequest.prototype.send;
  const xhrMeta = new WeakMap<
    XMLHttpRequest,
    { method: string; url: string }
  >();

  const fetchProxy = new Proxy(origFetch, {
    apply(target, thisArg, argArray) {
      if (disarmed) {
        return Reflect.apply(target, thisArg ?? window, argArray);
      }
      let reqUrl = "";
      let reqMethod = "GET";
      try {
        const input = argArray[0];
        const init = argArray[1] as RequestInit | undefined;
        if (typeof input === "string") {
          reqUrl = resolveUrl(input);
        } else if (input instanceof URL) {
          reqUrl = input.href;
        } else if (input && typeof input === "object" && "url" in input) {
          reqUrl = resolveUrl(String((input as Request).url));
          if (
            "method" in input &&
            typeof (input as Request).method === "string"
          ) {
            reqMethod = (input as Request).method;
          }
        }
        if (init?.method) {
          reqMethod = String(init.method);
        }
      } catch {
        // Keep defaults
      }

      const promise = Reflect.apply(
        target,
        thisArg ?? window,
        argArray,
      ) as Promise<Response>;

      if (reqUrl && matches(reqUrl)) {
        promise.then(
          (res) => {
            if (disarmed || !res || shouldSkipFetchResponse(res)) {
              return;
            }
            try {
              const finalUrl = res.url || reqUrl;
              const status = res.status;
              const contentType = res.headers?.get?.("content-type") ?? "";
              if (status === 204 || status === 304) {
                emit(finalUrl, reqMethod, status, contentType, "", false);
                return;
              }
              const cloned = res.clone();
              const stream = cloned.body;
              if (stream && typeof stream.getReader === "function") {
                void readBoundedStream(stream.getReader(), activeMaxBytes).then(
                  (captured) => {
                    if (captured && !disarmed) {
                      emit(
                        finalUrl,
                        reqMethod,
                        status,
                        contentType,
                        captured.body,
                        captured.truncated,
                      );
                    }
                  },
                  () => {
                    if (!disarmed) {
                      emit(finalUrl, reqMethod, status, contentType, "", false);
                    }
                  },
                );
              } else {
                cloned.text().then(
                  (text) => {
                    if (!disarmed) {
                      emit(
                        finalUrl,
                        reqMethod,
                        status,
                        contentType,
                        text,
                        false,
                      );
                    }
                  },
                  () => {
                    if (!disarmed) {
                      emit(finalUrl, reqMethod, status, contentType, "", false);
                    }
                  },
                );
              }
            } catch {
              // Opaque/uncloneable response; ignore silently
            }
          },
          () => {},
        );
      }

      return promise;
    },
  });

  const xhrOpenProxy = new Proxy(origXhrOpen, {
    apply(target, thisArg, argArray) {
      if (disarmed) {
        return Reflect.apply(target, thisArg, argArray);
      }
      try {
        if (thisArg instanceof XMLHttpRequest) {
          xhrMeta.set(thisArg, {
            method: String(argArray[0] ?? "GET"),
            url: resolveUrl(String(argArray[1] ?? "")),
          });
        }
      } catch {
        // Ignore
      }
      return Reflect.apply(target, thisArg, argArray);
    },
  });

  const xhrSendProxy = new Proxy(origXhrSend, {
    apply(target, thisArg, argArray) {
      if (disarmed) {
        return Reflect.apply(target, thisArg, argArray);
      }
      try {
        if (thisArg instanceof XMLHttpRequest) {
          const meta = xhrMeta.get(thisArg);
          if (meta && matches(meta.url)) {
            thisArg.addEventListener(
              "loadend",
              () => {
                if (disarmed) {
                  return;
                }
                try {
                  const finalUrl = thisArg.responseURL || meta.url;
                  if (!matches(finalUrl)) {
                    return;
                  }
                  const contentType =
                    thisArg.getResponseHeader("content-type") ?? "";
                  if (isSkippedContentType(contentType)) {
                    return;
                  }
                  let body = "";
                  if (
                    thisArg.responseType === "" ||
                    thisArg.responseType === "text"
                  ) {
                    body = thisArg.responseText ?? "";
                  } else if (
                    thisArg.responseType === "json" &&
                    thisArg.response !== undefined
                  ) {
                    body = JSON.stringify(thisArg.response);
                  }
                  emit(
                    finalUrl,
                    meta.method,
                    thisArg.status,
                    contentType,
                    body,
                    false,
                  );
                } catch {
                  // Ignore read failures on aborted/binary XHRs
                }
              },
              { once: true },
            );
          }
        }
      } catch {
        // Ignore
      }
      return Reflect.apply(target, thisArg, argArray);
    },
  });

  try {
    window.fetch = fetchProxy;
  } catch {
    // Property may be non-writable (e.g. hardened by uBlock Origin scriptlet)
  }
  try {
    XMLHttpRequest.prototype.open = xhrOpenProxy;
  } catch {
    // Ignore non-writable prototype method
  }
  try {
    XMLHttpRequest.prototype.send = xhrSendProxy;
  } catch {
    // Ignore non-writable prototype method
  }

  const onControl = (event: Event) => {
    const detail = (event as CustomEvent).detail as
      | {
          handled: boolean;
          disarm: boolean;
          dataChannel: string;
          urlPatterns: string[];
          maxBodyBytes: number;
        }
      | undefined;
    if (!detail) {
      return;
    }
    detail.handled = true;
    if (detail.disarm) {
      disarmed = true;
      compiledMatchers = [];
      for (const reader of activeReaders) {
        void reader.cancel().catch(() => {});
      }
      activeReaders.clear();
      try {
        if (window.fetch === fetchProxy) {
          window.fetch = origFetch;
        }
      } catch {
        // Keep wrapper chain intact if another extension made fetch non-writable
      }
      try {
        if (XMLHttpRequest.prototype.open === xhrOpenProxy) {
          XMLHttpRequest.prototype.open = origXhrOpen;
        }
      } catch {
        // Ignore
      }
      try {
        if (XMLHttpRequest.prototype.send === xhrSendProxy) {
          XMLHttpRequest.prototype.send = origXhrSend;
        }
      } catch {
        // Ignore
      }
      window.removeEventListener(ctrlEvent, onControl);
      return;
    }
    activeChannel = detail.dataChannel;
    compiledMatchers = compileMatchers(detail.urlPatterns);
    activeMaxBytes = detail.maxBodyBytes > 0 ? detail.maxBodyBytes : 512 * 1024;
  };

  window.addEventListener(ctrlEvent, onControl);
}

// ============================================================================
// Internal Helpers
// ============================================================================

function toNativeTabInfo(
  tab: Browser.tabs.Tab,
  groups: {
    tabSessions: Record<number, string>;
    tabOrigins: Record<number, "ai" | "user">;
  },
): NativeTabInfo {
  const id = tab.id!;
  const sessionId = groups.tabSessions[id];
  const tabLifecycle = tab as Browser.tabs.Tab & { frozen?: boolean };
  return {
    id,
    windowId: tab.windowId,
    url: getTabUrl(tab),
    title: tab.title ?? "",
    active: Boolean(tab.active),
    status: tab.status ?? "complete",
    groupId: tab.groupId ?? -1,
    origin: groups.tabOrigins[id] ?? "user",
    ...(sessionId !== undefined && { sessionId }),
    ...(typeof tab.discarded === "boolean" && { discarded: tab.discarded }),
    ...(typeof tabLifecycle.frozen === "boolean" && {
      frozen: tabLifecycle.frozen,
    }),
    ...(typeof tab.autoDiscardable === "boolean" && {
      autoDiscardable: tab.autoDiscardable,
    }),
  };
}

function normalizeDomQuietConfig(
  domQuiet: number | NativeDomQuietConfig | undefined,
): NativeDomQuietConfig | null {
  if (domQuiet === undefined) {
    return null;
  }
  if (typeof domQuiet === "number") {
    return {
      quietMs: Number.isFinite(domQuiet)
        ? Math.max(0, Math.floor(domQuiet))
        : 0,
    };
  }
  return {
    quietMs: Number.isFinite(domQuiet.quietMs)
      ? Math.max(0, Math.floor(domQuiet.quietMs))
      : 0,
    ...(domQuiet.selector !== undefined && { selector: domQuiet.selector }),
    ...(domQuiet.sinceEpoch !== undefined && {
      sinceEpoch: domQuiet.sinceEpoch,
    }),
  };
}

function parseImageDataUrl(
  dataUrl: string,
  fallbackFormat: NativeCaptureFormat,
): { data: string; mimeType: "image/png" | "image/jpeg" } | null {
  if (typeof dataUrl !== "string") {
    return null;
  }
  const match = /^data:(image\/(?:png|jpeg));base64,(.+)$/i.exec(dataUrl);
  if (!match) {
    return null;
  }
  const mime = match[1].toLowerCase();
  const mimeType: "image/png" | "image/jpeg" =
    mime === "image/jpeg" || (mime !== "image/png" && fallbackFormat === "jpeg")
      ? "image/jpeg"
      : "image/png";
  return { data: match[2], mimeType };
}

/** Zero-dependency header parser for PNG (IHDR) and JPEG (SOF) physical pixel dimensions */
function readImageDimensions(
  base64: string,
  mimeType: "image/png" | "image/jpeg",
): { width: number; height: number } | undefined {
  try {
    const raw = atob(base64.slice(0, mimeType === "image/png" ? 64 : 65536));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) {
      bytes[i] = raw.charCodeAt(i);
    }
    if (mimeType === "image/png") {
      // PNG signature (8 bytes) + IHDR length/type (8 bytes) + width (4) + height (4)
      if (
        bytes.length >= 24 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47
      ) {
        const view = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        );
        const width = view.getUint32(16, false);
        const height = view.getUint32(20, false);
        if (width > 0 && height > 0) {
          return { width, height };
        }
      }
      return undefined;
    }
    // JPEG SOF0..SOF3 markers
    if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 <= bytes.length) {
        if (bytes[offset] !== 0xff) {
          break;
        }
        const marker = bytes[offset + 1];
        if (marker === 0xd9 || marker === 0xda) {
          break;
        }
        const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
          const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
          if (width > 0 && height > 0) {
            return { width, height };
          }
          break;
        }
        if (length < 2) {
          break;
        }
        offset += 2 + length;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function normalizeNetConfig(
  config: NativeNetCaptureConfig,
): ArmedNetTab["config"] {
  const urlPatterns = Array.isArray(config.urlPatterns)
    ? config.urlPatterns.filter((p): p is string => typeof p === "string")
    : [];
  const maxEntries =
    typeof config.maxEntries === "number" && Number.isFinite(config.maxEntries)
      ? Math.max(1, Math.min(MAX_NET_ENTRIES, Math.floor(config.maxEntries)))
      : DEFAULT_MAX_NET_ENTRIES;
  const maxBodyBytes =
    typeof config.maxBodyBytes === "number" &&
    Number.isFinite(config.maxBodyBytes)
      ? Math.max(
          1024,
          Math.min(MAX_BODY_BYTES, Math.floor(config.maxBodyBytes)),
        )
      : DEFAULT_MAX_BODY_BYTES;
  return { urlPatterns, maxEntries, maxBodyBytes };
}

function clampTimeout(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.max(100, Math.min(MAX_TIMEOUT_MS, Math.floor(value)));
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function utf8SafeSliceEnd(bytes: Uint8Array, limit: number): number {
  if (bytes.byteLength <= limit) {
    return bytes.byteLength;
  }
  let end = limit;
  while (end > 0 && (bytes[end - 1]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end === 0) {
    return 0;
  }
  const lead = bytes[end - 1]!;
  const charLen =
    (lead & 0x80) === 0
      ? 1
      : (lead & 0xe0) === 0xc0
        ? 2
        : (lead & 0xf0) === 0xe0
          ? 3
          : (lead & 0xf8) === 0xf0
            ? 4
            : 1;
  return end - 1 + charLen > limit ? end - 1 : limit;
}

function truncateUtf8(
  text: string,
  maxBytes: number,
  alreadyTruncated: boolean,
): { text: string; truncated: boolean } {
  if (text.length * 3 <= maxBytes) {
    return { text, truncated: alreadyTruncated };
  }
  const preSliced = text.length > maxBytes;
  const candidate = preSliced ? text.slice(0, maxBytes) : text;
  const bytes = sharedUtf8Encoder.encode(candidate);
  if (!preSliced && bytes.byteLength <= maxBytes) {
    return { text, truncated: alreadyTruncated };
  }
  const safeEnd = utf8SafeSliceEnd(bytes, maxBytes);
  return {
    text: sharedUtf8Decoder.decode(bytes.subarray(0, safeEnd)),
    truncated: true,
  };
}

function urlsMatchRoughly(actual: string, target: string): boolean {
  if (actual === target) {
    return true;
  }
  try {
    return new URL(actual).href === new URL(target).href;
  } catch {
    return false;
  }
}

function isSameDocumentHashNavigation(
  previousUrl: string,
  targetUrl: string,
): boolean {
  try {
    const prev = new URL(previousUrl);
    const next = new URL(targetUrl);
    return (
      prev.origin === next.origin &&
      prev.pathname === next.pathname &&
      prev.search === next.search &&
      next.hash !== "" &&
      prev.hash !== next.hash
    );
  } catch {
    return false;
  }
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

function abortReasonToError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  return createStructuredError(
    typeof reason === "string" && reason ? reason : "Request cancelled",
    { errorCode: "CANCELLED", retryable: false },
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(abortReasonToError(signal.reason));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReasonToError(signal.reason));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return withSafeTimeout(promise, ms, message);
}
