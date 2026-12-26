/**
 * Wire protocol frames, state structures, and request/event contracts between the extension and the Browser MCP daemon.
 */
import type { Protocol } from "devtools-protocol/types/protocol";

import {
  type BG_PROTECT_CAPABILITY,
  type CANCEL_CAPABILITY,
  type DEFAULT_INSTANCE_CAPABILITY,
  type DIAGNOSTICS_CAPABILITY,
  type NATIVE_CAPTURE_CAPABILITY,
  type NATIVE_TAB_OPS_CAPABILITY,
  RELAY_MAX_MESSAGE_BYTES,
  type RELAY_PRODUCT,
  type STRUCTURED_ERRORS_CAPABILITY,
  type WINDOW_OPS_CAPABILITY,
} from "./constants.ts";

/** `GET /browsermcp/status`, served with CORS for `chrome-extension://` origins */
export type RelayStatus = {
  product: typeof RELAY_PRODUCT;
  /** The daemon's version (`@browsermcp/mcp`'s package version) */
  version: string;
  /** The newest protocol version the daemon speaks */
  protocol: number;
  /** The oldest protocol version the daemon still accepts */
  minProtocol: number;
  pid: number;
};

/** Capabilities either side may announce in `hello` / `welcome`. Unknown ones are ignored */
export type RelayCapability =
  /** The extension moves popup windows that pages open into a normal window, so the debugger can attach */
  | "popupWindows"
  /** The extension reports tabs that pages open (`tabOpened`) */
  | "tabOpened"
  /** The extension manages tab groups per task session */
  | "tabGroups"
  /** The extension supports `cleanupSession` and ownership-safe cleanup */
  | "sessionCleanup"
  /** The extension supports zero-debugger native tab, scripting, interaction, and passive network capture RPCs */
  | typeof NATIVE_TAB_OPS_CAPABILITY
  /** The extension supports zero-CDP active viewport screenshot (`nativeCaptureVisibleTab`) */
  | typeof NATIVE_CAPTURE_CAPABILITY
  /** The extension exposes session ring-buffer diagnostics (`getDiagnostics`) */
  | typeof DIAGNOSTICS_CAPABILITY
  /** The extension supports background tab discard protection (`protectTab`) */
  | typeof BG_PROTECT_CAPABILITY
  /** Extension and daemon support global unique default browser instance selection and state sync */
  | typeof DEFAULT_INSTANCE_CAPABILITY
  /** Extension supports native window & tab-group management RPCs (`nativeListWindows`, `nativeCreateWindow`, etc.) */
  | typeof WINDOW_OPS_CAPABILITY
  /** Both sides support `{ type: "cancel", id }` cancellation frames for in-flight requests */
  | typeof CANCEL_CAPABILITY
  /** Extension error responses include structured `errorCode`, `retryable`, and `retryAfterMs` metadata */
  | typeof STRUCTURED_ERRORS_CAPABILITY
  | (string & {});

/** Ownership origin of a tab within a task session; only `"ai"` tabs may ever be closed on cleanup */
export type TabOrigin = "ai" | "user";

// --- Zero-debugger native extension operations (`nativeTabOps`) ---

export type NativeWaitUntil = "none" | "loading" | "complete";

export type NativeScriptWorld = "MAIN" | "ISOLATED";

export type NativeInteractAction =
  | "click"
  | "input"
  | "scroll"
  | "query"
  | "fetch";

export type NativeTabInfo = {
  id: number;
  windowId: number;
  url: string;
  title: string;
  active: boolean;
  status: string;
  groupId: number;
  origin: TabOrigin;
  sessionId?: string;
  /** Whether Chrome/Edge has discarded this tab from memory */
  discarded?: boolean;
  /** Whether Chrome/Edge has frozen this background tab (Chrome 132+) */
  frozen?: boolean;
  /** Whether Chrome Memory Saver is allowed to discard this tab (`false` when protected) */
  autoDiscardable?: boolean;
};

