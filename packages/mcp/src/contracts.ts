/**
 * The interfaces between the daemon's layers:
 *
 * ```
 * AI app ──stdio──▶ thin process (src/thin/) ──ws /client──▶ daemon (src/daemon/)
 * CLI    ──argv───▶ cli client  (src/cli/)   ──ws /client──▶   ├─ session registry & command engine (src/commands/, src/tools/)
 *                                                              └─ relay (src/relay/): HTTP + WS server, extension connection & CDP bridge
 * ```
 *
 * The extension's side of the relay protocol is `@browsermcp/protocol`.
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { CDPSession, Page } from "playwright-core";

import {
  CANCEL_CAPABILITY,
  DEFAULT_INSTANCE_CAPABILITY,
  STRUCTURED_ERRORS_CAPABILITY,
  WINDOW_OPS_CAPABILITY,
  type AppInfo,
  type CleanupPolicy,
  type CleanupReason,
  type ConnectedInstanceSummary,
  type DefaultInstanceState,
  type DefaultInstanceSyncMessage,
  type DiagnosticEvent,
  type DiagnosticEventLevel,
  type ExposedTab,
  type ExposedTabGroup,
  type ExposedWindow,
  type ExtensionDiagnostics,
  type ExtensionErrorCode,
  type NativeCaptureFallbackReason,
  type NativeCaptureFormat,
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
  type ProtectTabParams,
  type ProtectTabResult,
  type RelayCancelMessage,
  type ReleaseTabDebuggerParams,
  type ReleaseTabDebuggerResult,
  type SessionCleanupAction,
  type SessionGroupInfo,
  type SetDefaultInstanceMessage,
  type TabGroupColor,
  type TabOrigin,
  type TabWindowState,
  type WelcomeMessage,
} from "@browsermcp/protocol";

export {
  CANCEL_CAPABILITY,
  DEFAULT_INSTANCE_CAPABILITY,
  STRUCTURED_ERRORS_CAPABILITY,
  WINDOW_OPS_CAPABILITY,
};
export type {
  AppInfo,
  CleanupPolicy,
  CleanupReason,
  ConnectedInstanceSummary,
  DefaultInstanceState,
  DefaultInstanceSyncMessage,
  DiagnosticEvent,
  DiagnosticEventLevel,
  ExposedTab,
  ExposedTabGroup,
  ExposedWindow,
  ExtensionDiagnostics,
  ExtensionErrorCode,
  NativeCaptureFallbackReason,
  NativeCaptureFormat,
  NativeCaptureVisibleTabParams,
  NativeCaptureVisibleTabResult,
  NativeCapturedNetworkEntry,
  NativeDomQuietConfig,
  NativeDomQuietState,
  NativeInteractAction,
  NativeNetCaptureConfig,
  NativeScriptWorld,
  NativeTabGroupInfo,
  NativeTabInfo,
  NativeWaitUntil,
  NativeWindowInfo,
  ProtectTabParams,
  ProtectTabResult,
  RelayCancelMessage,
  ReleaseTabDebuggerParams,
  ReleaseTabDebuggerResult,
  SessionCleanupAction,
  SessionGroupInfo,
  SetDefaultInstanceMessage,
  TabGroupColor,
  TabOrigin,
  TabWindowState,
  WelcomeMessage,
};

// --- Daemon ↔ thin process / CLI (`WS /client?token=`) ---

/** Bumped on breaking changes between thin/CLI clients and the daemon. Newer clients replace an older daemon (`POST /shutdown`) */
export const CLIENT_PROTOCOL_VERSION = 2;

/** `~/.browsermcp/identity.json` (0600): the daemon's ECDSA P-256 key pair, kept across restarts and updates */
export type DaemonIdentity = {
  /** Base64 SPKI (DER) */
  publicKey: string;
  /** PKCS #8 PEM */
  privateKey: string;
};

/** `~/.browsermcp/daemon.json` (directory 0700, file 0600), written by the daemon once it listens */
export type DaemonInfo = {
  port: number;
  pid: number;
  /** The daemon's package version */
  version: string;
  /** Required on `/client`, `/cdp` and `/shutdown` */
  token: string;
};

/** Optional capabilities an AI app or CLI enables with `--caps <list>`, per session */
export type Capability = "cdp";

export type SessionKind = "mcp" | "cli" | "api";

