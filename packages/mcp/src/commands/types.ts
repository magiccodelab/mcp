/**
 * Shared command definition and step execution context contracts.
 */
import type { CDPSession, Page } from "playwright-core";

import type { FlagSpec, ParsedArgs } from "@/commands/parser";
import type { TabState } from "@/commands/tab-state";
import type {
  BrowserBackend,
  BrowserSummary,
  Capability,
  DefaultInstanceRecord,
  NativeCaptureVisibleTabParams,
  NativeCaptureVisibleTabResult,
  NativeCapturedNetworkEntry,
  NativeInteractAction,
  NativeNetCaptureConfig,
  NativeScriptWorld,
  NativeTabSummary,
  NativeWaitUntil,
  NativeWindowSummary,
  SessionIO,
  SessionMode,
  SessionSummary,
} from "@/contracts";

export const TIMEOUT_MAX_MS = 60_000;

export const TARGETS_HELP =
  "Targets: a ref from snapshot (e12, f1e3 in an iframe), a Playwright locator (getByRole('button', { name: 'Submit' }), getByLabel, getByText, getByPlaceholder, getByTestId, .first(), .nth(i), .filter({ hasText }), locator('css')), or a CSS selector (quote it if it has spaces).";

export type NativeWaitOptions = Parameters<
  NonNullable<BrowserBackend["nativeWait"]>
>[1];
export type NativeWaitResult = Awaited<
  ReturnType<NonNullable<BrowserBackend["nativeWait"]>>
>;

/** Zero-CDP native extension operations exposed to command handlers in `auto` and `native` modes. */
export interface NativeContext {
  /** Whether the target browser supports zero-CDP native tab/DOM/script ops (`nativeTabOps`) */
  readonly available: boolean;
  /** Whether the target browser supports zero-CDP viewport capture (`nativeCapture`) */
  readonly captureAvailable: boolean;
  /** Whether the target browser supports zero-CDP window/group ops (`windowOps`) */
  readonly windowOpsAvailable?: boolean;
  /** Whether this step should prefer zero-CDP native ops (`mode !== "debugger"`) */
  readonly preferred: boolean;
  /** Whether this step forbids escalating to `chrome.debugger` (`mode === "native"`) */
  readonly strict: boolean;
  /** Current tab ID (throws guidance when no tab is open/selected) */
  requireTabId(): number;
  /** Ensures a tab exists for `goto` via `nativeCreateTab` without attaching CDP */
  ensureTabForGoto(
    url: string,
    timeoutMs?: number,
    waitUntil?: NativeWaitUntil,
  ): Promise<{
    tabId: number;
    created: boolean;
    tab?: NativeTabSummary;
    redirectChain?: string[];
  }>;
  navigate(
    tabId: number,
    url: string,
    timeoutMs?: number,
    waitUntil?: NativeWaitUntil,
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }>;
  reload(
    tabId: number,
    timeoutMs?: number,
  ): Promise<{ tab: NativeTabSummary; redirectChain: string[] }>;
  getTab(tabId: number): Promise<NativeTabSummary>;
  activateTab?(
    tabId: number,
    options?: { focusWindow?: boolean },
  ): Promise<{ tab: NativeTabSummary }>;
  executeScript(
    tabId: number,
    options: {
      code: string;
      args?: unknown[];
      world?: NativeScriptWorld;
      timeoutMs?: number;
    },
  ): Promise<{ value: unknown }>;
  interact(
    tabId: number,
    options: {
      action: NativeInteractAction;
      params?: Record<string, unknown>;
      timeoutMs?: number;
    },
  ): Promise<{ value: unknown }>;
  wait(tabId: number, options: NativeWaitOptions): Promise<NativeWaitResult>;
  netArm?(
    tabId: number,
    config: NativeNetCaptureConfig,
  ): Promise<{ armed: boolean; tabId: number }>;
  netRead?(
    tabId: number,
    options?: { pattern?: string; sinceIndex?: number; consume?: boolean },
  ): Promise<{ entries: NativeCapturedNetworkEntry[]; total: number }>;
  netClear?(
    tabId: number,
    options?: { disarm?: boolean },
  ): Promise<{ cleared: number; disarmed: boolean }>;
  captureVisibleTab(
    tabId: number,
    options?: Omit<NativeCaptureVisibleTabParams, "tabId">,
  ): Promise<NativeCaptureVisibleTabResult> | null;
  protectTab(tabId: number): Promise<void>;
}

/** Structured metadata recorded during a single step execution */
export type StepMeta = {
  savedPath?: string;
  bytes?: number;
  truncated?: boolean;
  totalChars?: number;
  itemCount?: number;
};