export type NativeCaptureFormat = "png" | "jpeg";

/** Structured reason when zero-CDP `captureVisibleTab` cannot capture and the caller should fall back to CDP */
export type NativeCaptureFallbackReason =
  | "tab-not-active"
  | "window-not-visible"
  | "rate-limited"
  | "unsupported"
  | "error";

export type NativeCaptureVisibleTabParams = {
  tabId: number;
  format?: NativeCaptureFormat;
  /** JPEG quality 0–100 (ignored for PNG) */
  quality?: number;
};

export type NativeCaptureVisibleTabResult =
  | {
      ok: true;
      /** Base64-encoded image bytes (without a `data:` URL prefix) */
      data: string;
      mimeType: "image/png" | "image/jpeg";
      /** Device pixel ratio and image dimensions when known */
      dpr?: number;
      width?: number;
      height?: number;
    }
  | {
      ok: false;
      fallbackReason: NativeCaptureFallbackReason;
      message?: string;
    };

/** Configuration for DOM-quiet probing in `nativeWait` (supports background-safe epoch polling) */
export type NativeDomQuietConfig = {
  /** Quiet window duration in milliseconds (e.g. 120–300 ms) */
  quietMs: number;
  /** Optional CSS selector subtree to observe (defaults to `document.documentElement`) */
  selector?: string;
  /** Previous mutation epoch from an earlier background probe when `document.hidden` is true */
  sinceEpoch?: number;
};

export type NativeDomQuietState = {
  /** Monotonic mutation counter observed since the probe was installed */
  epoch: number;
  /** True when `document.hidden` is true (host should sleep unthrottled and re-poll `epoch`) */
  hidden: boolean;
  /** Observed quiet duration in milliseconds when measured in-page */
  quietForMs?: number;
  /** Whether the DOM mutation quiet window was satisfied */
  settled: boolean;
};

export type ReleaseTabDebuggerParams = {
  tabId: number;
  /** Optional reason recorded in extension diagnostics (e.g. `"idle-auto-detach"`) */
  reason?: string;
};

export type ReleaseTabDebuggerResult = {
  tabId: number;
  detached: boolean;
};

export type TabWindowState =
  | "normal"
  | "minimized"
  | "maximized"
  | "fullscreen"
  | "locked-fullscreen"
  | "unknown";

export type ProtectTabParams = {
  tabId: number;
  /** Defaults to `false` (disallow automatic discard by Memory Saver) */
  autoDiscardable?: boolean;
};

export type ProtectTabResult = {
  tabId: number;
  autoDiscardable: boolean;
  discarded: boolean;
  frozen: boolean;
  active: boolean;
  windowState: TabWindowState;
};

export type DiagnosticEventLevel = "info" | "warn" | "error";

export type DiagnosticEvent = {
  ts: number;
  type: string;
  level?: DiagnosticEventLevel;
  detail?: string;
  data?: Record<string, unknown>;
};

export type ExtensionDiagnostics = {
  extensionVersion: string;
  protocolVersion: number;
  instanceId: string;
  browserId?: string;
  swStartedAt: number;
  wsConnectedAt: number | null;
  reconnectCount: number;
  lastDisconnectReason: string | null;
  attachedTabIds: number[];
  recentEvents: DiagnosticEvent[];
};

export type GetDiagnosticsParams = {
  /** Optional cap on number of recent ring-buffer events to return */
  maxEvents?: number;
};

export type NativeNetCaptureConfig = {
  urlPatterns: string[];
  maxEntries?: number;
  maxBodyBytes?: number;
  clearExisting?: boolean;
};

export type NativeCapturedNetworkEntry = {
  index: number;
  url: string;
  method: string;
  status: number;
  contentType: string;
  body: string;
  truncated: boolean;
  timestamp: number;
};