/**
 * Execution mode for a task session:
 * - `"auto"` (default for CLI/MCP): zero-CDP native extension ops first, lazy on-demand `chrome.debugger` upgrade, and idle auto-detach (~25s) to clear the debugging infobar.
 * - `"native"` (default for Open API): strict zero-debugger native extension ops only.
 * - `"debugger"`: persistent Playwright/`chrome.debugger` attachment.
 */
export type SessionMode = "auto" | "native" | "debugger";

/** Concurrency isolation granularity for a task session (`"tab-group"` default, or dedicated `"window"`) */
export type SessionIsolation = "tab-group" | "window";

/** Sent by a thin MCP process or CLI client right after connecting */
export type ClientHello = {
  type: "hello";
  protocol: number;
  /** The client's package version */
  version: string;
  /** Client metadata (`initialize`'s `clientInfo` for MCP, or CLI client descriptor) */
  client: { name: string; title?: string; version?: string };
  capabilities: Capability[];
  pid: number;
  /** Additional allowed extension IDs (`BROWSER_MCP_EXTENSION_IDS`) */
  extensionIds?: string[];
  /** Optional session binding/allocation preferences */
  session?: {
    /** Explicit session ID (`--session` / `BROWSERMCP_SESSION`); omitted auto-assigns `task-N` for MCP */
    id?: string;
    kind: SessionKind;
    /** Whether the session persists after this `/client` socket closes (`true` for CLI, `false` for MCP by default) */
    persistent?: boolean;
    /** Target browser instance ID (`--instance` / `BROWSERMCP_INSTANCE`) or label */
    instanceId?: string;
    /** Target window ID for window-pinned sessions */
    windowId?: number;
    /** Isolation preference (`"tab-group"` default, or `"window"` for dedicated worker windows) */
    isolation?: SessionIsolation;
    /** Execution mode preference (`"auto"` default for CLI/MCP, `"native"` or `"debugger"`) */
    mode?: SessionMode;
  };
};

/** How the target browser instance was chosen for a call or session */
export type InstanceResolutionSource =
  | "explicit"
  | "session"
  | "default"
  | "fallback";

/** Actor that last updated the global default browser instance setting */
export type DefaultInstanceUpdatedBy = "extension" | "cli" | "mcp" | "api";

/** Persistent global unique default browser instance record managed by the daemon */
export type DefaultInstanceRecord = {
  instanceId: string | null;
  browserName?: string | null;
  online?: boolean;
  updatedAt?: number;
  updatedBy?: DefaultInstanceUpdatedBy;
};

/** Effective default browser chosen by the daemon when no explicit or session instance is pinned */
export type ResolvedDefaultBrowser = {
  browserId: string;
  instanceId?: string;
  name?: string;
  source: "default" | "fallback";
  offlineDefaultInstanceId?: string;
};

export type DaemonWelcome = {
  type: "welcome";
  protocol: number;
  version: string;
  /** Resolved/assigned task session ID, e.g. `task-1` */
  sessionId: string;
  /** Bound or default browser instance ID, if resolved */
  instanceId?: string;
  /** Display name/label of the resolved browser instance, if known */
  instanceLabel?: string;
  /** How `instanceId` was resolved (`explicit` / `session` / `default` / `fallback`) */
  instanceSource?: InstanceResolutionSource;
  /** Current global default browser instance record, if known */
  defaultInstance?: DefaultInstanceRecord;
};

/** Structured command input shared by MCP (`lines`) and CLI (`argv` / `batch`) */
export type CommandInput =
  | { kind: "lines"; input: string | string[] }
  | { kind: "argv"; argv: string[] }
  | {
      kind: "batch";
      steps: Array<
        { kind: "lines"; input: string } | { kind: "argv"; argv: string[] }
      >;
    };

export type CliStepResult = {
  step: number;
  command: string;
  ok: boolean;
  output?: string;
  notes?: string[];
  error?: string;
  /** Structured error code for programmatic recovery */
  errorCode?: string;
  /** Whether the failure is transient and safe to retry */
  retryable?: boolean;
  /** Concise actionable recovery hint */
  recoveryHint?: string;
  /** File path written by `--path` or `--save` */
  savedPath?: string;
  /** Raw byte length written to `savedPath` */
  bytes?: number;
  /** Whether the step's inline output was truncated */
  truncated?: boolean;
  /** Original character count before truncation */
  totalChars?: number;
  /** Count of structured items returned or saved (e.g. matches, entries, requests) */
  itemCount?: number;
};