/** What a command can do, provided by the engine for one step. */
export interface StepContext {
  args: ParsedArgs;
  io: SessionIO;
  capabilities: Capability[];
  /** Effective execution mode for this step (`"auto"`, `"native"`, or `"debugger"`) */
  mode: SessionMode;
  /** True when CLI `--full` / `--no-cap` disables the 10K/75K inline read cap */
  full?: boolean;
  /** True when this step will save printed output to `--path` or `--save` */
  savingToFile?: boolean;
  /** Optional abort signal triggered when the step times out or is cancelled */
  signal?: AbortSignal;
  /** Zero-CDP native extension helper surface */
  native: NativeContext;
  /** Output of read commands, printed under the step's line */
  print(text: string): void;
  /** A short note on the step's line (`✓ click e3 — <note>`) */
  note(text: string): void;
  /** Records structured metadata (`truncated`, `totalChars`, `itemCount`, etc.) for CLI JSON output */
  setMeta?(meta: Partial<StepMeta>): void;
  /** Returns and clears any one-time warning when CDP attached mid-session (e.g. after zero-CDP `goto` or auto-detach) */
  consumeAttachWarning?(): string | undefined;
  /** Defers buffer-clearing side effects until after `--path`/`--save` finishes writing cleanly */
  onAfterOutput?(cb: () => void): void;
  image(data: Buffer, mimeType: string, savedPath?: string): void;
  /** The current tab's page, claimed. Fails with guidance when there's no tab */
  page(): Promise<Page>;
  tab(): Promise<TabState>;
  /** The current tab's ID, or null */
  currentTabId(): number | null;
  /** Whether the target tab is currently known to be the active tab in its window */
  isTabActive?(): boolean;
  /** Whether a CDP Page/TabState is already attached for the target tab */
  isCdpAttached?(): boolean;
  /** For `goto`: the current tab's page, or a new tab of the agent's own */
  pageForGoto(): Promise<Page>;
  /** The engine's own CDP session on the current tab (screenshots) */
  internalCdp(): Promise<CDPSession>;
  /** The agent's `cdp` session on the current tab */
  agentCdp(): Promise<NonNullable<TabState["cdp"]>>;
  tabs: {
    list(filters?: {
      instance?: string;
      windowId?: number;
      sessionId?: string;
      yoursOnly?: boolean;
    }): Promise<string>;
    /** Opens a tab of the agent's own, in `instance` (an ID or label) or where the session's new tabs open */
    create(
      url?: string,
      instance?: string,
      options?: { windowId?: number; newWindow?: boolean; active?: boolean },
    ): Promise<number>;
    /** The label of the tab's browser while several browsers are connected, else undefined */
    browserOf(tabId: number): string | undefined;
    select(tabId: number): Promise<void>;
    activate?(
      tabId: number,
      options?: { focusWindow?: boolean },
    ): Promise<void>;
    close(tabId?: number): Promise<void>;
    closeAllAi?(): Promise<{ closedTabIds: number[] }>;
  };
  /** Browser window management (`windowOps`) */
  windows?: {
    list(options?: { instance?: string }): Promise<string>;
    create(options?: {
      url?: string;
      instance?: string;
      focused?: boolean;
      state?: "normal" | "minimized" | "maximized";
    }): Promise<{ window: NativeWindowSummary; tab?: NativeTabSummary }>;
    focus(windowId: number, options?: { instance?: string }): Promise<void>;
    close(
      windowId: number,
      options?: { instance?: string; forceAiOnly?: boolean },
    ): Promise<{ closed: boolean; closedTabIds?: number[] }>;
  };
  /** The connected browser instances (Chrome profiles) */
  instances: {
    several(): boolean;
    list(): string;
    use(selector: string): BrowserSummary;
    current(): BrowserSummary | undefined;
    defaultInfo(): DefaultInstanceRecord | null;
    setDefault(selector: string | null): Promise<DefaultInstanceRecord>;
  };
  /** Task sessions in the engine */
  sessions: {
    list(): SessionSummary[];
    current(): SessionSummary;
    gc?(): Promise<{ closedTabIds: number[]; closedWindowIds: number[] }>;
  };
}

export type CommandDef = {
  name: string;
  /** One line in the tool's description */
  usage: string;
  /** False when another command's usage line covers this one */
  listed?: boolean;
  /** Details for `help <command>` */
  help: string;
  flags?: FlagSpec;
  /** Navigates by design, so the engine doesn't note the URL change */
  navigates?: boolean;
  /** Only reads the page, so the engine runs it again when the tab re-attached while it ran */
  reads?: boolean;
  /** Allows `--path <file>` and `--save` to save complete printed output outside the tool response cap */
  outputFile?: boolean | ((args: ParsedArgs) => boolean);
  /** Preferred file extension for `--save` auto-generated filenames */
  saveExt?: (args: ParsedArgs) => "html" | "json" | "md" | "txt";
  /** Doesn't need a page (tab commands, help, wait <ms>, instance, session) */
  noPage?: boolean;
  /** Can run without a connected/unpaused browser (help, session, instance) */
  allowWithoutBrowser?: boolean | ((args: ParsedArgs) => boolean);
  /** Runs while a dialog is open, which blocks the page */
  whileDialog?: boolean | ((args: ParsedArgs) => boolean);
  /** The most positional arguments it takes (default none) */
  maxArgs?: number;
  /** How long the step may run before the engine abandons it */
  timeoutMs?(args: ParsedArgs): number | undefined;
  capability?: Capability;
  /** The step's line without typed text. Also called with leniently parsed args when invalid */
  echo?(args: ParsedArgs): string;
  run(ctx: StepContext): Promise<void>;
};

export type CommandMetadata = {
  name: string;
  usage: string;
  help: string;
  flags: Record<string, "boolean" | "string">;
  maxArgs: number | null;
  capability?: Capability;
};