export type NativeQueryParams = {
  selector?: string;
  all?: boolean;
  attr?: string;
  includeHtml?: boolean;
  /** Return `outerHTML` instead of `innerHTML` when querying a selector */
  outerHtml?: boolean;
  /** Skip the default 50,000-character cap (bounded by a 30,000,000-character safety ceiling) */
  noTruncate?: boolean;
  maxLength?: number;
};

export type NativeQueryItem = {
  tag: string;
  text: string;
  visible: boolean;
  rect: { x: number; y: number; width: number; height: number };
  attr?: string | null;
  html?: string;
  value?: string;
  truncated?: boolean;
  totalLength?: number;
  truncatedFields?: Partial<Record<"text" | "html" | "value", number>>;
};

export type NativeQueryResult =
  | {
      url: string;
      title: string;
      readyState: string;
      text: string;
      html?: string;
      scrollTop: number;
      scrollHeight: number;
      innerWidth: number;
      innerHeight: number;
      truncated?: boolean;
      totalLength?: number;
      truncatedFields?: Partial<Record<"text" | "html" | "value", number>>;
    }
  | {
      found: boolean;
      count: number;
      items?: NativeQueryItem[];
      tag?: string;
      text?: string;
      visible?: boolean;
      rect?: { x: number; y: number; width: number; height: number };
      attr?: string | null;
      html?: string;
      value?: string;
      truncated?: boolean;
      totalLength?: number;
      truncatedFields?: Partial<Record<"text" | "html" | "value", number>>;
    };

export type NativeScrollParams = {
  selector?: string;
  direction?: "down" | "up" | "top" | "bottom";
  distance?: number;
  steps?: number;
  minStepDelayMs?: number;
  maxStepDelayMs?: number;
  toBottom?: boolean;
  maxScrolls?: number;
};

export type NativeClickParams = {
  selector?: string;
  text?: string;
  exact?: boolean;
  index?: number;
  scrollIntoView?: boolean;
  jitterPx?: number;
};

export type NativeInputParams = {
  selector: string;
  value: string;
  clear?: boolean;
  submit?: boolean;
  charDelayMinMs?: number;
  charDelayMaxMs?: number;
};

export type NativeFetchParams = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  credentials?: "omit" | "same-origin" | "include";
  responseType?: "text" | "json";
};

export const NATIVE_TAB_OPS_METHODS = [
  "nativeListTabs",
  "nativeGetTab",
  "nativeCreateTab",
  "nativeNavigateTab",
  "nativeReloadTab",
  "nativeActivateTab",
  "nativeCloseTab",
  "nativeExecuteScript",
  "nativeInteract",
  "nativeWait",
  "nativeNetArm",
  "nativeNetRead",
  "nativeNetClear",
  "nativeCaptureVisibleTab",
] as const;

export type NativeTabOpsMethod = (typeof NATIVE_TAB_OPS_METHODS)[number];

export const WINDOW_OPS_METHODS = [
  "nativeListWindows",
  "nativeCreateWindow",
  "nativeCloseWindow",
  "nativeUpdateWindow",
  "nativeListGroups",
  "nativeUpdateGroup",
] as const;

export type WindowOpsMethod = (typeof WINDOW_OPS_METHODS)[number];

/** Standard Chrome tab group colors */
export type TabGroupColor =
  | "grey"
  | "blue"
  | "red"
  | "yellow"
  | "green"
  | "pink"
  | "purple"
  | "cyan"
  | "orange";

/** Structured error codes carried by extension `response` frames when `structuredErrors` is enabled */
export type ExtensionErrorCode =
  | "TRANSIENT_CHROME_LOCK"
  | "TAB_NOT_FOUND"
  | "WINDOW_NOT_FOUND"
  | "GROUP_NOT_FOUND"
  | "USER_TAB_PROTECTED"
  | "USER_WINDOW_PROTECTED"
  | "FORBIDDEN_TAB"
  | "NOT_PAIRED"
  | "PAUSED"
  | "TIMEOUT"
  | "CANCELLED"
  | "UNSUPPORTED"
  | "INVALID_PARAMS"
  | "INTERNAL_ERROR"
  | (string & {});