/** Execution options shared by CLI `command/run` and `CommandEngine.runCommands` */
export type RunOptions = {
  bail?: boolean;
  /** Per-call file IO bridge (avoids mutating shared `SessionInfo.io` across concurrent callers) */
  io?: SessionIO;
  instanceId?: string;
  /** Per-call target Chrome window ID */
  windowId?: number;
  /** Per-call target public tab ID (does not overwrite `session.currentTabId`) */
  tabId?: number;
  showCursor?: boolean;
  mode?: SessionMode;
  /** Disable 10K/75K inline read truncation (up to `FILE_OUTPUT_CAP`) */
  full?: boolean;
  /** Cancellation signal triggered by RPC timeout or client disconnect */
  signal?: AbortSignal;
  /** Execute batch steps concurrently when supported */
  parallel?: boolean;
  /** Concurrency limit when `parallel` is true */
  concurrency?: number;
};

/** Optional per-call context forwarded to `CommandEngine.callTool()` */
export type ToolCallOptions = {
  io?: SessionIO;
  signal?: AbortSignal;
  instanceId?: string;
  windowId?: number;
  tabId?: number;
  mode?: SessionMode;
  parallel?: boolean;
  concurrency?: number;
};

export type CliPageInfo = {
  tabId: number;
  url: string;
  title: string;
};

export type CliImageRef = {
  mimeType: string;
  data: string;
  savedPath?: string;
};

/** Structured execution result returned by `"command/run"` for CLI text or `--json` output */
export type CliRunResult = {
  ok: boolean;
  sessionId: string;
  instanceId?: string;
  instanceLabel?: string;
  instanceSource?: InstanceResolutionSource;
  steps: CliStepResult[];
  page?: CliPageInfo;
  pausedNotice?: string;
  images?: CliImageRef[];
  error?: string;
  /** Structured error code when `ok` is false */
  errorCode?: string;
  /** Whether the top-level failure is transient and retryable */
  retryable?: boolean;
  /** Concise actionable recovery hint */
  recoveryHint?: string;
  exitCode: 0 | 1 | 2;
};

export type SessionSummary = {
  id: string;
  name: string;
  kind: SessionKind;
  mode?: SessionMode;
  persistent: boolean;
  instanceId?: string;
  instanceLabel?: string;
  instanceSource?: InstanceResolutionSource;
  windowId?: number;
  isolation?: SessionIsolation;
  groupColor?: string;
  currentTabId: number | null;
  tabs: Array<{ tabId: number; origin: TabOrigin }>;
  lastCallAt: number;
  createdAt: number;
  idleMs: number;
};

/**
 * After hello/welcome, both sides send JSON-RPC-style frames: `{ id, method, params }` requests and `{ id, result }` / `{ id, error: { message } }` responses.
 */
export type ClientToDaemonMethods = {
  /** The tool definitions, from the daemon, so every thin process sees the newest tools */
  "tools/list": { params: Record<string, never>; result: { tools: Tool[] } };
  "tools/call": {
    params: {
      name: string;
      arguments?: Record<string, unknown>;
      sessionId?: string;
      instanceId?: string;
      windowId?: number;
      tabId?: number;
      mode?: SessionMode;
      parallel?: boolean;
      concurrency?: number;
    };
    result: CallToolResult;
  };
  /** Executes CLI single command, pre-tokenized argv, or batch steps in a task session */
  "command/run": {
    params: {
      sessionId?: string;
      commands: CommandInput;
      bail?: boolean;
      instanceId?: string;
      windowId?: number;
      tabId?: number;
      capabilities?: Capability[];
      mode?: SessionMode;
      full?: boolean;
      parallel?: boolean;
      concurrency?: number;
      /** Explicit hint that this read-only invocation may safely retry once on transient daemon disconnect */
      idempotent?: boolean;
    };
    result: CliRunResult;
  };
  "session/new": {
    params: {
      id?: string;
      name?: string;
      groupColor?: string;
      instanceId?: string;
      windowId?: number;
      newWindow?: boolean;
      isolation?: SessionIsolation;
      clientName?: string;
      mode?: SessionMode;
    };
    result: SessionSummary;
  };
  "session/list": {
    params: Record<string, never>;
    result: { sessions: SessionSummary[] };
  };
  "session/info": {
    params: { sessionId?: string };
    result: SessionSummary;
  };
  "session/close": {
    params: { sessionId?: string; all?: boolean };
    result: { closed: string[]; closedTabs: number; ungroupedTabs: number };
  };
  "instance/list": {
    params: { noWait?: boolean };
    result: {
      instances: BrowserSummary[];
      /** Persisted global default browser instance record, when available */
      defaultInstance?: DefaultInstanceRecord;
    };
  };
  "instance/use": {
    params: { sessionId?: string; instance: string };
    result: {
      sessionId: string;
      instance: BrowserSummary;
      source?: InstanceResolutionSource;
    };
  };
};