/** A normal browser window reported in `ExtensionState.windows` */
export type ExposedWindow = {
  windowId: number;
  focused: boolean;
  state: TabWindowState;
  incognito: boolean;
  tabCount: number;
  /** True when the window was created by an AI task (or contains only AI-created tabs) */
  aiOwned?: boolean;
  left?: number;
  top?: number;
  width?: number;
  height?: number;
};

/** Extended window descriptor returned by native window RPCs */
export type NativeWindowInfo = ExposedWindow & {
  activeTabId?: number;
  tabIds?: number[];
};

/** A Chrome tab group reported in `ExtensionState.groups` */
export type ExposedTabGroup = {
  groupId: number;
  windowId: number;
  title: string;
  color: string;
  collapsed: boolean;
  sessionId?: string;
  tabCount?: number;
};

/** Extended tab group descriptor returned by native group RPCs */
export type NativeTabGroupInfo = ExposedTabGroup & {
  tabIds: number[];
};

/** User-configured cleanup behavior when a task session ends or is idle-reclaimed */
export type SessionCleanupAction = "close-ai-tabs" | "ungroup-only" | "keep";

export type CleanupReason = "ended" | "idle" | "manual";

export type CleanupPolicy = {
  onSessionEnd: SessionCleanupAction;
  /** Idle minutes before auto-reclaim; `null` disables automatic idle reclaim */
  idleTimeoutMinutes: number | null;
};

/** A task session's tab group descriptor (`task-1`, `task-2`, or user-specified `--session`) */
export type SessionGroupInfo = {
  /** Stable session ID, e.g. `task-1` */
  id: string;
  /** Chrome tab group title, e.g. `task-1` */
  name: string;
  /** Optional MCP/CLI client display name for metadata/UI */
  clientName?: string;
};

/** @deprecated Use `SessionGroupInfo` */
export type AppInfo = SessionGroupInfo;

// --- State the extension reports ---

/**
 * A tab agents may use: every tab except incognito ones (unless allowed), discarded, browser/extension pages, and extension stores.
 */
export type ExposedTab = {
  tabId: number;
  windowId: number;
  url: string;
  title: string;
  /** The active tab of its window */
  active: boolean;
  pinned: boolean;
  /** The task session whose group the tab belongs to (`SessionGroupInfo.id`) */
  sessionId?: string;
  /** Ownership origin for safe cleanup (`"ai"` vs `"user"`) */
  origin?: TabOrigin;
  /** Whether the debugger is attached to it */
  attached: boolean;
  /** Whether Chrome/Edge has frozen this background tab (Chrome 132+) */
  frozen?: boolean;
  /** Whether Chrome Memory Saver is allowed to discard this tab */
  autoDiscardable?: boolean;
};

export type ExtensionState = {
  tabs: ExposedTab[];
  /** Normal windows known to this browser profile (announced when `windowOps` is supported) */
  windows?: ExposedWindow[];
  /** Chrome tab groups known to this browser profile (announced when `windowOps` is supported) */
  groups?: ExposedTabGroup[];
  /** The user pressed **Stop** (or Cancel on Chrome's debugging bar) and hasn't pressed **Resume** */
  paused: boolean;
  /** `pending` until the user clicks **Allow** for this daemon's key; `tabs` is empty meanwhile */
  pairing: "paired" | "pending";
  /** The name the user gave this browser profile in settings. Only sent once paired */
  label?: string;
  /** When a normal window of this browser profile last gained focus (ms since epoch). Only sent once paired */
  lastFocusedAt?: number;
  /** Cleanup policy configured in Extension Settings. Only sent once paired */
  cleanupPolicy?: CleanupPolicy;
};

// --- Daemon → extension requests ---