export type InstanceDefaultAction = "get" | "set" | "clear";

export type InstanceDefaultParams = {
  /** Query (`"get"`), set (`"set"`), or clear (`"clear"`) the global default browser instance */
  action?: InstanceDefaultAction;
  /** Target browser selector (`instanceId`, slot `id`, or label); `null` clears the global default */
  instance?: string | null;
  /** Explicit `instanceId` alias for `instance` (`null` clears the global default) */
  instanceId?: string | null;
  /** Actor that triggered the update */
  updatedBy?: DefaultInstanceUpdatedBy;
  /** Skip waiting for extensions to reconnect before answering */
  noWait?: boolean;
};

export type InstanceDefaultResult = {
  defaultInstance: DefaultInstanceRecord;
  instances?: BrowserSummary[];
};

/** Optional extension map for `"instance/default"` RPC (opt-in to preserve backward compatibility for existing `RpcHandlers<ClientToDaemonMethods>`) */
export type InstanceDefaultMethods = {
  "instance/default": {
    params: InstanceDefaultParams;
    result: InstanceDefaultResult;
  };
};

/** Full client→daemon RPC map including `"instance/default"` */
export type ExtendedClientToDaemonMethods = ClientToDaemonMethods &
  InstanceDefaultMethods;

/** The daemon asks the thin/CLI process to touch files on the caller's side */
export type DaemonToClientMethods = {
  readFile: {
    params: { path: string };
    result: { name: string; mimeType: string; base64: string };
  };
  writeFile: {
    params: {
      path: string;
      base64: string;
      exclusive?: boolean;
      mode?: number;
      dirMode?: number;
    };
    result: { path: string };
  };
};

export type RpcErrorPayload = {
  message: string;
  code?: string;
  retryable?: boolean;
  retryAfterMs?: number;
  details?: Record<string, unknown>;
};

export type RpcRequest = { id: number; method: string; params?: unknown };
export type RpcResponse =
  | { id: number; result: unknown }
  | { id: number; error: RpcErrorPayload };

// --- Command engine ↔ relay (in the daemon) ---

/** A tab as the backend reports it: `tabId` is unique across browsers, with `browser` slot ID and fixed `instanceId` */
export type BackendTab = ExposedTab & { browser: string; instanceId: string };

/** A window as the backend reports it across connected browsers */
export type BackendWindow = ExposedWindow & {
  browser: string;
  instanceId: string;
};

/** A tab group as the backend reports it across connected browsers */
export type BackendTabGroup = ExposedTabGroup & {
  browser: string;
  instanceId: string;
};

/** Public native window descriptor returned by the zero-debugger native extension channel */
export type NativeWindowSummary = NativeWindowInfo & {
  browser: string;
  instanceId: string;
};

/** Public native tab group descriptor returned by the zero-debugger native extension channel */
export type NativeTabGroupSummary = NativeTabGroupInfo & {
  browser: string;
  instanceId: string;
};

/** Public native tab descriptor returned by the zero-debugger native extension channel */
export type NativeTabSummary = Omit<NativeTabInfo, "id"> & {
  /** Daemon public tab ID (unique across connected browser instances) */
  id: number;
  /** Alias for `id`, matching `BackendTab.tabId` */
  tabId: number;
  /** Internal slot ID (`b1`, `b2`, ...) */
  browser: string;
  /** Persistent browser instance ID (`instance-xxxxxx`) */
  instanceId: string;
};