export type ExtensionRequestMap = {
  /** Attaches the debugger to the tab, if it isn't already */
  attach: {
    params: { tabId: number };
    result: { targetInfo: Protocol.Target.TargetInfo };
  };
  /** Detaches the debugger from the tab, if it's attached. Not reported back as a `detached` event */
  detach: { params: { tabId: number }; result: void };
  /** Sends a CDP command to the tab (or to one of its child sessions) */
  cdp: {
    params: {
      tabId: number;
      sessionId?: string;
      method: string;
      params?: Record<string, unknown>;
    };
    result: unknown;
  };
  /** Opens a background tab in the session's group (creating the group if needed) and marks it `origin: "ai"` */
  createTab: {
    params: {
      url?: string;
      session: SessionGroupInfo;
      windowId?: number;
      newWindow?: boolean;
      active?: boolean;
    };
    result: { tabId: number; windowId?: number };
  };
  /** Closes a tab */
  closeTab: { params: { tabId: number }; result: void };
  /** Makes the tab active in its window and focuses the window */
  activateTab: { params: { tabId: number }; result: void };
  /** Puts the tab in the session's group (or ungroups with `session: null`); never promotes `"user"` to `"ai"` */
  groupTab: {
    params: {
      tabId: number;
      session: SessionGroupInfo | null;
      origin?: TabOrigin;
    };
    result: void;
  };
  /** Reports which task session acted last, for the toolbar badge's color */
  activity: { params: { sessionId: string }; result: void };
  /** Cleans up a session's tabs according to the extension's cleanup policy; `"user"` tabs are never closed */
  cleanupSession: {
    params: {
      sessionId: string;
      reason: CleanupReason;
      action?: SessionCleanupAction;
    };
    result: {
      closedTabIds: number[];
      ungroupedTabIds: number[];
    };
  };
  /** Releases `chrome.debugger` from a tab (e.g. `auto` mode idle auto-detach) while keeping the tab open */
  releaseTabDebugger: {
    params: ReleaseTabDebuggerParams;
    result: ReleaseTabDebuggerResult;
  };
  /** Applies `autoDiscardable: false` protection to a tab and reports its tab/window lifecycle state */
  protectTab: {
    params: ProtectTabParams;
    result: ProtectTabResult;
  };
  /** Reads the extension's `chrome.storage.session` diagnostics ring buffer and connection metadata */
  getDiagnostics: {
    params: GetDiagnosticsParams;
    result: ExtensionDiagnostics;
  };
  // --- Zero-debugger native tab & scripting operations (`nativeTabOps`) ---
  nativeListTabs: {
    params: { sessionId?: string };
    result: { tabs: NativeTabInfo[] };
  };
  nativeGetTab: {
    params: { tabId: number };
    result: { tab: NativeTabInfo };
  };
  nativeCreateTab: {
    params: {
      url?: string;
      session: SessionGroupInfo;
      windowId?: number;
      newWindow?: boolean;
      active?: boolean;
      groupColor?: string;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      netCapture?: NativeNetCaptureConfig;
    };
    result: { tab: NativeTabInfo; redirectChain: string[] };
  };
  nativeNavigateTab: {
    params: {
      tabId: number;
      url: string;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      netCapture?: NativeNetCaptureConfig;
    };
    result: { tab: NativeTabInfo; redirectChain: string[] };
  };
  nativeReloadTab: {
    params: {
      tabId: number;
      bypassCache?: boolean;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      netCapture?: NativeNetCaptureConfig;
    };
    result: { tab: NativeTabInfo; redirectChain: string[] };
  };
  nativeActivateTab: {
    params: { tabId: number; focusWindow?: boolean };
    result: { tab: NativeTabInfo };
  };
  nativeCloseTab: {
    params: { tabId: number };
    result: { closed: boolean };
  };
  nativeExecuteScript: {
    params: {
      tabId: number;
      code: string;
      args?: unknown[];
      world?: NativeScriptWorld;
      timeoutMs?: number;
    };
    result: { value: unknown };
  };
  nativeInteract: {
    params: {
      tabId: number;
      action: NativeInteractAction;
      params?: Record<string, unknown>;
      timeoutMs?: number;
    };
    result: { value: unknown };
  };
  nativeWait: {
    params: {
      tabId: number;
      urlIncludes?: string;
      urlRegex?: string;
      selector?: string;
      text?: string;
      goneText?: string;
      netCaptureMatch?: string;
      /** Script execution world for DOM probes (`ISOLATED` by default) */
      world?: NativeScriptWorld;
      /** Wait until DOM mutations quiet down (`ms` or background-safe epoch probe config) */
      domQuiet?: number | NativeDomQuietConfig;
      timeoutMs?: number;
      pollMs?: number;
    };
    result: {
      matched: boolean;
      tab: NativeTabInfo;
      capture?: NativeCapturedNetworkEntry;
      domQuiet?: NativeDomQuietState;
    };
  };
  nativeNetArm: {
    params: { tabId: number; config: NativeNetCaptureConfig };
    result: { armed: boolean; tabId: number };
  };
  nativeNetRead: {
    params: {
      tabId: number;
      pattern?: string;
      sinceIndex?: number;
      consume?: boolean;
    };
    result: { entries: NativeCapturedNetworkEntry[]; total: number };
  };
  nativeNetClear: {
    params: { tabId: number; disarm?: boolean };
    result: { cleared: number; disarmed: boolean };
  };
  /** Zero-CDP viewport screenshot of an active foreground tab via `chrome.tabs.captureVisibleTab` */
  nativeCaptureVisibleTab: {
    params: NativeCaptureVisibleTabParams;
    result: NativeCaptureVisibleTabResult;
  };
  // --- Zero-debugger native window & tab-group operations (`windowOps`) ---
  nativeListWindows: {
    params: { populateTabs?: boolean };
    result: { windows: NativeWindowInfo[] };
  };
  nativeCreateWindow: {
    params: {
      url?: string;
      /** Defaults to `false` so creating a worker window never steals OS focus */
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
    };
    result: { window: NativeWindowInfo; tab?: NativeTabInfo };
  };
  nativeCloseWindow: {
    params: {
      windowId: number;
      /** Defaults to `true`: refuses to close any window containing user-owned tabs */
      forceAiOnly?: boolean;
    };
    result: { closed: boolean; closedTabIds?: number[] };
  };
  nativeUpdateWindow: {
    params: {
      windowId: number;
      focused?: boolean;
      state?: "normal" | "minimized" | "maximized" | "fullscreen";
      left?: number;
      top?: number;
      width?: number;
      height?: number;
    };
    result: { window: NativeWindowInfo };
  };
  nativeListGroups: {
    params: { windowId?: number; sessionId?: string };
    result: { groups: NativeTabGroupInfo[] };
  };
  nativeUpdateGroup: {
    params: {
      groupId: number;
      title?: string;
      color?: string;
      collapsed?: boolean;
    };
    result: { group: NativeTabGroupInfo };
  };
};