/** A browser (Chrome profile) the daemon knows: connected now, or remembered across reconnects */
export type BrowserSummary = {
  /** Internal short slot ID, e.g. `b1`, stable while the daemon runs */
  id: string;
  /** Fixed persistent instance ID (`instance-xxxxxx`), or `id` when connected to a legacy extension */
  instanceId: string;
  /** The name the user gave the profile in the popup, else the daemon's (`Chrome`, `Chrome 2`) */
  label: string;
  connected: boolean;
  /** `pending` while it waits for **Allow** */
  pairing: "paired" | "pending";
  paused: boolean;
  /** How many tabs it reports */
  tabs: number;
  /** Capabilities announced by the extension in `hello` (e.g. `nativeTabOps`) */
  capabilities?: string[];
  /** When one of its windows last gained focus (ms since epoch) */
  lastFocusedAt?: number;
  /** When it last connected (ms since epoch) */
  connectedAt: number;
  /** Connected, paired and not paused */
  usable: boolean;
  /** Where `createTab()` opens tabs when no browser/instance is named */
  default: boolean;
  /** Whether this browser instance is explicitly selected as the global unique default instance */
  isDefault?: boolean;
  /** Cleanup policy configured in Extension Settings */
  cleanupPolicy?: CleanupPolicy;
  /** Number of normal windows currently reported by this browser profile */
  windowCount?: number;
  /** In-flight daemon → extension requests awaiting response on this browser slot */
  inFlightRequests?: number;
  /** Number of tabs with active `chrome.debugger` / Playwright claims on this slot */
  attachedTabCount?: number;
  /** Number of reconnects observed for this slot since daemon start */
  reconnectCount?: number;
  /** Last observed application-level ping round-trip latency in milliseconds */
  lastPingRttMs?: number;
  /** Current outbound WebSocket buffered bytes for backpressure telemetry */
  wsBufferedBytes?: number;
};

/** Supported output formats for the `screenshot` command and tiled capture pipeline */
export type ScreenshotFormat = "png" | "jpeg" | "webp";

/** Bounded rendering-stabilization options run before capturing a screenshot */
export type ScreenshotSettleOptions = {
  /** Wait for `document.fonts.ready` (bounded) */
  fonts?: boolean;
  /** Wait for visible/target `<img>` elements to finish decoding (bounded) */
  images?: boolean;
  /** DOM mutation quiet window in milliseconds (`0` disables) */
  domQuietMs?: number;
  /** Pre-scroll tall pages to trigger lazy loading / IntersectionObserver before tiling */
  preScroll?: boolean;
  /** Total stabilization time budget in milliseconds */
  maxWaitMs?: number;
};

/** Shared screenshot options across CLI, MCP command engine, and capture pipeline */
export type ScreenshotOptions = {
  /** Capture the full scrollable page */
  full?: boolean;
  /** Save the captured image to this local path */
  path?: string;
  /** Output image format (`"png"` for lossless/tiled captures, `"jpeg"` or `"webp"`) */
  format?: ScreenshotFormat;
  /** Compression quality 1–100 (for `"jpeg"` and `"webp"`) */
  quality?: number;
  /** Explicit device/output scale override (`0 < scale <= 2`) */
  scale?: number;
  /** Max longest-side pixels when downscaling (ignored when `fullRes: true`) */
  maxSide?: number;
  /** Keep full native resolution without downscaling to `maxSide` (auto-tiles above GPU texture limit) */
  fullRes?: boolean;
  /** Overall capture timeout budget in milliseconds (computed dynamically when omitted) */
  timeoutMs?: number;
  /** Render stabilization before capture (`true`/`false` or granular config) */
  settle?: boolean | ScreenshotSettleOptions;
  /** Temporarily hide `position: fixed`/`sticky` elements after the first tile during tiled captures */
  hideSticky?: boolean;
  /** Max physical tile height in pixels (defaults to 8192 to stay below 16384 GPU texture limits) */
  maxTilePhysicalPx?: number;
};

/** Metadata produced by the screenshot pipeline for notes, JSON output, and diagnostics */
export type ScreenshotMetadata = {
  format: ScreenshotFormat;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  width: number;
  height: number;
  dpr?: number;
  /** Number of stitched tiles (`1` for single-shot capture) */
  tiles?: number;
  /** Strategy used (`"native"` zero-CDP capture, single-shot CDP, or tiled CDP stitch) */
  strategy?: "native" | "cdp-single" | "cdp-tiled";
  /** Original requested format when auto-downgraded (e.g. WebP > 16383px → PNG) */
  downgradedFrom?: ScreenshotFormat;
};