export type ExtensionRequestMethod = keyof ExtensionRequestMap;

export type ExtensionRequest = {
  [M in ExtensionRequestMethod]: {
    method: M;
    params: ExtensionRequestMap[M]["params"];
  };
}[ExtensionRequestMethod];

// --- Extension → daemon events ---

export type ExtensionEventMap = {
  /** A CDP event from an attached tab, or one of its child sessions */
  cdpEvent: {
    tabId: number;
    sessionId?: string;
    method: string;
    params?: unknown;
  };
  /** The debugger detached from a tab without the daemon asking */
  detached: { tabId: number; reason: string };
  /** The tab list, `paused`, cleanup policy, or a tab's group changed */
  state: ExtensionState;
  /** The user dragged a tab into a session's group (`sessionId`) or out of it (`sessionId: null`) */
  tabAssigned: { tabId: number; sessionId: string | null };
  /** A page opened a tab (`target=_blank`, `window.open`), inheriting `"ai"` origin only when opener is `"ai"` */
  tabOpened: {
    tabId: number;
    openerTabId: number;
    url: string;
    origin: TabOrigin;
  };
};

export type ExtensionEventType = keyof ExtensionEventMap;

export type ExtensionEvent = {
  [T in ExtensionEventType]: { type: T; data: ExtensionEventMap[T] };
}[ExtensionEventType];

// --- Frames ---

export type BrowserInfo = {
  /** e.g. `Chrome`, `Edge`, `Brave` */
  name: string;
  version: string;
  userAgent: string;
};

/**
 * Application-level heartbeat frames exchanged in both directions (`ExtensionToDaemon` and `DaemonToExtension`).
 * Chrome 116+ only resets the MV3 Service Worker 30s idle timer on application-level WebSocket messages
 * (`DOMWebSocket::NotifyWebSocketActivity`), never on RFC 6455 control ping/pong frames.
 */
export type RelayPingMessage = {
  type: "ping";
  id?: number;
  ts?: number;
};

export type RelayPongMessage = {
  type: "pong";
  id?: number;
  ts?: number;
};

export type RelayHeartbeatMessage = RelayPingMessage | RelayPongMessage;

/** Connected browser instance summary included in global default-instance sync payloads */
export type ConnectedInstanceSummary = {
  instanceId: string;
  browserId?: string;
  name?: string;
  isDefault: boolean;
};

/** Global unique default browser instance state shared between the daemon and connected extensions */
export type DefaultInstanceState = {
  defaultInstanceId: string | null;
  defaultBrowserName?: string | null;
  defaultOnline?: boolean;
  updatedAt?: number;
  connectedInstances?: ConnectedInstanceSummary[];
};

/** Extension → daemon request to set (`instanceId`) or clear (`null`) the global default browser instance */
export type SetDefaultInstanceMessage = {
  type: "set_default_instance";
  instanceId: string | null;
};

/** Daemon → extension broadcast carrying the latest global default browser instance state */
export type DefaultInstanceSyncMessage = {
  type: "default_instance";
} & DefaultInstanceState;

/** Daemon → extension handshake reply sent after `hello` */
export type WelcomeMessage = {
  type: "welcome";
  protocol: number;
  daemonVersion: string;
  capabilities: RelayCapability[];
  /** The daemon's public key (base64 SPKI), from `~/.browsermcp/identity.json` */
  publicKey: string;
  /** Base64 SHA-256 of the daemon's nonce for this connection */
  pairingCommitment: string;
  /** Signature of `pairingPayload(challenge, port, pairingCommitment)` */
  signature: string;
  /** Global default browser instance state pushed immediately on handshake */
  defaultInstance?: DefaultInstanceState;
};

/** Daemon → extension cancellation frame for an in-flight request ID (`cancel` capability) */
export type RelayCancelMessage = {
  type: "cancel";
  id: number;
  reason?: string;
};

/** Frames the extension sends */
export type ExtensionMessage =
  | {
      type: "hello";
      protocol: number;
      extensionVersion: string;
      browser: BrowserInfo;
      /** Legacy random ID kept per browser profile in `chrome.storage.local` */
      browserId?: string;
      /** Fixed human-/AI-selectable instance ID (`instance-xxxxxx`) persisted in `chrome.storage.local` */
      instanceId?: string;
      capabilities: RelayCapability[];
      /** Base64 of 32 random bytes, signed by the daemon in `welcome` */
      challenge: string;
      state: ExtensionState;
    }
  /** After `welcome`, only for a key the extension hasn't paired with */
  | { type: "pairingNonce"; nonce: string }
  | {
      type: "response";
      id: number;
      result?: unknown;
      error?: string;
      /** Structured error code (`structuredErrors` capability) */
      errorCode?: ExtensionErrorCode;
      /** Whether the caller may safely retry after a brief backoff (e.g. Chrome transient tab lock) */
      retryable?: boolean;
      /** Optional hint in milliseconds before retrying */
      retryAfterMs?: number;
      /** Optional structured diagnostic context */
      details?: Record<string, unknown>;
    }
  | { type: "event"; event: ExtensionEvent }
  | SetDefaultInstanceMessage
  | RelayPingMessage
  | RelayPongMessage;