/** Per-browser diagnostics entry returned by `BrowserBackend.getDiagnostics()` */
export type BrowserDiagnosticsEntry = {
  /** Internal slot ID (`b1`, `b2`, ...) */
  id: string;
  /** Fixed persistent instance ID (`instance-xxxxxx`) or slot ID */
  instanceId: string;
  label: string;
  connected: boolean;
  diagnostics?: ExtensionDiagnostics;
  error?: string;
};

/** What the command engine needs from the browser, implemented by the relay and in tests by a launched Chromium */
export interface BrowserBackend {
  /** Whether an extension is connected */
  readonly connected: boolean;
  /** A message for the model when no usable extension is connected, else null */
  unavailableReason(): string | null;
  /** Waits briefly for a browser when it's expected any moment (optionally targeting a specific browser/instance or custom grace timeout) */
  whenReady?(
    tabId?: number | null,
    options?: { browser?: string; timeoutMs?: number },
  ): Promise<void>;
  /** The user pressed Stop in every connected browser */
  readonly paused: boolean;
  /** The browsers it knows, connected or not, in the order they first connected */
  browsers(): BrowserSummary[];
  /** Returns the currently persisted global unique default browser instance record */
  getDefaultInstance?(): DefaultInstanceRecord;
  /** Sets (`instanceId`) or clears (`null`) the global unique default browser instance and syncs connected extensions */
  setDefaultInstance?(
    instanceId: string | null,
    options?: { updatedBy?: DefaultInstanceUpdatedBy },
  ): Promise<DefaultInstanceRecord>;
  /** Resolves the effective default browser (global default if online/usable, else fallback with optional offline default ID) */
  resolveDefaultBrowser?(): ResolvedDefaultBrowser | null;
  /** The tabs the connected browsers report */
  tabs(): BackendTab[];
  /** Normal windows reported by connected browsers (`windowOps` capability) */
  windows?(): BackendWindow[];
  /** Tab groups reported by connected browsers (`windowOps` capability) */
  groups?(): BackendTabGroup[];
  /** The tab with this ID, waiting briefly for one its browser doesn't list yet */
  findTab(tabId: number): Promise<BackendTab | undefined>;
  /** Returns the owning browser slot ID for a known public tab ID, if tracked */
  browserOfTab?(tabId: number): string | undefined;
  /** Whether the tab is known to be closed */
  tabClosed(tabId: number): boolean;

  /** Opens a background tab in the session's group (`origin: "ai"`). `browser` accepts `instanceId`, slot `id`, or label */
  createTab(options: {
    url?: string;
    session: SessionGroupInfo;
    browser?: string;
    windowId?: number;
    newWindow?: boolean;
    active?: boolean;
  }): Promise<number>;
  closeTab(tabId: number): Promise<void>;
  activateTab(tabId: number): Promise<void>;
  /** Puts a tab in the session's group, or out of any with `null` */
  groupTab(
    tabId: number,
    session: SessionGroupInfo | null,
    origin?: TabOrigin,
  ): Promise<void>;
  /** Reports which session acted last (the toolbar badge's color) */
  noteActivity(sessionId: string, browser?: string): void;
  /** Executes safe session cleanup on the target browser (`"user"` tabs are never closed) */
  cleanupSession(options: {
    browser: string;
    sessionId: string;
    reason: CleanupReason;
    action?: SessionCleanupAction;
  }): Promise<{ closedTabIds: number[]; ungroupedTabIds: number[] }>;

  /** Claims the tab and returns its Playwright Page */
  page(tabId: number): Promise<Page>;
  /** A raw CDP session of its own on a claimed tab */
  cdpSession(tabId: number): Promise<CDPSession>;
  /** Releases a claimed tab; the tab stays open */
  release(tabId: number): Promise<void>;
  isClaimed(tabId: number): boolean;

  // --- Lifecycle protection, debugger release, diagnostics & zero-CDP native ops ---

  /** Releases `chrome.debugger` from a tab (e.g. `auto` mode idle detach) while keeping the tab open and tracked */
  releaseTabDebugger?(
    tabId: number,
    options?: { reason?: string },
  ): Promise<ReleaseTabDebuggerResult>;
  /** Applies background tab discard protection (`autoDiscardable: false`) and returns tab/window lifecycle state */
  protectTab?(
    tabId: number,
    options?: { autoDiscardable?: boolean },
  ): Promise<ProtectTabResult>;
  /** Pulls extension-side session ring-buffer diagnostics from one browser or all connected browsers */
  getDiagnostics?(options?: {
    browser?: string;
    maxEvents?: number;
  }): Promise<BrowserDiagnosticsEntry[]>;
  /** Zero-CDP viewport screenshot of an active foreground tab (`chrome.tabs.captureVisibleTab`) */
  nativeCaptureVisibleTab?(
    tabId: number,
    options?: Omit<NativeCaptureVisibleTabParams, "tabId">,
  ): Promise<NativeCaptureVisibleTabResult>;
  nativeListTabs?(options?: {
    instanceId?: string;
    sessionId?: string;
  }): Promise<NativeTabSummary[]>;
  nativeGetTab?(tabId: number): Promise<NativeTabSummary>;
  nativeCreateTab?(options: {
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
  }): Promise<{ tab: NativeTabSummary; redirectChain: string[] }>;
  nativeNavigateTab?(
    tabId: number,
    options: {
      url: string;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      netCapture?: NativeNetCaptureConfig;
      signal?: AbortSignal;
    },
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }>;
  nativeReloadTab?(
    tabId: number,
    options?: {
      bypassCache?: boolean;
      waitUntil?: NativeWaitUntil;
      timeoutMs?: number;
      netCapture?: NativeNetCaptureConfig;
      signal?: AbortSignal;
    },
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }>;
  nativeActivateTab?(
    tabId: number,
    options?: { focusWindow?: boolean },
  ): Promise<{ tab: NativeTabSummary }>;
  nativeCloseTab?(tabId: number): Promise<{ closed: boolean }>;
  nativeExecuteScript?(
    tabId: number,
    options: {
      code: string;
      args?: unknown[];
      world?: NativeScriptWorld;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ value: unknown }>;
  nativeInteract?(
    tabId: number,
    options: {
      action: NativeInteractAction;
      params?: Record<string, unknown>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{ value: unknown }>;
  nativeWait?(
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
  }>;
  nativeNetArm?(
    tabId: number,
    config: NativeNetCaptureConfig,
  ): Promise<{ armed: boolean; tabId: number }>;
  nativeNetRead?(
    tabId: number,
    options?: {
      pattern?: string;
      sinceIndex?: number;
      consume?: boolean;
    },
  ): Promise<{ entries: NativeCapturedNetworkEntry[]; total: number }>;
  nativeNetClear?(
    tabId: number,
    options?: { disarm?: boolean },
  ): Promise<{ cleared: number; disarmed: boolean }>;
  // --- Zero-debugger native window & tab-group operations (`windowOps`) ---
  nativeListWindows?(options?: {
    instanceId?: string;
    populateTabs?: boolean;
  }): Promise<NativeWindowSummary[]>;
  nativeCreateWindow?(options?: {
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
  }): Promise<{ window: NativeWindowSummary; tab?: NativeTabSummary }>;
  nativeCloseWindow?(
    windowId: number,
    options?: { instanceId?: string; forceAiOnly?: boolean },
  ): Promise<{ closed: boolean; closedTabIds?: number[] }>;
  nativeUpdateWindow?(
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
  ): Promise<{ window: NativeWindowSummary }>;
  nativeListGroups?(options?: {
    instanceId?: string;
    windowId?: number;
    sessionId?: string;
  }): Promise<NativeTabGroupSummary[]>;
  nativeUpdateGroup?(
    groupId: number,
    options: {
      instanceId?: string;
      title?: string;
      color?: string;
      collapsed?: boolean;
    },
  ): Promise<{ group: NativeTabGroupSummary }>;

  on<E extends keyof BackendEvents>(
    event: E,
    listener: (data: BackendEvents[E]) => void,
  ): () => void;
}

export type BackendEvents = {
  /** The tab list, `paused`, or cleanup policy changed */
  state: { tabs: BackendTab[]; paused: boolean; pairing: "paired" | "pending" };
  /** The user dragged a tab into a session's group, or out of it */
  tabAssigned: { tabId: number; sessionId: string | null };
  /** A page opened a tab */
  tabOpened: {
    tabId: number;
    openerTabId: number;
    url: string;
    origin: TabOrigin;
  };
  /** A claimed tab was released by something other than `release()` */
  released: { tabId: number; reason: string };
  /** A browser connected or disconnected */
  connection: { connected: boolean };
};

export interface SessionIO {
  /** Optional capability hint; `false` rejects `--path`/`--save` upfront before running the command */
  readonly supportsWrite?: boolean;
  readFile(
    path: string,
  ): Promise<{ name: string; mimeType: string; buffer: Buffer }>;
  writeFile(
    path: string,
    data: Buffer,
    options?: { exclusive?: boolean; mode?: number; dirMode?: number },
  ): Promise<string>;
}

/** A task session: an MCP thin process, a persistent CLI task session, or an Open API HTTP session */
export type SessionInfo = {
  id: string;
  group: SessionGroupInfo;
  kind: SessionKind;
  /** Execution mode: `"native"` (zero-debugger default for Open API) or `"debugger"` */
  mode?: SessionMode;
  persistent: boolean;
  capabilities: Capability[];
  /** Explicit browser instance binding (`instance-xxxxxx`, slot `id`, or label) */
  instanceId?: string;
  /** Optional target window ID pinned to this session */
  windowId?: number;
  /** Optional concurrency isolation granularity (`"tab-group"` default or `"window"`) */
  isolation?: SessionIsolation;
  /** Optional preferred Chrome tab group color */
  groupColor?: string;
  /** Reverse calls to the active thin/CLI client */
  io: SessionIO;
};

/** Allocates sequential `task-N` IDs and manages session lookup/persistence */
export interface SessionRegistry {
  allocate(options: {
    requestedId?: string;
    name?: string;
    groupColor?: string;
    kind: SessionKind;
    mode?: SessionMode;
    persistent: boolean;
    clientName?: string;
    capabilities?: Capability[];
    instanceId?: string;
    windowId?: number;
    isolation?: SessionIsolation;
    io: SessionIO;
  }): SessionInfo;
  get(sessionId: string): SessionSummary | undefined;
  list(): SessionSummary[];
  activeCount(): number;
  bindIO(sessionId: string, io: SessionIO): void;
}

/** The `browser` tool, CLI runner, and their isolated task sessions. Created once per daemon */
export interface CommandEngine {
  /** The MCP tool definitions (just `browser`), for the session's capabilities */
  tools(sessionId: string): Tool[];
  /** The MCP server's `instructions` */
  instructions(): string;
  openSession(session: SessionInfo): void;
  /** Updates the IO bridge for a persistent CLI session on a new CLI invocation */
  updateSessionIO?(sessionId: string, io: SessionIO): void;
  /** Ends a session: runs safe cleanup policy and releases tabs */
  closeSession(
    sessionId: string,
    options?: { reason?: CleanupReason; action?: SessionCleanupAction },
  ): Promise<{ closedTabIds: number[]; ungroupedTabIds: number[] }>;
  listSessions(): SessionSummary[];
  getSession(sessionId: string): SessionSummary | undefined;
  activeSessionCount(): number;
  setSessionInstance(sessionId: string, instance: string): BrowserSummary;
  callTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown> | undefined,
    options?: ToolCallOptions,
  ): Promise<CallToolResult>;
  runCommands(
    sessionId: string,
    input: CommandInput,
    options?: RunOptions,
  ): Promise<CliRunResult>;
  /** Records a tab created via the zero-debugger native channel in session ownership tracking */
  trackSessionTab?(sessionId: string, tabId: number, origin: TabOrigin): void;
  /** Removes a closed native tab from all sessions' ownership tracking */
  untrackSessionTab?(tabId: number): void;
  /** Refreshes `lastCallAt` on a session when accessed through Open API native endpoints */
  touchSession?(sessionId: string): void;
  /** Whether any call is in flight */
  busy(): boolean;
  dispose?(): void;
}

export type CreateCommandEngine = (options: {
  backend: BrowserBackend;
  /** Releases claimed tabs idle this long (10 minutes by default) */
  idleReleaseMs?: number;
  log?: (...args: unknown[]) => void;
}) => CommandEngine;