/** Frames the daemon sends */
export type DaemonMessage =
  | WelcomeMessage
  /** The answer to `pairingNonce` */
  | { type: "pairingReveal"; nonce: string }
  | ({ type: "request"; id: number } & ExtensionRequest)
  | RelayCancelMessage
  | DefaultInstanceSyncMessage
  | RelayPingMessage
  | RelayPongMessage;

export type ExtensionToDaemon = ExtensionMessage;
export type DaemonToExtension = DaemonMessage;

const NATIVE_CAPTURE_FALLBACK_REASONS = new Set<NativeCaptureFallbackReason>([
  "tab-not-active",
  "window-not-visible",
  "rate-limited",
  "unsupported",
  "error",
]);

export function isRelayPingMessage(value: unknown): value is RelayPingMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    msg.type === "ping" &&
    (msg.id === undefined || typeof msg.id === "number") &&
    (msg.ts === undefined || typeof msg.ts === "number")
  );
}

export function isRelayPongMessage(value: unknown): value is RelayPongMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    msg.type === "pong" &&
    (msg.id === undefined || typeof msg.id === "number") &&
    (msg.ts === undefined || typeof msg.ts === "number")
  );
}

function isConnectedInstanceSummary(
  value: unknown,
): value is ConnectedInstanceSummary {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const item = value as Record<string, unknown>;
  return (
    typeof item.instanceId === "string" &&
    (item.browserId === undefined || typeof item.browserId === "string") &&
    (item.name === undefined || typeof item.name === "string") &&
    typeof item.isDefault === "boolean"
  );
}

export function isDefaultInstanceState(
  value: unknown,
): value is DefaultInstanceState {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const state = value as Record<string, unknown>;
  return (
    (state.defaultInstanceId === null ||
      typeof state.defaultInstanceId === "string") &&
    (state.defaultBrowserName === undefined ||
      state.defaultBrowserName === null ||
      typeof state.defaultBrowserName === "string") &&
    (state.defaultOnline === undefined ||
      typeof state.defaultOnline === "boolean") &&
    (state.updatedAt === undefined ||
      (typeof state.updatedAt === "number" &&
        Number.isFinite(state.updatedAt))) &&
    (state.connectedInstances === undefined ||
      (Array.isArray(state.connectedInstances) &&
        state.connectedInstances.every(isConnectedInstanceSummary)))
  );
}

export function isSetDefaultInstanceMessage(
  value: unknown,
): value is SetDefaultInstanceMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    msg.type === "set_default_instance" &&
    (msg.instanceId === null || typeof msg.instanceId === "string")
  );
}

export function isDefaultInstanceSyncMessage(
  value: unknown,
): value is DefaultInstanceSyncMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return msg.type === "default_instance" && isDefaultInstanceState(msg);
}

export function isNativeCaptureFallbackReason(
  value: unknown,
): value is NativeCaptureFallbackReason {
  return (
    typeof value === "string" &&
    NATIVE_CAPTURE_FALLBACK_REASONS.has(value as NativeCaptureFallbackReason)
  );
}

export function isRelayCancelMessage(
  value: unknown,
): value is RelayCancelMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const msg = value as Record<string, unknown>;
  return (
    msg.type === "cancel" &&
    typeof msg.id === "number" &&
    Number.isInteger(msg.id) &&
    (msg.reason === undefined || typeof msg.reason === "string")
  );
}

/** Whether a serialized WebSocket frame fits within `RELAY_MAX_MESSAGE_BYTES` */
export function isWithinRelayMessageLimit(byteLength: number): boolean {
  return (
    Number.isFinite(byteLength) &&
    byteLength >= 0 &&
    byteLength <= RELAY_MAX_MESSAGE_BYTES
  );
}
