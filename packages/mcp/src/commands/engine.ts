import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
/**
 * The command engine behind the `browser` tool and `browsermcp` CLI:
 * orchestrates task sessions, per-session & per-tab locks, zero-CDP native-first
 * `auto` routing with lazy on-demand CDP escalation and idle auto-detach,
 * execution-scoped focus emulation, safe tab ownership cleanup, and MCP/CLI output formatting.
 */
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Dialog, Page } from "playwright-core";

import {
  DEFAULT_AUTO_DETACH_IDLE_MS,
  DEFAULT_CLEANUP_ACTION,
  NATIVE_CAPTURE_CAPABILITY,
  NATIVE_TAB_OPS_CAPABILITY,
  WINDOW_OPS_CAPABILITY,
} from "@browsermcp/protocol";

import { runWithCursorVisibility, waitForLoad } from "@/commands/actions";
import {
  type CheckedStep,
  checkSteps,
  isSyntaxOrUsageError,
  parseCommandInput,
  truncateLine,
} from "@/commands/batch";
import { cleanupCdp, newCdpState } from "@/commands/cdp";
import { CleanupScheduler } from "@/commands/cleanup-scheduler";
import {
  availableCommands,
  type CommandDef,
  COMMANDS_BY_NAME,
  type StepContext,
  TIMEOUT_MAX_MS,
} from "@/commands/commands";
import { isNativeFallbackError } from "@/commands/handlers/shared";
import { hiddenTabs } from "@/commands/hidden-tabs";
import { INSTRUCTIONS } from "@/commands/instructions";
import {
  classifyStepError,
  errorMessage,
  isPageClosedError,
  MAX_IMAGES,
  sleep,
  StepError,
} from "@/commands/output";
import {
  errorOutcome,
  type ExecutedStep,
  formatCliResult,
  formatMcpResult,
  type RunOutcome,
} from "@/commands/output-formatter";
import type { ParsedArgs } from "@/commands/parser";
import {
  createTaskSession,
  type TaskSession,
  toSessionSummary,
} from "@/commands/session-state";
import { TabState } from "@/commands/tab-state";
import type { NativeContext, StepMeta } from "@/commands/types";
import {
  type BrowserBackend,
  type BrowserSummary,
  type CleanupReason,
  type CliImageRef,
  type CliPageInfo,
  type CliRunResult,
  type CommandEngine,
  type CommandInput,
  type CreateCommandEngine,
  type DefaultInstanceRecord,
  type InstanceResolutionSource,
  type NativeTabSummary,
  type NativeWaitUntil,
  type RunOptions,
  type SessionCleanupAction,
  type SessionInfo,
  type SessionIO,
  type SessionMode,
  type SessionSummary,
  type TabOrigin,
  type ToolCallOptions,
} from "@/contracts";
import {
  ambiguousBrowserMessage,
  noSuchBrowserMessage,
} from "@/relay/messages";
import { browserTool } from "@/tools/browser";

const DEFAULT_IDLE_RELEASE_MS = 10 * 60_000;
const CLEANUP_STEP_TIMEOUT_MS = 1_500;
const DETACH_RPC_TIMEOUT_MS = 3_000;
const CLEANUP_CONCURRENCY = 4;

export const PAUSED_MESSAGE =
  "The user paused Browser MCP. Ask them to click Resume in its popup";
const NO_TAB_MESSAGE =
  "There's no tab yet: use `goto <url>`, or `tab list` and `tab select <id>` to use one of the user's tabs";
const STRICT_NATIVE_CDP_MESSAGE =
  "This command requires Chrome debugger (CDP), which is disabled in strict `native` mode. Use `--mode auto` or `--mode debugger`";

/** How long a step may run before it's abandoned and its tab freed. Tests lower them */
export const stepLimits = { defaultMs: 30_000, headroomMs: 5_000 };
/** How long a step waits for the extension to report the tabs its page opened. Tests change it */
export const openedTabWait = { ms: 5_000 };
/** Idle delay before `auto` mode detaches `chrome.debugger` to clear Chrome's debugging infobar. Tests lower it */
export const autoDetachLimits = { idleMs: DEFAULT_AUTO_DETACH_IDLE_MS };

export const createCommandEngine: CreateCommandEngine = ({
  backend,
  idleReleaseMs = DEFAULT_IDLE_RELEASE_MS,
  log = () => {},
}) => new Engine(backend, idleReleaseMs, log);

type TabLock = { tabId: number | null; release: (() => void) | null };

type CachedTabInfo = CliPageInfo & { updatedAt: number };

type CallContext = {
  io: SessionIO;
  instanceId?: string;
  windowId?: number;
  tabId?: number;
  mode: SessionMode;
  full: boolean;
  bail: boolean;
  signal?: AbortSignal;
  parallel: boolean;
  concurrency: number;
};

const DEFAULT_PARALLEL_CONCURRENCY = 4;
const MAX_PARALLEL_CONCURRENCY = 16;

function isTransientContextError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /Execution context was destroyed|Cannot find context with specified id|No execution context/i.test(
    msg,
  );
}

class Engine implements CommandEngine {
  private sessions = new Map<string, TaskSession>();
  private states = new Map<number, TabState>();
  /** Latest tab metadata observed via zero-CDP native responses */
  private nativeTabCache = new Map<number, CachedTabInfo>();
  /** Per-tab idle auto-detach timers in `auto` mode */
  private autoDetachTimers = new Map<number, NodeJS.Timeout>();
  /** Monotonic activity generation per tab to prevent stale auto-detach races */
  private tabGenerations = new Map<number, number>();
  /** Tabs whose `autoDiscardable` was set to `false` by this engine (restored to `true` on release) */
  private protectedTabs = new Set<number>();
  /** First-seen timestamp for orphan debugger-attached tabs not tracked in `this.states` */
  private orphanAttachedSince = new Map<number, number>();
  /** Tabs that lost prior console/request history via idle auto-detach or mid-session attach */
  private pendingHistoryWarning = new Map<
    number,
    "auto-detach" | "late-attach"
  >();
  /** Calls in flight per session (`session:<id>`) and per tab (`tab:<id>`) */
  private locks = new Map<string, Promise<unknown>>();
  /** Event-driven waiters for asynchronous `tabOpened` reports in Zero-CDP mode */
  private tabOpenedWaiters = new Map<string, Set<() => void>>();
  private sessionInFlight = new Map<string, number>();
  private inFlight = 0;
  private idleTimer: NodeJS.Timeout;
  private cleanupScheduler: CleanupScheduler;

  constructor(
    private backend: BrowserBackend,
    private idleReleaseMs: number,
    private log: (...args: unknown[]) => void,
  ) {
    backend.on("released", ({ tabId }) => {
      this.dropState(tabId);
      this.pruneClosedTabs();
    });
    backend.on("state", ({ tabs }) => {
      this.pruneClosedTabs();
      const now = Date.now();
      for (const tab of tabs) {
        const cached = this.nativeTabCache.get(tab.tabId);
        if (cached && now - cached.updatedAt > 1_500) {
          this.nativeTabCache.set(tab.tabId, {
            tabId: tab.tabId,
            url: tab.url,
            title: tab.title,
            updatedAt: now,
          });
        }
      }
    });
    backend.on("tabOpened", ({ tabId, openerTabId, url, origin }) => {
      const opener = this.states.get(openerTabId);
      if (opener) opener.reportedOpens++;
      const owner =
        [...this.sessions.values()].find((s) => s.current === openerTabId) ??
        [...this.sessions.values()].find((s) => s.ownership.has(openerTabId));
      if (!owner) return;
      const openerOrigin = owner.ownership.originOf(openerTabId);
      // Inherit "ai" ONLY when the opener is an AI tab and the event confirms "ai"
      const childOrigin: TabOrigin =
        openerOrigin === "ai" && origin === "ai" ? "ai" : "user";
      owner.ownership.adopt(tabId, childOrigin);
      void this.backend
        .groupTab(tabId, owner.group, childOrigin)
        .catch(() => {});
      this.protectTab(tabId);
      owner.openedTabs.push({ tabId, url });
      const waiters = this.tabOpenedWaiters.get(owner.id);
      if (waiters) {
        for (const wake of waiters) wake();
      }
    });
    backend.on("tabAssigned", ({ tabId, sessionId }) => {
      if (sessionId) {
        for (const other of this.sessions.values()) {
          if (other.id !== sessionId && other.group.id !== sessionId) {
            if (other.pending === tabId) other.pending = null;
            this.forget(other, tabId);
          }
        }
        const target =
          this.sessions.get(sessionId) ??
          [...this.sessions.values()].find((s) => s.group.id === sessionId);
        if (target) {
          // User dragged tab into this session group: always mark as "user" origin
          target.ownership.assignFromUser(tabId);
          target.pending = tabId;
        }
        return;
      }
      for (const session of this.sessions.values()) {
        if (session.pending === tabId) session.pending = null;
        this.forget(session, tabId);
      }
      if (!this.inUse(tabId)) void this.releaseTab(tabId);
    });

    this.idleTimer = setInterval(
      () => void this.releaseIdle(),
      Math.max(50, Math.min(60_000, idleReleaseMs / 4)),
    );
    this.idleTimer.unref();

    this.cleanupScheduler = new CleanupScheduler({
      backend: this.backend,
      sessions: this.sessions,
      isSessionBusy: (id) => (this.sessionInFlight.get(id) ?? 0) > 0,
      closeSession: (id, opts) => this.closeSession(id, opts),
      reclaimIdleTabs: (id) => this.reclaimIdleSessionTabs(id),
      resolveBrowser: (selector) => {
        try {
          return this.findBrowser(selector);
        } catch {
          return undefined;
        }
      },
      log: this.log,
    });
  }

  tools(sessionId: string) {
    return [browserTool(this.sessions.get(sessionId)?.capabilities ?? [])];
  }

  instructions() {
    return INSTRUCTIONS;
  }

  openSession(info: SessionInfo) {
    const session = createTaskSession(info);
    if (info.instanceId) {
      try {
        const resolved = this.findBrowser(info.instanceId);
        session.browser = resolved.instanceId;
        session.instanceId = resolved.instanceId;
        session.browserChosen = true;
        session.instanceSource = "explicit";
      } catch {
        // Keep the requested instanceId so errors surface clearly on use
        session.browser = info.instanceId;
        session.browserChosen = true;
        session.instanceSource = "explicit";
      }
    }
    this.sessions.set(info.id, session);
  }

  updateSessionIO(sessionId: string, io: SessionIO) {
    const session = this.sessions.get(sessionId);
    if (session) session.io = io;
  }

  listSessions(): SessionSummary[] {
    const now = Date.now();
    return [...this.sessions.values()].map((s) =>
      toSessionSummary(s, now, this.resolvedInstanceSummary(s)),
    );
  }

  getSession(sessionId: string): SessionSummary | undefined {
    const session = this.sessions.get(sessionId);
    return session
      ? toSessionSummary(
          session,
          Date.now(),
          this.resolvedInstanceSummary(session),
        )
      : undefined;
  }

  activeSessionCount(): number {
    return this.sessions.size;
  }

  setSessionInstance(sessionId: string, instance: string): BrowserSummary {
    const session = this.sessions.get(sessionId);
    if (!session) throw new StepError(`Unknown session ${sessionId}`);
    const browser = this.findBrowser(instance);
    session.browser = browser.instanceId;
    session.instanceId = browser.instanceId;
    session.browserChosen = true;
    session.instanceSource = "session";
    return browser;
  }

  async closeSession(
    sessionId: string,
    options?: { reason?: CleanupReason; action?: SessionCleanupAction },
  ): Promise<{ closedTabIds: number[]; ungroupedTabIds: number[] }> {
    const session = this.sessions.get(sessionId);
    if (!session) return { closedTabIds: [], ungroupedTabIds: [] };
    this.sessions.delete(sessionId);

    const trackedTabIds = new Set<number>(session.ownership.tabIds());
    if (session.pending !== null) {
      session.ownership.assignFromUser(session.pending);
      trackedTabIds.add(session.pending);
    }

    const backendTabs = this.backend.tabs();
    const tabsByBrowser = new Map<string, number[]>();
    const mappedTabs = new Set<number>();
    for (const tab of backendTabs) {
      if (tab.sessionId === session.group.id || trackedTabIds.has(tab.tabId)) {
        if (!session.ownership.has(tab.tabId)) {
          // Untracked tab found in this group: treat safely as "user" (never close)
          session.ownership.adopt(tab.tabId, "user");
        }
        trackedTabIds.add(tab.tabId);
        mappedTabs.add(tab.tabId);
        const list = tabsByBrowser.get(tab.browser) ?? [];
        list.push(tab.tabId);
        tabsByBrowser.set(tab.browser, list);
      }
    }
    // Cover newly created native tabs before the extension's debounced `state` event arrives
    for (const tabId of trackedTabIds) {
      if (mappedTabs.has(tabId)) continue;
      const browserId =
        this.backend.browserOfTab?.(tabId) ??
        this.tabBrowser(session) ??
        this.backend.browsers().find((b) => b.default)?.id;
      if (!browserId) continue;
      const list = tabsByBrowser.get(browserId) ?? [];
      list.push(tabId);
      tabsByBrowser.set(browserId, list);
    }

    const tabsToRelease = [...trackedTabIds].filter(
      (tabId) => !this.inUse(tabId),
    );
    await this.runWithConcurrency(
      tabsToRelease,
      CLEANUP_CONCURRENCY,
      async (tabId) => {
        const releaseLock = await this.acquire(`tab:${tabId}`);
        try {
          if (!this.inUse(tabId)) {
            await this.releaseTab(tabId, { skipNativeUnprotect: true });
          }
        } finally {
          releaseLock();
        }
      },
    );

    const closedTabIds: number[] = [];
    const ungroupedTabIds: number[] = [];
    const reason = options?.reason ?? "ended";

    for (const [browserId, browserTabIds] of tabsByBrowser) {
      try {
        const result = await this.backend.cleanupSession({
          browser: browserId,
          sessionId: session.group.id,
          reason,
          ...(options?.action ? { action: options.action } : {}),
        });
        closedTabIds.push(...result.closedTabIds);
        ungroupedTabIds.push(...result.ungroupedTabIds);
      } catch (error) {
        this.log("cleanupSession fallback", browserId, session.id, error);
        const browser = this.backend
          .browsers()
          .find((b) => b.id === browserId || b.instanceId === browserId);
        const action =
          options?.action ??
          browser?.cleanupPolicy?.onSessionEnd ??
          DEFAULT_CLEANUP_ACTION;
        const partition = session.ownership.partitionForCleanup(action);
        const inBrowser = new Set(browserTabIds);
        for (const tabId of partition.closeIds) {
          if (!inBrowser.has(tabId)) continue;
          // CRITICAL INVARIANT: never close any tab unless strictly origin === "ai"
          if (session.ownership.originOf(tabId) !== "ai") continue;
          await this.backend.closeTab(tabId).catch(() => {});
          closedTabIds.push(tabId);
        }
        for (const tabId of partition.ungroupIds) {
          if (!inBrowser.has(tabId)) continue;
          await this.backend.groupTab(tabId, null).catch(() => {});
          ungroupedTabIds.push(tabId);
        }
      }
    }

    const closedSet = new Set(closedTabIds);
    for (const tabId of closedTabIds) {
      this.nativeTabCache.delete(tabId);
      this.protectedTabs.delete(tabId);
    }

    // Restore `autoDiscardable: true` on any preserved/user tabs no longer owned by an active session
    const preservedTabs = [...trackedTabIds].filter(
      (tabId) => !closedSet.has(tabId) && !this.inUse(tabId),
    );
    await this.runWithConcurrency(preservedTabs, CLEANUP_CONCURRENCY, (tabId) =>
      this.unprotectTab(tabId),
    );

    return { closedTabIds, ungroupedTabIds };
  }

  /**
   * Reclaims idle tabs/debuggers for a live connected non-persistent MCP session
   * without removing the session binding itself (so the IDE connection never hits
   * "Unknown session" after 30 minutes of inactivity).
   */
  private async reclaimIdleSessionTabs(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    const trackedTabIds = new Set<number>(session.ownership.tabIds());
    if (session.pending !== null) {
      trackedTabIds.add(session.pending);
    }
    if (trackedTabIds.size === 0) return;

    await this.runWithConcurrency(
      [...trackedTabIds],
      CLEANUP_CONCURRENCY,
      async (tabId) => {
        if (this.locks.has(`tab:${tabId}`)) return;
        const releaseLock = await this.acquire(`tab:${tabId}`);
        try {
          if ((this.sessionInFlight.get(sessionId) ?? 0) > 0) return;
          await this.releaseTab(tabId);
        } finally {
          releaseLock();
        }
      },
    );
  }

  busy() {
    return this.inFlight > 0;
  }

  /** Stops all idle, auto-detach, and cleanup timers */
  dispose() {
    clearInterval(this.idleTimer);
    for (const timer of this.autoDetachTimers.values()) {
      clearTimeout(timer);
    }
    this.autoDetachTimers.clear();
    this.cleanupScheduler.dispose();
  }

  async callTool(
    sessionId: string,
    name: string,
    args: Record<string, unknown> | undefined,
    options?: ToolCallOptions,
  ): Promise<CallToolResult> {
    if (name !== "browser") {
      return formatMcpResult(
        errorOutcome(sessionId, `Unknown tool ${name}`, 2),
      );
    }
    const input = args?.commands;
    if (
      typeof input !== "string" &&
      !(Array.isArray(input) && input.every((line) => typeof line === "string"))
    ) {
      return formatMcpResult(
        errorOutcome(
          sessionId,
          'commands is a string of command lines, e.g. "goto https://example.com\\nsnapshot -i"',
          2,
        ),
      );
    }

    // Optional per-call routing & concurrency overrides from MCP tool arguments or RPC options
    let targetSessionId = sessionId;
    if (typeof args?.session === "string" && args.session.trim()) {
      const requested = args.session.trim();
      targetSessionId = requested;
      if (!this.sessions.has(requested)) {
        const parent = this.sessions.get(sessionId);
        if (parent) {
          this.openSession({
            id: requested,
            group: {
              id: requested,
              name: requested,
              ...(parent.group.clientName
                ? { clientName: parent.group.clientName }
                : {}),
            },
            kind: parent.kind,
            mode: parent.mode,
            persistent: true,
            capabilities: [...parent.capabilities],
            ...(parent.instanceId ? { instanceId: parent.instanceId } : {}),
            io: options?.io ?? parent.io,
          });
        }
      }
    }

    const argInstance =
      typeof args?.instance === "string" && args.instance.trim()
        ? args.instance.trim()
        : undefined;
    const argWindow =
      typeof args?.window === "number" &&
      Number.isInteger(args.window) &&
      args.window > 0
        ? args.window
        : undefined;
    const argTab =
      typeof args?.tab === "number" &&
      Number.isInteger(args.tab) &&
      args.tab > 0
        ? args.tab
        : undefined;
    const argMode =
      args?.mode === "auto" ||
      args?.mode === "native" ||
      args?.mode === "debugger"
        ? (args.mode as SessionMode)
        : undefined;
    const argParallel =
      typeof args?.parallel === "boolean" ? args.parallel : undefined;
    const argConcurrency =
      typeof args?.concurrency === "number" &&
      Number.isFinite(args.concurrency) &&
      args.concurrency >= 1
        ? Math.round(args.concurrency)
        : undefined;

    const outcome = await this.executeCommands(
      targetSessionId,
      { kind: "lines", input },
      {
        bail: true,
        ...(options?.io ? { io: options.io } : {}),
        ...(options?.signal ? { signal: options.signal } : {}),
        ...((options?.instanceId ?? argInstance)
          ? { instanceId: options?.instanceId ?? argInstance }
          : {}),
        ...((options?.windowId ?? argWindow !== undefined)
          ? { windowId: options?.windowId ?? argWindow }
          : {}),
        ...((options?.tabId ?? argTab !== undefined)
          ? { tabId: options?.tabId ?? argTab }
          : {}),
        ...((options?.mode ?? argMode)
          ? { mode: options?.mode ?? argMode }
          : {}),
        ...((options?.parallel ?? argParallel !== undefined)
          ? { parallel: options?.parallel ?? argParallel }
          : {}),
        ...((options?.concurrency ?? argConcurrency !== undefined)
          ? { concurrency: options?.concurrency ?? argConcurrency }
          : {}),
      },
    );
    return formatMcpResult(outcome);
  }

  async runCommands(
    sessionId: string,
    input: CommandInput,
    options?: RunOptions,
  ): Promise<CliRunResult> {
    const run = () => this.executeCommands(sessionId, input, options);
    const outcome =
      options?.showCursor !== undefined
        ? await runWithCursorVisibility(options.showCursor, run)
        : await run();
    return formatCliResult(outcome);
  }

  trackSessionTab(sessionId: string, tabId: number, origin: TabOrigin): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.adopt(session, tabId, origin);
    session.lastCall = Date.now();
  }

  untrackSessionTab(tabId: number): void {
    this.nativeTabCache.delete(tabId);
    for (const session of this.sessions.values()) {
      this.forget(session, tabId);
    }
  }

  touchSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.lastCall = Date.now();
    }
  }

  private async executeCommands(
    sessionId: string,
    input: CommandInput,
    options?: RunOptions,
  ): Promise<RunOutcome> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return errorOutcome(
        sessionId,
        `Unknown session ${sessionId}`,
        1,
        undefined,
        [],
        {
          errorCode: "SESSION_NOT_FOUND",
          retryable: false,
        },
      );
    }

    // Resolve per-call instance override WITHOUT mutating shared `session.browser` outside any lock!
    let callInstanceId: string | undefined;
    if (options?.instanceId) {
      try {
        callInstanceId = this.findBrowser(options.instanceId).instanceId;
      } catch (error) {
        const msg = errorMessage(error);
        return errorOutcome(
          sessionId,
          msg,
          1,
          this.resolvedInstanceId(session),
          [],
          classifyStepError(error, msg),
        );
      }
    }

    const rawSteps = parseCommandInput(input);
    if (!rawSteps.length) {
      return errorOutcome(
        sessionId,
        "No commands. Run `help`",
        2,
        callInstanceId ?? this.resolvedInstanceId(session),
      );
    }

    const { checked, invalid } = checkSteps(
      rawSteps,
      session.capabilities,
      COMMANDS_BY_NAME,
      availableCommands,
    );
    if (invalid.length) {
      const lines = invalid.map(
        (item) => `✗ step ${item.step}: ${item.command} — ${item.error}`,
      );
      const summary = [
        ...lines,
        `Nothing ran: fix ${invalid.length > 1 ? "these lines" : "this line"} and send the call again`,
      ].join("\n");
      return errorOutcome(
        sessionId,
        summary,
        2,
        callInstanceId ?? this.resolvedInstanceId(session),
        invalid.map((item) => ({
          step: item.step,
          command: item.command,
          ok: false,
          printed: [],
          notes: [],
          error: item.error,
          errorCode: "INVALID_ARGS",
          retryable: false,
        })),
        { errorCode: "INVALID_ARGS", retryable: false },
      );
    }

    const priorInFlight = this.sessionInFlight.get(sessionId) ?? 0;
    this.inFlight++;
    this.sessionInFlight.set(sessionId, priorInFlight + 1);
    session.lastCall = Date.now();

    const effectiveMode: SessionMode =
      options?.mode ??
      session.mode ??
      (session.kind === "api" ? "native" : "auto");

    const callCtx: CallContext = {
      io: options?.io ?? session.io,
      instanceId: callInstanceId,
      windowId: options?.windowId,
      tabId: options?.tabId,
      mode: effectiveMode,
      full: Boolean(options?.full),
      bail: options?.bail ?? true,
      signal: options?.signal,
      parallel: Boolean(options?.parallel),
      concurrency: Math.max(
        1,
        Math.min(
          MAX_PARALLEL_CONCURRENCY,
          Math.round(options?.concurrency ?? DEFAULT_PARALLEL_CONCURRENCY),
        ),
      ),
    };

    // Fine-grained concurrency:
    // - Explicit per-call `--tab <id>` or per-step `--tab <id>` on every step, or `parallel: true`:
    //   skip the coarse `session:<id>` mutex and lock ONLY the targeted tab(s), enabling true
    //   parallel multi-tab / multi-window execution within the same session!
    const allStepsExplicitTab = checked.every(
      (step) => step.args.flags.tab !== undefined,
    );
    const skipSessionMutex =
      callCtx.tabId !== undefined ||
      allStepsExplicitTab ||
      (callCtx.parallel && checked.length > 1);
    const defaultContention =
      !skipSessionMutex && session.id === "default" && priorInFlight > 0;

    const releaseSession = skipSessionMutex
      ? null
      : await this.acquire(`session:${session.id}`);
    const tabLock: TabLock = { tabId: null, release: null };
    try {
      if (callCtx.parallel && checked.length > 1) {
        return await this.runParallel(session, checked, callCtx);
      }
      return await this.run(
        session,
        checked,
        tabLock,
        callCtx,
        defaultContention,
      );
    } finally {
      tabLock.release?.();
      releaseSession?.();
      const next = (this.sessionInFlight.get(sessionId) ?? 1) - 1;
      if (next <= 0) this.sessionInFlight.delete(sessionId);
      else this.sessionInFlight.set(sessionId, next);
      this.inFlight--;
    }
  }

  /** Waits for the lock and returns its release */
  private async acquire(key: string): Promise<() => void> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const chained = previous.then(() => mine);
    this.locks.set(key, chained);
    await previous;
    return () => {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    };
  }

  /** Holds the lock of the target tab (explicit override or session's current tab), moving it when tabs change */
  private async lockTab(
    session: TaskSession,
    lock: TabLock,
    explicitTabId?: number | null,
  ) {
    for (;;) {
      const tabId =
        explicitTabId !== undefined ? explicitTabId : this.currentTab(session);
      if (tabId === lock.tabId) return;
      lock.release?.();
      lock.release = null;
      lock.tabId = tabId;
      if (tabId === null) return;
      this.cancelAutoDetach(tabId);
      this.bumpTabGeneration(tabId);
      lock.release = await this.acquire(`tab:${tabId}`);
      if (explicitTabId !== undefined || this.currentTab(session) === tabId) {
        return;
      }
    }
  }

  private effectiveTabId(
    session: TaskSession,
    tabOverride?: number,
  ): number | null {
    if (tabOverride !== undefined) {
      return this.backend.tabClosed(tabOverride) ? null : tabOverride;
    }
    return this.currentTab(session);
  }

  private stepTabOverride(
    args: ParsedArgs,
    callCtx: CallContext,
  ): number | undefined {
    if (args.flags.tab !== undefined) {
      const parsed = Number(args.flags.tab);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    return callCtx.tabId;
  }

  private fastUrl(tabId: number): string | null {
    const state = this.states.get(tabId);
    if (state && !state.page.isClosed()) {
      return state.page.url();
    }
    const cached = this.nativeTabCache.get(tabId);
    if (cached) return cached.url;
    const tab = this.backend.tabs().find((t) => t.tabId === tabId);
    return tab ? tab.url : null;
  }

  private async runParallel(
    session: TaskSession,
    steps: CheckedStep[],
    callCtx: CallContext,
  ): Promise<RunOutcome> {
    const allWithoutBrowser = steps.every((step) => {
      const allow = step.def.allowWithoutBrowser;
      return typeof allow === "function" ? allow(step.args) : !!allow;
    });
    const targetBrowser = callCtx.instanceId ?? this.tabBrowser(session);

    if (!allWithoutBrowser) {
      await this.backend.whenReady?.(
        callCtx.tabId ?? session.current,
        targetBrowser ? { browser: targetBrowser } : undefined,
      );
      const unavailable = this.backend.unavailableReason();
      if (unavailable) {
        return errorOutcome(
          session.id,
          unavailable,
          1,
          callCtx.instanceId ?? this.resolvedInstanceId(session),
          [],
          classifyStepError(undefined, unavailable),
        );
      }
      if (this.backend.paused) {
        return errorOutcome(
          session.id,
          PAUSED_MESSAGE,
          1,
          callCtx.instanceId ?? this.resolvedInstanceId(session),
          [],
          { errorCode: "PAUSED", retryable: true },
        );
      }
      this.backend.noteActivity(session.group.id, targetBrowser);
    }

    const beforeInstance = this.resolveInstanceState(
      session,
      callCtx.instanceId,
    );
    const images: CliImageRef[] = [];
    const results: ExecutedStep[] = Array.from({ length: steps.length });
    const touchedTabs = new Set<number>();
    let failed = false;
    let cancelled = false;
    let sawSyntaxError = false;

    let nextIdx = 0;
    const limit = Math.max(1, Math.min(callCtx.concurrency, steps.length));
    const workers = Array.from({ length: limit }, async () => {
      while (nextIdx < steps.length) {
        if (callCtx.signal?.aborted) {
          cancelled = true;
          failed = true;
          break;
        }
        const idx = nextIdx++;
        const line = steps[idx]!;
        const localTabLock: TabLock = { tabId: null, release: null };
        const notes: string[] = [];
        const printed: string[] = [];
        const stepMeta: StepMeta = {};
        const afterOutputCallbacks: Array<() => void> = [];
        const stepFocusPages = new Set<Page>();
        const stepTab = this.stepTabOverride(line.args, callCtx);
        try {
          const { def, args } = line;
          const { hasPath, hasSave } = this.validateOutputFileFlags(
            def,
            args,
            callCtx.io,
          );
          if (!def.noPage) {
            await this.lockTab(
              session,
              localTabLock,
              stepTab !== undefined ? stepTab : undefined,
            );
          } else if (stepTab !== undefined) {
            await this.lockTab(session, localTabLock, stepTab);
          }

          const tabId = this.effectiveTabId(session, stepTab);
          if (tabId !== null) {
            this.cancelAutoDetach(tabId);
            this.bumpTabGeneration(tabId);
            touchedTabs.add(tabId);
          }
          const state = tabId === null ? undefined : this.states.get(tabId);
          if (state?.abandoned && !state.dialog) await state.finishAbandoned();

          const stepAbort = new AbortController();
          const onOuterAbort = () => stepAbort.abort(callCtx.signal?.reason);
          if (callCtx.signal) {
            if (callCtx.signal.aborted) stepAbort.abort(callCtx.signal.reason);
            else
              callCtx.signal.addEventListener("abort", onOuterAbort, {
                once: true,
              });
          }

          const ctx = this.stepContext(
            session,
            callCtx,
            args,
            printed,
            notes,
            images,
            stepFocusPages,
            def,
            stepAbort.signal,
            hasPath || hasSave,
            stepMeta,
            afterOutputCallbacks,
            stepTab,
            localTabLock,
          );
          try {
            await this.runStep(
              session,
              tabId,
              ctx,
              def.reads
                ? (c) =>
                    this.readAgainIfReattached(
                      session,
                      callCtx,
                      c,
                      def,
                      stepTab,
                      () => {
                        printed.length = 0;
                        notes.length = 0;
                        afterOutputCallbacks.length = 0;
                      },
                    )
                : def.run,
              stepTimeout(def, args),
              stepFocusPages,
              stepAbort,
              stepTab,
            );
          } finally {
            callCtx.signal?.removeEventListener("abort", onOuterAbort);
          }

          if (hasPath || hasSave) {
            await this.writeStepOutputFile(
              callCtx.io,
              def,
              args,
              hasSave,
              printed,
              stepMeta,
            );
          }
          for (const cb of afterOutputCallbacks) cb();
          if (def.name === "reload" && tabId !== null) {
            this.pendingHistoryWarning.delete(tabId);
          }
          results[idx] = {
            step: line.step,
            command: line.echo,
            ok: true,
            printed,
            notes,
            ...stepMeta,
          };
        } catch (error) {
          failed = true;
          if (isSyntaxOrUsageError(error)) sawSyntaxError = true;
          const message = errorMessage(error);
          if (!(error instanceof StepError || isSyntaxOrUsageError(error))) {
            this.log("parallel step failed", line.def.name, error);
          }
          results[idx] = {
            step: line.step,
            command: line.echo,
            ok: false,
            printed,
            notes,
            error: message,
            ...classifyStepError(error, message),
          };
        } finally {
          localTabLock.release?.();
        }
      }
    });

    await Promise.all(workers);

    const executed = results.filter(Boolean);
    if (callCtx.signal?.aborted || executed.length < steps.length) {
      cancelled = true;
      failed = true;
    }
    const endPage = await this.pageInfo(session, callCtx.tabId);
    const pausedNotice = this.pausedDebuggers(session);
    session.lastCall = Date.now();

    if (callCtx.mode === "auto") {
      for (const tabId of touchedTabs) {
        this.scheduleAutoDetachIfAuto(tabId);
      }
    }

    const afterInstance = this.resolveInstanceState(
      session,
      callCtx.instanceId,
    );
    const anyStepSucceeded = executed.some((step) => step.ok);
    const instanceHeader = this.buildInstanceHeader(
      session,
      beforeInstance.instanceId,
      afterInstance,
      allWithoutBrowser,
      false,
      anyStepSucceeded,
    );

    return {
      ok: !failed,
      exitCode: failed ? (sawSyntaxError ? 2 : 1) : 0,
      sessionId: session.id,
      instanceId: afterInstance.instanceId,
      instanceLabel: afterInstance.instanceLabel,
      instanceSource: afterInstance.instanceSource,
      instanceHeader,
      steps: executed,
      totalSteps: steps.length,
      startPage: null,
      endPage,
      pausedNotice,
      images,
      stoppedBy: cancelled ? "cancelled" : null,
      ...(cancelled
        ? {
            error:
              executed.find((s) => !s.ok)?.error ?? "The call was cancelled",
            errorCode: "CANCELLED",
            retryable: true,
          }
        : {}),
      urlNote: null,
    };
  }

  private validateOutputFileFlags(
    def: CommandDef,
    args: ParsedArgs,
    io: SessionIO,
  ): { hasPath: boolean; hasSave: boolean } {
    const supportsOutputFile =
      typeof def.outputFile === "function"
        ? def.outputFile(args)
        : Boolean(def.outputFile);
    const hasPath = Boolean(
      supportsOutputFile && args.flags.path !== undefined,
    );
    const hasSave = Boolean(supportsOutputFile && args.flags.save);
    if (hasPath && hasSave) {
      throw new StepError("Use either --path <file> or --save, not both");
    }
    if (hasPath) {
      const rawPath = args.flags.path;
      if (rawPath === true || rawPath.trim() === "") {
        throw new StepError("--path takes a non-empty file path");
      }
    }
    if ((hasPath || hasSave) && io.supportsWrite === false) {
      throw new StepError(
        "Saving to a file (--path / --save) is not available on this session. Use `--max all` (up to 75,000) or `--offset <N>` inline, or run via CLI/MCP",
      );
    }
    return { hasPath, hasSave };
  }

  private async writeStepOutputFile(
    io: SessionIO,
    def: CommandDef,
    args: ParsedArgs,
    hasSave: boolean,
    printed: string[],
    stepMeta: StepMeta,
  ): Promise<void> {
    const content = printed.join("\n");
    const data = Buffer.from(content, "utf8");
    const bytes = data.byteLength;
    let savedPath: string;
    let lastOutputPath = "";
    if (hasSave) {
      const ext = def.saveExt?.(args) ?? "txt";
      const ts = new Date().toISOString().replace(/[:.]/g, "-");
      const saveDir = process.env.BROWSER_MCP_HOME
        ? path.join(process.env.BROWSER_MCP_HOME, "outputs")
        : path.join(
            tmpdir(),
            `browsermcp-outputs-${process.getuid?.() ?? "user"}`,
          );
      let saved: string | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt++) {
        const rand = randomBytes(6).toString("hex");
        lastOutputPath = path.join(saveDir, `${def.name}-${ts}-${rand}.${ext}`);
        try {
          saved = await io.writeFile(lastOutputPath, data, {
            exclusive: true,
            mode: 0o600,
            dirMode: 0o700,
          });
          break;
        } catch (error) {
          lastError = error;
          if (!/EEXIST/.test(errorMessage(error))) break;
        }
      }
      if (!saved) {
        throw new StepError(
          `Couldn't save ${lastOutputPath}: ${errorMessage(lastError)}. Try an absolute path under /tmp or ~/`,
        );
      }
      savedPath = saved;
    } else {
      lastOutputPath = String(args.flags.path);
      try {
        savedPath = await io.writeFile(lastOutputPath, data);
      } catch (error) {
        throw new StepError(
          `Couldn't save ${lastOutputPath}: ${errorMessage(error)}. Try an absolute path under /tmp or ~/`,
        );
      }
    }
    stepMeta.savedPath = savedPath;
    stepMeta.bytes = bytes;
    const itemSuffix =
      stepMeta.itemCount !== undefined
        ? ` (${stepMeta.itemCount} item${stepMeta.itemCount === 1 ? "" : "s"})`
        : "";
    printed.splice(
      0,
      printed.length,
      `Saved ${bytes} bytes to ${savedPath}${itemSuffix}`,
    );
  }

  private async run(
    session: TaskSession,
    steps: CheckedStep[],
    tabLock: TabLock,
    callCtx: CallContext,
    defaultContention = false,
  ): Promise<RunOutcome> {
    if (callCtx.tabId === undefined) {
      this.takePending(session);
    }

    const allWithoutBrowser = steps.every((step) => {
      const allow = step.def.allowWithoutBrowser;
      return typeof allow === "function" ? allow(step.args) : !!allow;
    });
    const targetBrowser = callCtx.instanceId ?? this.tabBrowser(session);

    if (!allWithoutBrowser) {
      await this.backend.whenReady?.(
        callCtx.tabId ?? session.current,
        targetBrowser ? { browser: targetBrowser } : undefined,
      );
      const unavailable = this.backend.unavailableReason();
      if (unavailable) {
        return errorOutcome(
          session.id,
          unavailable,
          1,
          callCtx.instanceId ?? this.resolvedInstanceId(session),
          [],
          classifyStepError(undefined, unavailable),
        );
      }
      if (this.backend.paused) {
        return errorOutcome(
          session.id,
          PAUSED_MESSAGE,
          1,
          callCtx.instanceId ?? this.resolvedInstanceId(session),
          [],
          { errorCode: "PAUSED", retryable: true },
        );
      }
      this.backend.noteActivity(session.group.id, targetBrowser);
    }

    session.openedTabs = [];
    const executed: ExecutedStep[] = [];
    const images: CliImageRef[] = [];
    const initialTabOverride = callCtx.tabId;
    if (!allWithoutBrowser || initialTabOverride !== undefined) {
      await this.lockTab(
        session,
        tabLock,
        initialTabOverride !== undefined ? initialTabOverride : undefined,
      );
    }
    const startTabId = this.effectiveTabId(session, initialTabOverride);
    const startPage =
      startTabId === null
        ? null
        : {
            tabId: startTabId,
            url: this.fastUrl(startTabId) ?? "",
            title:
              this.nativeTabCache.get(startTabId)?.title ??
              this.backend.tabs().find((t) => t.tabId === startTabId)?.title ??
              "",
          };
    const beforeInstance = this.resolveInstanceState(
      session,
      callCtx.instanceId,
    );
    const hadExplicitSwitch = steps.some(
      (s) =>
        (s.def.name === "instance" || s.def.name === "browser") &&
        s.args.positional[0]?.text === "use",
    );
    let failed = false;
    let sawSyntaxError = false;
    let stoppedBy: string | null = null;
    let urlNote: { stepIndex: number; note: string; url: string } | null = null;
    const touchedTabs = new Set<number>();

    for (const line of steps) {
      if (callCtx.signal?.aborted) {
        failed = true;
        stoppedBy = "cancelled";
        break;
      }
      const notes: string[] = [];
      if (defaultContention && executed.length === 0) {
        notes.push(
          "concurrent calls shared default session; use `session new` + `--session <id>` for lock-free isolation",
        );
      }
      const printed: string[] = [];
      const stepMeta: StepMeta = {};
      const afterOutputCallbacks: Array<() => void> = [];
      const { def, args, echo } = line;
      const stepFocusPages = new Set<Page>();
      const stepTab = this.stepTabOverride(args, callCtx);
      try {
        const { hasPath, hasSave } = this.validateOutputFileFlags(
          def,
          args,
          callCtx.io,
        );

        // Keep tab lock intact across multi-step batches (e.g. `tab select <id>\nwait 300\neval ...`)
        // unless the entire call is browser-free (`allWithoutBrowser`)
        if (!allWithoutBrowser || stepTab !== undefined) {
          await this.lockTab(
            session,
            tabLock,
            stepTab !== undefined ? stepTab : undefined,
          );
        }

        let tabId = this.effectiveTabId(session, stepTab);
        if (tabId !== null) {
          this.cancelAutoDetach(tabId);
          this.bumpTabGeneration(tabId);
          touchedTabs.add(tabId);
        }
        let state = tabId === null ? undefined : this.states.get(tabId);
        if (state?.abandoned && !state.dialog) await state.finishAbandoned();

        const whileDialog =
          typeof def.whileDialog === "function"
            ? def.whileDialog(args)
            : !!def.whileDialog;
        if (state?.dialog && !whileDialog) {
          const stillOpen = await state.isDialogStillOpen();
          if (stillOpen && state.dialog) {
            throw new StepError(
              `${dialogLabel(state.dialog)} is open. Answer it with \`dialog accept\` or \`dialog dismiss\` first`,
            );
          }
          if (state.abandoned) await state.finishAbandoned();
        }

        // Synchronous URL snapshot — zero CDP `page.title()` round-trips between steps!
        const beforeUrl =
          !def.navigates && tabId !== null ? this.fastUrl(tabId) : null;
        const beforeTabId = tabId;
        const errorsBefore = state?.errorCount ?? 0;
        const unreportedBefore = new Map(
          [...this.states.values()].map((s) => [s, s.unreportedOpens]),
        );

        const stepAbort = new AbortController();
        const onOuterAbort = () => stepAbort.abort(callCtx.signal?.reason);
        if (callCtx.signal) {
          if (callCtx.signal.aborted) stepAbort.abort(callCtx.signal.reason);
          else
            callCtx.signal.addEventListener("abort", onOuterAbort, {
              once: true,
            });
        }

        const ctx = this.stepContext(
          session,
          callCtx,
          args,
          printed,
          notes,
          images,
          stepFocusPages,
          def,
          stepAbort.signal,
          hasPath || hasSave,
          stepMeta,
          afterOutputCallbacks,
          stepTab,
          tabLock,
        );
        let dialog: Dialog | null;
        try {
          dialog = await this.runStep(
            session,
            tabId,
            ctx,
            def.reads
              ? (c) =>
                  this.readAgainIfReattached(
                    session,
                    callCtx,
                    c,
                    def,
                    stepTab,
                    () => {
                      printed.length = 0;
                      notes.length = 0;
                      afterOutputCallbacks.length = 0;
                    },
                  )
              : def.run,
            stepTimeout(def, args),
            stepFocusPages,
            stepAbort,
            stepTab,
          );
        } finally {
          callCtx.signal?.removeEventListener("abort", onOuterAbort);
        }

        if (hasPath || hasSave) {
          await this.writeStepOutputFile(
            callCtx.io,
            def,
            args,
            hasSave,
            printed,
            stepMeta,
          );
        }

        for (const cb of afterOutputCallbacks) {
          cb();
        }
        if (def.name === "reload" && tabId !== null) {
          this.pendingHistoryWarning.delete(tabId);
        }

        tabId = this.effectiveTabId(session, stepTab);
        if (tabId !== null) touchedTabs.add(tabId);
        const afterUrl =
          !def.navigates && tabId !== null ? this.fastUrl(tabId) : null;
        if (
          !def.navigates &&
          beforeUrl !== null &&
          afterUrl !== null &&
          beforeTabId === tabId &&
          beforeUrl !== afterUrl
        ) {
          const note = `→ ${shortUrl(afterUrl, beforeUrl)}`;
          notes.push(note);
          urlNote = { stepIndex: executed.length, note, url: afterUrl };
        }

        const afterState = tabId === null ? undefined : this.states.get(tabId);
        if (afterState) {
          await this.waitForOpenedTabs(
            afterState,
            unreportedBefore.get(afterState) ?? 0,
          );
        } else if (
          session.openedTabs.length === 0 &&
          !args.flags["no-settle"] &&
          !callCtx.signal?.aborted &&
          (def.name === "click" ||
            def.name === "press" ||
            def.name === "eval" ||
            (def.name === "fill" && Boolean(args.flags.submit)))
        ) {
          await this.waitForNativeOpenedTabs(
            session,
            def.name === "click" ? 300 : 120,
            callCtx.signal,
          );
        }
        const newlyOpened = session.openedTabs.splice(0);
        if (newlyOpened.length > 0) {
          const openedNotes = await Promise.all(
            newlyOpened.map((opened) =>
              this.openedNote(opened.tabId, opened.url),
            ),
          );
          notes.push(...openedNotes);
        }

        state ??= afterState;
        if (afterState && afterState.page === state?.page) {
          const fresh = afterState.errorCount - errorsBefore;
          if (fresh > 0) {
            notes.push(
              `${fresh} new console error${fresh > 1 ? "s" : ""}: ${truncateLine(afterState.lastError, 120)}`,
            );
          }
        }
        if (dialog) {
          notes.push(
            `${dialogLabel(dialog)} opened. Answer it with \`dialog accept\` or \`dialog dismiss\``,
          );
          stoppedBy = "a dialog is open";
        }

        executed.push({
          step: line.step,
          command: echo,
          ok: true,
          printed,
          notes,
          ...stepMeta,
        });

        if (stoppedBy) break;
      } catch (error) {
        failed = true;
        if (isSyntaxOrUsageError(error)) sawSyntaxError = true;
        const message = errorMessage(error);
        if (!(error instanceof StepError || isSyntaxOrUsageError(error))) {
          this.log("step failed", def.name, error);
        }
        executed.push({
          step: line.step,
          command: echo,
          ok: false,
          printed,
          notes,
          error: message,
          ...classifyStepError(error, message),
        });
        if (callCtx.bail) break;
      }
    }

    const endPage = await this.pageInfo(session, callCtx.tabId);
    const pausedNotice = this.pausedDebuggers(session);
    session.lastCall = Date.now();

    // Schedule per-tab 25s idle auto-detach for tabs attached in `auto` mode
    if (callCtx.mode === "auto") {
      const current = this.effectiveTabId(session, callCtx.tabId);
      if (current !== null) touchedTabs.add(current);
      for (const tabId of touchedTabs) {
        this.scheduleAutoDetachIfAuto(tabId);
      }
    }

    const afterInstance = this.resolveInstanceState(
      session,
      callCtx.instanceId,
    );
    const anyStepSucceeded = executed.some((step) => step.ok);
    const instanceHeader = this.buildInstanceHeader(
      session,
      beforeInstance.instanceId,
      afterInstance,
      allWithoutBrowser,
      hadExplicitSwitch,
      anyStepSucceeded,
    );

    return {
      ok: !failed,
      exitCode: failed ? (sawSyntaxError ? 2 : 1) : 0,
      sessionId: session.id,
      instanceId: afterInstance.instanceId,
      instanceLabel: afterInstance.instanceLabel,
      instanceSource: afterInstance.instanceSource,
      instanceHeader,
      steps: executed,
      totalSteps: steps.length,
      startPage,
      endPage,
      pausedNotice,
      images,
      stoppedBy,
      ...(stoppedBy === "cancelled"
        ? {
            error:
              executed.find((s) => !s.ok)?.error ?? "The call was cancelled",
            errorCode: "CANCELLED",
            retryable: true,
          }
        : {}),
      urlNote,
    };
  }

  private async runStep(
    session: TaskSession,
    tabId: number | null,
    ctx: StepContext,
    run: (ctx: StepContext) => Promise<void>,
    timeoutMs: number,
    stepFocusPages: Set<Page>,
    abortController: AbortController,
    stepTabOverride?: number,
  ): Promise<Dialog | null> {
    let stop = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const openDialog = () => {
        const current = this.effectiveTabId(session, stepTabOverride);
        return current === null ? null : this.states.get(current)?.dialog;
      };
      const existing = openDialog();
      const dialogOpened = (async () => {
        while (!stop) {
          const dialog = openDialog();
          if (dialog && dialog !== existing) return dialog;
          await sleep(50);
        }
        return null;
      })();
      const step = run(ctx).then(() => null);
      step.catch(() => {});
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const err = new StepError(
            `Timed out after ${formatSeconds(timeoutMs)}; the step was abandoned`,
            { code: "TIMEOUT", retryable: true },
          );
          abortController.abort(err);
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      });
      const winner = await Promise.race([
        step,
        dialogOpened.then((d) => d ?? step),
        deadline,
      ]);
      if (winner) {
        const current = this.effectiveTabId(session, stepTabOverride);
        const state = current === null ? undefined : this.states.get(current);
        if (state) state.abandoned = step;
      }
      return winner;
    } finally {
      stop = true;
      clearTimeout(timer);
      for (const page of stepFocusPages) {
        hiddenTabs.releaseFocusEmulation(
          page,
          timedOut ? { immediate: true } : undefined,
        );
      }
      stepFocusPages.clear();
      const activeTabId =
        this.effectiveTabId(session, stepTabOverride) ?? tabId;
      if (timedOut && activeTabId !== null) {
        // Force bounded teardown & debugger release so an orphaned step can never keep
        // 60fps screencast, focus emulation, or a wedged `chrome.debugger` alive.
        const state = this.states.get(activeTabId);
        if (state || this.backend.isClaimed(activeTabId)) {
          await this.releaseTab(activeTabId);
        }
      } else if (tabId !== null) {
        const state = this.states.get(tabId);
        if (state) state.lastUsed = Date.now();
      }
    }
  }

  private hasNativeChannel(): boolean {
    return (
      typeof this.backend.nativeNavigateTab === "function" ||
      typeof this.backend.nativeExecuteScript === "function" ||
      typeof this.backend.nativeInteract === "function" ||
      typeof this.backend.nativeWait === "function" ||
      typeof this.backend.nativeCaptureVisibleTab === "function"
    );
  }

  private targetBrowserForNative(
    session: TaskSession,
    explicitSelector?: string,
  ): BrowserSummary | undefined {
    if (explicitSelector) {
      try {
        return this.findBrowser(explicitSelector);
      } catch {
        return undefined;
      }
    }
    const tabId = this.currentTab(session);
    if (tabId !== null) {
      const tab = this.backend.tabs().find((t) => t.tabId === tabId);
      if (tab) {
        const matched = this.backend
          .browsers()
          .find((b) => b.id === tab.browser || b.instanceId === tab.instanceId);
        if (matched) return matched;
      }
    }
    return this.currentBrowserSummary(session);
  }

  private browserSupportsNativeTabOps(
    session: TaskSession,
    explicitSelector?: string,
  ): boolean {
    if (!this.hasNativeChannel()) return false;
    const browser = this.targetBrowserForNative(session, explicitSelector);
    if (!browser) return false;
    if (browser.capabilities === undefined) return true;
    return browser.capabilities.includes(NATIVE_TAB_OPS_CAPABILITY);
  }

  private browserSupportsNativeCapture(
    session: TaskSession,
    explicitSelector?: string,
  ): boolean {
    if (typeof this.backend.nativeCaptureVisibleTab !== "function") {
      return false;
    }
    const browser = this.targetBrowserForNative(session, explicitSelector);
    if (!browser) return false;
    if (browser.capabilities === undefined) return true;
    return browser.capabilities.includes(NATIVE_CAPTURE_CAPABILITY);
  }

  private browserSupportsWindowOps(
    session: TaskSession,
    explicitSelector?: string,
  ): boolean {
    const browser = this.targetBrowserForNative(session, explicitSelector);
    if (!browser) return false;
    if (browser.capabilities === undefined) {
      return typeof this.backend.nativeCreateWindow === "function";
    }
    return browser.capabilities.includes(WINDOW_OPS_CAPABILITY);
  }

  private cacheNativeTab(tab: NativeTabSummary): void {
    this.nativeTabCache.set(tab.tabId, {
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      updatedAt: Date.now(),
    });
  }

  private buildNativeContext(
    session: TaskSession,
    callCtx: CallContext,
    stepSignal: AbortSignal,
    stepTabOverride?: number,
  ): NativeContext {
    const effectiveMode = callCtx.mode;
    const targetSelector = callCtx.instanceId;
    const hasTabOps = this.browserSupportsNativeTabOps(session, targetSelector);
    const hasCapture = this.browserSupportsNativeCapture(
      session,
      targetSelector,
    );
    const hasWindowOps = this.browserSupportsWindowOps(session, targetSelector);
    const preferred = effectiveMode !== "debugger";
    const strict = effectiveMode === "native";
    const missingNative = (method: string) =>
      new Error(`nativeTabOps not supported (${method})`);

    return {
      available: hasTabOps,
      captureAvailable: hasCapture,
      windowOpsAvailable: hasWindowOps,
      preferred,
      strict,
      requireTabId: () => {
        const tabId = this.effectiveTabId(session, stepTabOverride);
        if (tabId === null) throw new StepError(NO_TAB_MESSAGE);
        return tabId;
      },
      ensureTabForGoto: async (url, timeoutMs, waitUntil?: NativeWaitUntil) => {
        const current = this.effectiveTabId(session, stepTabOverride);
        if (current !== null) {
          return { tabId: current, created: false };
        }
        const targetBrowser = targetSelector ?? this.tabBrowser(session);
        if (
          this.browserSupportsNativeTabOps(session, targetBrowser) &&
          typeof this.backend.nativeCreateTab === "function"
        ) {
          const targetWindowId = callCtx.windowId ?? session.windowId;
          const res = await this.backend.nativeCreateTab({
            url,
            session: session.group,
            instanceId: targetBrowser,
            ...(targetWindowId !== undefined
              ? { windowId: targetWindowId }
              : {}),
            ...(session.groupColor ? { groupColor: session.groupColor } : {}),
            waitUntil: waitUntil ?? "complete",
            ...(timeoutMs !== undefined ? { timeoutMs } : {}),
            signal: stepSignal,
          });
          this.adopt(
            session,
            res.tab.tabId,
            "ai",
            stepTabOverride === undefined,
          );
          this.cacheNativeTab(res.tab);
          this.protectTab(res.tab.tabId);
          return {
            tabId: res.tab.tabId,
            created: true,
            tab: res.tab,
            redirectChain: res.redirectChain,
          };
        }
        throw missingNative("nativeCreateTab");
      },
      navigate: async (tabId, url, timeoutMs, waitUntil?: NativeWaitUntil) => {
        if (
          !this.browserSupportsNativeTabOps(session, targetSelector) ||
          typeof this.backend.nativeNavigateTab !== "function"
        ) {
          throw missingNative("nativeNavigateTab");
        }
        const res = await this.backend.nativeNavigateTab(tabId, {
          url,
          waitUntil: waitUntil ?? "complete",
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          signal: stepSignal,
        });
        this.cacheNativeTab(res.tab);
        return res;
      },
      reload: async (tabId, timeoutMs) => {
        if (
          !this.browserSupportsNativeTabOps(session, targetSelector) ||
          typeof this.backend.nativeReloadTab !== "function"
        ) {
          throw missingNative("nativeReloadTab");
        }
        const res = await this.backend.nativeReloadTab(tabId, {
          waitUntil: "complete",
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          signal: stepSignal,
        });
        this.cacheNativeTab(res.tab);
        return res;
      },
      getTab: async (tabId) => {
        if (
          !this.browserSupportsNativeTabOps(session, targetSelector) ||
          typeof this.backend.nativeGetTab !== "function"
        ) {
          throw missingNative("nativeGetTab");
        }
        const tab = await this.backend.nativeGetTab(tabId);
        this.cacheNativeTab(tab);
        return tab;
      },
      activateTab:
        typeof this.backend.nativeActivateTab === "function"
          ? (tabId, options) => this.backend.nativeActivateTab!(tabId, options)
          : undefined,
      executeScript: async (tabId, options) => {
        if (
          !this.browserSupportsNativeTabOps(session, targetSelector) ||
          typeof this.backend.nativeExecuteScript !== "function"
        ) {
          throw missingNative("nativeExecuteScript");
        }
        return this.backend.nativeExecuteScript(tabId, {
          ...options,
          signal: stepSignal,
        });
      },
      interact: async (tabId, options) => {
        if (
          !this.browserSupportsNativeTabOps(session, targetSelector) ||
          typeof this.backend.nativeInteract !== "function"
        ) {
          throw missingNative("nativeInteract");
        }
        return this.backend.nativeInteract(tabId, {
          ...options,
          signal: stepSignal,
        });
      },
      wait: async (tabId, options) => {
        if (
          !this.browserSupportsNativeTabOps(session, targetSelector) ||
          typeof this.backend.nativeWait !== "function"
        ) {
          throw missingNative("nativeWait");
        }
        const res = await this.backend.nativeWait(tabId, {
          ...options,
          signal: stepSignal,
        });
        if (res.tab) this.cacheNativeTab(res.tab);
        return res;
      },
      netArm:
        typeof this.backend.nativeNetArm === "function"
          ? (tabId, config) => this.backend.nativeNetArm!(tabId, config)
          : undefined,
      netRead:
        typeof this.backend.nativeNetRead === "function"
          ? (tabId, options) => this.backend.nativeNetRead!(tabId, options)
          : undefined,
      netClear:
        typeof this.backend.nativeNetClear === "function"
          ? (tabId, options) => this.backend.nativeNetClear!(tabId, options)
          : undefined,
      captureVisibleTab: (tabId, options) => {
        if (
          !this.browserSupportsNativeCapture(session, targetSelector) ||
          typeof this.backend.nativeCaptureVisibleTab !== "function"
        ) {
          return null;
        }
        return this.backend.nativeCaptureVisibleTab(tabId, options);
      },
      protectTab: async (tabId) => {
        this.protectTab(tabId);
      },
    };
  }

  private stepContext(
    session: TaskSession,
    callCtx: CallContext,
    args: StepContext["args"],
    printed: string[],
    notes: string[],
    images: CliImageRef[],
    stepFocusPages: Set<Page>,
    def: CommandDef,
    signal: AbortSignal,
    savingToFile: boolean,
    stepMeta: StepMeta,
    afterOutputCallbacks: Array<() => void>,
    stepTabOverride: number | undefined,
    heldTabLock: TabLock,
  ): StepContext {
    const effectiveMode = callCtx.mode;
    const effectiveBrowser = callCtx.instanceId ?? this.tabBrowser(session);
    let attachedTabId: number | null = null;
    const acquireTabState = async (): Promise<TabState> => {
      const currentId = this.effectiveTabId(session, stepTabOverride);
      const hadStateBefore = currentId !== null && this.states.has(currentId);
      const state = await this.tabState(
        session,
        effectiveMode,
        stepTabOverride,
      );
      attachedTabId = state.tabId;
      if (!hadStateBefore && !this.pendingHistoryWarning.has(state.tabId)) {
        const url = state.page.url();
        if (url && url !== "about:blank") {
          this.pendingHistoryWarning.set(state.tabId, "late-attach");
        }
      }
      // Enable focus emulation on demand ONLY for non-read commands acting on background tabs;
      // foreground tabs & read-only commands stay clean, while screenshots & pointer actions
      // manage their own `withFocusEmulation` / `ensureVisible` scopes.
      if (!def.reads && !stepFocusPages.has(state.page)) {
        const tabMeta = this.backend
          .tabs()
          .find((t) => t.tabId === state.tabId);
        if (tabMeta?.active === false) {
          stepFocusPages.add(state.page);
          await hiddenTabs.acquireFocusEmulation(state.page);
        }
      }
      return state;
    };

    const closeSingleAiTab = async (id: number) => {
      const needsLock = heldTabLock.tabId !== id;
      const releaseLock = needsLock ? await this.acquire(`tab:${id}`) : null;
      try {
        await this.releaseTab(id);
        await this.backend.closeTab(id);
        this.nativeTabCache.delete(id);
        for (const other of this.sessions.values()) this.forget(other, id);
      } finally {
        releaseLock?.();
      }
    };

    return {
      args,
      io: callCtx.io,
      capabilities: session.capabilities,
      mode: effectiveMode,
      full: callCtx.full,
      savingToFile,
      signal,
      native: this.buildNativeContext(
        session,
        callCtx,
        signal,
        stepTabOverride,
      ),
      print: (text) => printed.push(text),
      note: (text) => notes.push(text),
      setMeta: (patch) => {
        Object.assign(stepMeta, patch);
      },
      consumeAttachWarning: () => {
        if (attachedTabId === null) return undefined;
        const kind = this.pendingHistoryWarning.get(attachedTabId);
        if (!kind) return undefined;
        this.pendingHistoryWarning.delete(attachedTabId);
        return kind === "auto-detach"
          ? "debugger re-attached after idle auto-detach; earlier console/request history was reset — run `reload` or use `--mode debugger`"
          : "debugger attached just now; requests and console entries before attach weren't captured — run `reload` to record from page load, or use `--mode debugger`";
      },
      onAfterOutput: (cb) => {
        afterOutputCallbacks.push(cb);
      },
      image: (data, mimeType, savedPath) => {
        if (images.length >= MAX_IMAGES) {
          notes.push(
            `image left out: at most ${MAX_IMAGES} per response, so take more in another call`,
          );
          return;
        }
        images.push({
          mimeType,
          data: data.toString("base64"),
          ...(savedPath ? { savedPath } : {}),
        });
      },
      page: async () => (await acquireTabState()).page,
      tab: () => acquireTabState(),
      currentTabId: () => this.effectiveTabId(session, stepTabOverride),
      isTabActive: () => {
        const id = this.effectiveTabId(session, stepTabOverride);
        if (id === null) return false;
        return this.backend.tabs().find((t) => t.tabId === id)?.active === true;
      },
      isCdpAttached: () => {
        const id = this.effectiveTabId(session, stepTabOverride);
        if (id === null) return false;
        return this.states.has(id) || this.backend.isClaimed(id);
      },
      pageForGoto: async () => {
        if (effectiveMode === "native") {
          throw new StepError(STRICT_NATIVE_CDP_MESSAGE);
        }
        if (this.effectiveTabId(session, stepTabOverride) === null) {
          const targetWindowId = callCtx.windowId ?? session.windowId;
          const tabId = await this.backend.createTab({
            session: session.group,
            browser: effectiveBrowser,
            ...(targetWindowId !== undefined
              ? { windowId: targetWindowId }
              : {}),
          });
          this.adopt(session, tabId, "ai", stepTabOverride === undefined);
          this.protectTab(tabId);
        }
        return (await acquireTabState()).page;
      },
      internalCdp: async () => {
        const state = await acquireTabState();
        if (!state.internalCdp) {
          state.internalCdp = await this.backend.cdpSession(state.tabId);
          state.watchCdp(state.internalCdp);
        }
        return state.internalCdp;
      },
      agentCdp: async () => {
        const state = await acquireTabState();
        state.cdp ??= newCdpState(await this.backend.cdpSession(state.tabId));
        return state.cdp;
      },
      tabs: {
        list: (filters) => this.listTabs(session, filters),
        create: async (url, instance, tabOpts) => {
          const targetBrowser = instance
            ? this.findBrowser(instance).instanceId
            : effectiveBrowser;
          const targetWindowId =
            tabOpts?.windowId ??
            (tabOpts?.newWindow
              ? undefined
              : (callCtx.windowId ?? session.windowId));
          // Zero-CDP native tab creation in `auto` and `native` modes when extension advertises `nativeTabOps`
          if (
            effectiveMode !== "debugger" &&
            this.browserSupportsNativeTabOps(session, targetBrowser) &&
            typeof this.backend.nativeCreateTab === "function"
          ) {
            try {
              const res = await this.backend.nativeCreateTab({
                url,
                session: session.group,
                instanceId: targetBrowser,
                ...(targetWindowId !== undefined
                  ? { windowId: targetWindowId }
                  : {}),
                ...(tabOpts?.newWindow ? { newWindow: true } : {}),
                ...(tabOpts?.active !== undefined
                  ? { active: tabOpts.active }
                  : {}),
                ...(session.groupColor
                  ? { groupColor: session.groupColor }
                  : {}),
                waitUntil: url ? "complete" : "none",
                timeoutMs: 30_000,
                signal,
              });
              this.adopt(
                session,
                res.tab.tabId,
                "ai",
                stepTabOverride === undefined,
              );
              this.cacheNativeTab(res.tab);
              this.protectTab(res.tab.tabId);
              return res.tab.tabId;
            } catch (error) {
              if (effectiveMode !== "auto" || !isNativeFallbackError(error)) {
                throw error;
              }
            }
          }
          const tabId = await this.backend.createTab({
            ...(url && effectiveMode === "native" ? { url } : {}),
            session: session.group,
            browser: targetBrowser,
            ...(targetWindowId !== undefined
              ? { windowId: targetWindowId }
              : {}),
            ...(tabOpts?.newWindow ? { newWindow: true } : {}),
            ...(tabOpts?.active !== undefined
              ? { active: tabOpts.active }
              : {}),
          });
          this.adopt(session, tabId, "ai", stepTabOverride === undefined);
          this.protectTab(tabId);
          if (url && effectiveMode !== "native") {
            const page = (await acquireTabState()).page;
            await page.goto(url, { waitUntil: "commit", timeout: 30_000 });
            await waitForLoad(page, undefined, signal);
          }
          return tabId;
        },
        browserOf: (tabId) => {
          const tab = this.backend.tabs().find((t) => t.tabId === tabId);
          if (!tab || !this.severalBrowsers()) return undefined;
          return this.backend
            .browsers()
            .find(
              (b) => b.id === tab.browser || b.instanceId === tab.instanceId,
            )?.label;
        },
        select: async (tabId) => {
          const tab = await this.backend.findTab(tabId);
          if (!tab) {
            throw new StepError(`There's no tab ${tabId}. Run \`tab list\``);
          }
          const keepAi = session.ownership.originOf(tabId) === "ai";
          const nextOrigin: TabOrigin = keepAi ? "ai" : "user";
          if (tab.sessionId !== session.group.id && !tab.pinned) {
            await this.backend.groupTab(tabId, session.group, nextOrigin);
          }
          const prevBrowser = session.browser;
          this.adopt(session, tabId, nextOrigin, true);
          if (
            prevBrowser &&
            tab.instanceId &&
            prevBrowser !== tab.instanceId &&
            prevBrowser !== tab.browser
          ) {
            notes.push(`switched instance to ${tab.instanceId}`);
          }
        },
        activate: async (tabId, opts) => {
          const tab = await this.backend.findTab(tabId);
          if (!tab) {
            throw new StepError(`There's no tab ${tabId}. Run \`tab list\``);
          }
          if (typeof this.backend.nativeActivateTab === "function") {
            const res = await this.backend.nativeActivateTab(tabId, {
              focusWindow: opts?.focusWindow ?? false,
            });
            this.cacheNativeTab(res.tab);
          } else {
            await this.backend.activateTab(tabId);
          }
        },
        close: async (tabId) => {
          const id = tabId ?? this.effectiveTabId(session, stepTabOverride);
          if (id === null) throw new StepError("There's no current tab");
          if (!session.ownership.canClose(id)) {
            throw new StepError(
              `Tab ${id} isn't one you opened, so it stays open. Switch away with \`tab select <id>\``,
            );
          }
          await closeSingleAiTab(id);
        },
        closeAllAi: async () => {
          const aiIds = session.ownership.aiTabIds();
          const closedTabIds: number[] = [];
          await this.runWithConcurrency(
            aiIds,
            CLEANUP_CONCURRENCY,
            async (id) => {
              if (!session.ownership.canClose(id)) return;
              await closeSingleAiTab(id);
              closedTabIds.push(id);
            },
          );
          return { closedTabIds };
        },
      },
      windows: {
        list: (opts) =>
          this.listWindows(session, opts?.instance ?? callCtx.instanceId),
        create: async (opts) => {
          if (typeof this.backend.nativeCreateWindow !== "function") {
            throw new StepError(
              "Creating windows requires an extension with windowOps capability",
            );
          }
          const targetBrowser = opts?.instance
            ? this.findBrowser(opts.instance).instanceId
            : effectiveBrowser;
          const res = await this.backend.nativeCreateWindow({
            ...(opts?.url ? { url: opts.url } : {}),
            ...(targetBrowser ? { instanceId: targetBrowser } : {}),
            focused: opts?.focused ?? false,
            state: opts?.state ?? "normal",
            sessionId: session.group.id,
            groupTitle: session.group.name,
            ...(session.groupColor ? { groupColor: session.groupColor } : {}),
            waitUntil: opts?.url ? "complete" : "none",
            timeoutMs: 30_000,
            signal,
          });
          if (res.tab) {
            this.adopt(
              session,
              res.tab.tabId,
              "ai",
              stepTabOverride === undefined,
            );
            this.cacheNativeTab(res.tab);
            this.protectTab(res.tab.tabId);
          }
          return res;
        },
        focus: async (windowId, opts) => {
          if (typeof this.backend.nativeUpdateWindow !== "function") {
            throw new StepError(
              "Updating windows requires an extension with windowOps capability",
            );
          }
          const targetBrowser = opts?.instance
            ? this.findBrowser(opts.instance).instanceId
            : effectiveBrowser;
          await this.backend.nativeUpdateWindow(windowId, {
            ...(targetBrowser ? { instanceId: targetBrowser } : {}),
            focused: true,
          });
        },
        close: async (windowId, opts) => {
          if (typeof this.backend.nativeCloseWindow !== "function") {
            throw new StepError(
              "Closing windows requires an extension with windowOps capability",
            );
          }
          const targetBrowser = opts?.instance
            ? this.findBrowser(opts.instance).instanceId
            : effectiveBrowser;
          const res = await this.backend.nativeCloseWindow(windowId, {
            ...(targetBrowser ? { instanceId: targetBrowser } : {}),
            forceAiOnly: opts?.forceAiOnly ?? true,
          });
          for (const closedId of res.closedTabIds ?? []) {
            this.nativeTabCache.delete(closedId);
            for (const other of this.sessions.values()) {
              this.forget(other, closedId);
            }
          }
          return res;
        },
      },
      instances: {
        several: () => this.severalBrowsers(),
        list: () => this.listBrowsers(session),
        use: (selector) => this.setSessionInstance(session.id, selector),
        current: () =>
          this.resolveInstanceState(session, callCtx.instanceId).browser,
        defaultInfo: () => this.defaultInstanceRecord(),
        setDefault: async (selector) => {
          if (typeof this.backend.setDefaultInstance !== "function") {
            throw new StepError(
              "Setting a global default instance is not supported by this backend",
            );
          }
          const targetId =
            selector === null ? null : this.findBrowser(selector).instanceId;
          return this.backend.setDefaultInstance(targetId, {
            updatedBy: session.kind === "cli" ? "cli" : "mcp",
          });
        },
      },
      sessions: {
        list: () => this.listSessions(),
        current: () =>
          toSessionSummary(
            session,
            Date.now(),
            this.resolvedInstanceSummary(session),
          ),
        gc: async () => {
          const aiIds = session.ownership.aiTabIds();
          const closedTabIds: number[] = [];
          await this.runWithConcurrency(
            aiIds,
            CLEANUP_CONCURRENCY,
            async (id) => {
              if (!session.ownership.canClose(id)) return;
              await closeSingleAiTab(id);
              closedTabIds.push(id);
            },
          );
          const closedWindowIds: number[] = [];
          if (
            typeof this.backend.nativeListWindows === "function" &&
            typeof this.backend.nativeCloseWindow === "function"
          ) {
            const wins = await this.backend
              .nativeListWindows(
                effectiveBrowser ? { instanceId: effectiveBrowser } : undefined,
              )
              .catch(() => []);
            for (const win of wins) {
              if (win.aiOwned && win.tabCount === 0) {
                const closed = await this.backend
                  .nativeCloseWindow(win.windowId, {
                    instanceId: win.instanceId,
                    forceAiOnly: true,
                  })
                  .catch(() => null);
                if (closed?.closed) closedWindowIds.push(win.windowId);
              }
            }
          }
          return { closedTabIds, closedWindowIds };
        },
      },
    };
  }

  // --- Auto-Detach (`auto` mode) & Discard Protection ---

  private bumpTabGeneration(tabId: number): number {
    const next = (this.tabGenerations.get(tabId) ?? 0) + 1;
    this.tabGenerations.set(tabId, next);
    return next;
  }

  private protectTab(tabId: number): void {
    if (this.protectedTabs.has(tabId)) return;
    this.protectedTabs.add(tabId);
    void this.backend
      .protectTab?.(tabId, { autoDiscardable: false })
      .catch(() => {
        this.protectedTabs.delete(tabId);
      });
  }

  private async unprotectTab(tabId: number): Promise<void> {
    if (!this.protectedTabs.delete(tabId)) return;
    if (this.backend.tabClosed(tabId)) return;
    await this.withBoundedTimeout(
      this.backend
        .protectTab?.(tabId, { autoDiscardable: true })
        .catch(() => {}),
      CLEANUP_STEP_TIMEOUT_MS,
    );
  }

  private async withBoundedTimeout<T>(
    promise: Promise<T> | undefined,
    timeoutMs: number,
  ): Promise<T | undefined> {
    if (!promise) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async runWithConcurrency<T>(
    items: T[],
    concurrency: number,
    fn: (item: T) => Promise<void>,
  ): Promise<void> {
    if (!items.length) return;
    const limit = Math.max(1, Math.min(concurrency, items.length));
    let index = 0;
    const workers = Array.from({ length: limit }, async () => {
      while (index < items.length) {
        const current = items[index++]!;
        await fn(current).catch((error) => {
          this.log("concurrent cleanup item failed", error);
        });
      }
    });
    await Promise.all(workers);
  }

  private cancelAutoDetach(tabId: number): void {
    const timer = this.autoDetachTimers.get(tabId);
    if (timer) {
      clearTimeout(timer);
      this.autoDetachTimers.delete(tabId);
    }
  }

  private isOwnedByDebuggerSession(tabId: number): boolean {
    for (const s of this.sessions.values()) {
      if (
        s.mode === "debugger" &&
        (s.current === tabId || s.ownership.has(tabId))
      ) {
        return true;
      }
    }
    return false;
  }

  private scheduleAutoDetachIfAuto(tabId: number): void {
    this.cancelAutoDetach(tabId);
    if (!this.states.has(tabId)) return;
    if (this.isOwnedByDebuggerSession(tabId)) return;
    const delayMs = autoDetachLimits.idleMs;
    if (!Number.isFinite(delayMs) || delayMs <= 0) return;

    const expectedGen = this.tabGenerations.get(tabId) ?? 0;
    const timer = setTimeout(() => {
      void this.autoDetachTab(tabId, expectedGen);
    }, delayMs);
    timer.unref();
    this.autoDetachTimers.set(tabId, timer);
  }

  private async autoDetachTab(
    tabId: number,
    expectedGen: number,
  ): Promise<void> {
    this.autoDetachTimers.delete(tabId);
    if ((this.tabGenerations.get(tabId) ?? 0) !== expectedGen) return;
    if (this.isOwnedByDebuggerSession(tabId)) return;
    if (!this.states.has(tabId)) return;

    // If a command currently holds the tab lock, reschedule instead of dropping the timer
    if (this.locks.has(`tab:${tabId}`)) {
      this.scheduleAutoDetachIfAuto(tabId);
      return;
    }

    const releaseLock = await this.acquire(`tab:${tabId}`);
    try {
      // Re-verify under the lock so a concurrent command that started right before acquire is never killed
      if ((this.tabGenerations.get(tabId) ?? 0) !== expectedGen) return;
      if (this.isOwnedByDebuggerSession(tabId)) return;
      const state = this.states.get(tabId);
      if (!state) return;
      if (hasActiveCdpState(state.cdp)) return;

      // Preserve last known URL/title before dropping Playwright Page
      if (!state.page.isClosed()) {
        const title = await Promise.race([
          state.page.title().catch(() => ""),
          new Promise<string>((resolve) => {
            const t = setTimeout(() => resolve(""), 500);
            t.unref?.();
          }),
        ]);
        this.nativeTabCache.set(tabId, {
          tabId,
          url: state.page.url(),
          title,
          updatedAt: Date.now(),
        });
      }

      this.log("auto-detaching idle tab debugger", tabId);
      this.pendingHistoryWarning.set(tabId, "auto-detach");
      this.dropState(tabId, { keepFocusCleanup: true });
      if (state.cdp) {
        await this.withBoundedTimeout(
          cleanupCdp(state.cdp),
          CLEANUP_STEP_TIMEOUT_MS,
        );
      }
      await this.withBoundedTimeout(
        hiddenTabs.onRelease(state.internalCdp, state.page),
        CLEANUP_STEP_TIMEOUT_MS,
      );
      await this.withBoundedTimeout(
        state.internalCdp?.detach().catch(() => {}),
        CLEANUP_STEP_TIMEOUT_MS,
      );

      let detachedViaBackend = false;
      if (typeof this.backend.releaseTabDebugger === "function") {
        await this.withBoundedTimeout(
          this.backend
            .releaseTabDebugger(tabId, { reason: "idle-auto-detach" })
            .catch((error) => {
              this.log("releaseTabDebugger failed", tabId, error);
            }),
          DETACH_RPC_TIMEOUT_MS,
        );
        detachedViaBackend = true;
      } else if (this.backend.isClaimed(tabId)) {
        await this.withBoundedTimeout(
          this.backend.release(tabId).catch((error) => {
            this.log("auto-detach release failed", tabId, error);
          }),
          DETACH_RPC_TIMEOUT_MS,
        );
        detachedViaBackend = true;
      }

      // Extension-side detach already safely restores `autoDiscardable` for tabs it modified;
      // only issue `protectTab(..., { autoDiscardable: true })` when no backend detach ran.
      if (!detachedViaBackend) {
        await this.unprotectTab(tabId);
      }
    } finally {
      releaseLock();
    }
  }

  // --- Tabs ---

  private currentTab(session: TaskSession): number | null {
    if (session.current !== null && this.backend.tabClosed(session.current)) {
      this.forget(session, session.current);
    }
    return session.current;
  }

  private takePending(session: TaskSession) {
    const tabId = session.pending;
    session.pending = null;
    if (tabId === null) return;
    if (this.backend.tabClosed(tabId)) {
      this.forget(session, tabId);
      return;
    }
    this.adopt(session, tabId, "user");
  }

  private adopt(
    session: TaskSession,
    tabId: number,
    origin: TabOrigin,
    updateCurrent = true,
  ) {
    session.ownership.adopt(tabId, origin);
    if (updateCurrent) {
      session.current = tabId;
    }
    const tab = this.backend.tabs().find((t) => t.tabId === tabId);
    if (tab) {
      const nextBrowser = tab.instanceId || tab.browser;
      const sameBrowser =
        session.browser === nextBrowser || session.browser === tab.browser;
      if (session.browser && !sameBrowser) {
        session.instanceSource = undefined;
        session.browserChosen = false;
      }
      session.browser = nextBrowser;
    }
  }

  // --- Instances / Browsers ---

  private severalBrowsers() {
    return this.backend.browsers().filter((b) => b.connected).length > 1;
  }

  private defaultInstanceRecord(): DefaultInstanceRecord | null {
    if (typeof this.backend.getDefaultInstance === "function") {
      return this.backend.getDefaultInstance();
    }
    const def =
      this.backend.browsers().find((b) => b.isDefault) ??
      this.backend.browsers().find((b) => b.default);
    if (!def) return null;
    return {
      instanceId: def.instanceId,
      browserName: def.label,
      online: def.connected,
    };
  }

  private resolveInstanceState(
    session: TaskSession,
    callInstanceId?: string,
  ): {
    browser?: BrowserSummary;
    instanceId?: string;
    instanceLabel?: string;
    instanceSource?: InstanceResolutionSource;
    offlineDefaultInstanceId?: string;
  } {
    const browsers = this.backend.browsers();
    if (callInstanceId) {
      const match = browsers.find(
        (b) => b.instanceId === callInstanceId || b.id === callInstanceId,
      );
      return {
        browser: match,
        instanceId: match?.instanceId ?? callInstanceId,
        instanceLabel: match?.label,
        instanceSource: "explicit",
      };
    }
    const resolvedDefault = this.backend.resolveDefaultBrowser?.();
    const defRecord = this.backend.getDefaultInstance?.();

    const ownSelector = this.sessionOwnBrowser(session) ?? session.instanceId;
    if (ownSelector) {
      const match = browsers.find(
        (b) => b.instanceId === ownSelector || b.id === ownSelector,
      );
      const isPinnedToSession =
        session.browserChosen ||
        session.instanceSource === "explicit" ||
        session.instanceSource === "session";
      if (isPinnedToSession) {
        return {
          browser: match,
          instanceId: match?.instanceId ?? ownSelector,
          instanceLabel: match?.label,
          instanceSource: session.instanceSource ?? "session",
        };
      }
      if (
        resolvedDefault &&
        match &&
        ((resolvedDefault.instanceId &&
          match.instanceId === resolvedDefault.instanceId) ||
          match.id === resolvedDefault.browserId)
      ) {
        return {
          browser: match,
          instanceId: match.instanceId,
          instanceLabel: match.label ?? resolvedDefault.name,
          instanceSource: resolvedDefault.source,
          ...(resolvedDefault.offlineDefaultInstanceId
            ? {
                offlineDefaultInstanceId:
                  resolvedDefault.offlineDefaultInstanceId,
              }
            : {}),
        };
      }
      const offlineDefaultInstanceId =
        defRecord?.instanceId &&
        defRecord.online === false &&
        defRecord.instanceId !== match?.instanceId
          ? defRecord.instanceId
          : undefined;
      const isGlobalDefault =
        Boolean(match?.isDefault) ||
        (defRecord?.instanceId != null
          ? defRecord.instanceId === match?.instanceId
          : Boolean(match?.default));
      return {
        browser: match,
        instanceId: match?.instanceId ?? ownSelector,
        instanceLabel: match?.label,
        instanceSource: offlineDefaultInstanceId
          ? "fallback"
          : isGlobalDefault
            ? "default"
            : "fallback",
        ...(offlineDefaultInstanceId ? { offlineDefaultInstanceId } : {}),
      };
    }

    if (resolvedDefault) {
      const match = browsers.find(
        (b) =>
          (resolvedDefault.instanceId &&
            b.instanceId === resolvedDefault.instanceId) ||
          b.id === resolvedDefault.browserId,
      );
      return {
        browser: match,
        instanceId:
          match?.instanceId ??
          resolvedDefault.instanceId ??
          resolvedDefault.browserId,
        instanceLabel: match?.label ?? resolvedDefault.name,
        instanceSource: resolvedDefault.source,
        offlineDefaultInstanceId: resolvedDefault.offlineDefaultInstanceId,
      };
    }

    const fallback =
      browsers.find((b) => b.isDefault && b.usable) ??
      browsers.find((b) => b.default) ??
      browsers.find((b) => b.usable) ??
      browsers[0];
    if (!fallback) return {};
    const offlineDefaultInstanceId =
      defRecord?.instanceId &&
      defRecord.online === false &&
      defRecord.instanceId !== fallback.instanceId
        ? defRecord.instanceId
        : undefined;
    return {
      browser: fallback,
      instanceId: fallback.instanceId,
      instanceLabel: fallback.label,
      instanceSource: offlineDefaultInstanceId
        ? "fallback"
        : fallback.isDefault || fallback.default
          ? "default"
          : "fallback",
      offlineDefaultInstanceId,
    };
  }

  private resolvedInstanceSummary(session: TaskSession) {
    const state = this.resolveInstanceState(session);
    return {
      instanceId: state.instanceId,
      instanceLabel: state.instanceLabel,
      instanceSource: state.instanceSource,
    };
  }

  private resolvedInstanceId(session: TaskSession): string | undefined {
    return this.resolveInstanceState(session).instanceId;
  }

  private currentBrowserSummary(
    session: TaskSession,
  ): BrowserSummary | undefined {
    return this.resolveInstanceState(session).browser;
  }

  private sessionOwnBrowser(session: TaskSession): string | undefined {
    if (!session.browser) return undefined;
    const browser = this.backend
      .browsers()
      .find(
        (other) =>
          other.instanceId === session.browser || other.id === session.browser,
      );
    if (!browser) return session.browserChosen ? session.browser : undefined;
    return browser.usable || session.browserChosen
      ? browser.instanceId
      : undefined;
  }

  private tabBrowser(session: TaskSession): string | undefined {
    const own = this.sessionOwnBrowser(session);
    if (own) return own;
    const resolvedDefault = this.backend.resolveDefaultBrowser?.();
    return resolvedDefault?.instanceId ?? resolvedDefault?.browserId;
  }

  private buildInstanceHeader(
    session: TaskSession,
    beforeInstanceId: string | undefined,
    after: ReturnType<Engine["resolveInstanceState"]>,
    allWithoutBrowser: boolean,
    hadExplicitSwitch: boolean,
    anyStepSucceeded: boolean,
  ): string | null {
    if (allWithoutBrowser && !hadExplicitSwitch) return null;
    const cur = after.browser;
    if (!cur) return null;

    const connected = this.backend.browsers().filter((b) => b.connected);
    const hasOfflineFallback = Boolean(after.offlineDefaultInstanceId);
    const isMultiBrowser = connected.length >= 2;
    const switched =
      hadExplicitSwitch ||
      (beforeInstanceId !== undefined && beforeInstanceId !== cur.instanceId);
    const firstHit = anyStepSucceeded && session.announcedInstanceId === null;

    if (!hasOfflineFallback && !isMultiBrowser && !switched && !firstHit) {
      return null;
    }

    if (anyStepSucceeded || hadExplicitSwitch) {
      session.announcedInstanceId = cur.instanceId;
    }

    const defRecord = this.defaultInstanceRecord();
    const isGlobalDefault =
      Boolean(cur.isDefault) ||
      (defRecord?.instanceId != null &&
        defRecord.instanceId === cur.instanceId) ||
      (cur.default && after.instanceSource === "default");

    const tags: string[] = [];
    if (
      after.instanceSource === "explicit" ||
      after.instanceSource === "session"
    ) {
      tags.push("session");
    } else if (after.instanceSource === "fallback") {
      tags.push("fallback");
    }
    if (isGlobalDefault) {
      tags.push("default");
    }
    const tagStr = tags.length ? ` (${tags.join(", ")})` : "";

    const others = connected
      .filter((b) => b.instanceId !== cur.instanceId)
      .map((b) => {
        const isDef =
          Boolean(b.isDefault) ||
          (defRecord?.instanceId != null &&
            defRecord.instanceId === b.instanceId);
        return `${b.instanceId} ${JSON.stringify(b.label)}${isDef ? " (default)" : ""}`;
      });

    const lines: string[] = [];
    if (hasOfflineFallback && after.offlineDefaultInstanceId) {
      lines.push(
        `[warning] Default ${after.offlineDefaultInstanceId} is offline; using fallback ${cur.instanceId} ${JSON.stringify(cur.label)}`,
      );
    }
    lines.push(
      `[instance: ${cur.instanceId} ${JSON.stringify(cur.label)}${tagStr}${others.length ? ` | other: ${others.join(", ")}` : ""}]`,
    );
    return lines.join("\n");
  }

  private findBrowser(selector: string): BrowserSummary {
    const browsers = this.backend.browsers();
    const byInstanceId = browsers.find((b) => b.instanceId === selector);
    if (byInstanceId) return byInstanceId;
    const byId = browsers.find((b) => b.id === selector);
    if (byId) return byId;
    const matches = browsers.filter(
      (b) => b.label.toLowerCase() === selector.toLowerCase(),
    );
    const connected = matches.filter((b) => b.connected);
    const found = connected.length ? connected : matches;
    if (found.length === 1) return found[0]!;
    if (!found.length) throw new StepError(noSuchBrowserMessage(selector));
    throw new StepError(
      ambiguousBrowserMessage(
        selector,
        found.map((b) => b.instanceId),
      ),
    );
  }

  private listBrowsers(session: TaskSession): string {
    const browsers = this.backend.browsers();
    const defRecord = this.defaultInstanceRecord();
    if (!browsers.length) {
      return defRecord?.instanceId
        ? `(no instances connected; global default ${defRecord.instanceId} is offline)`
        : "(no instances)";
    }
    const resolved = this.resolveInstanceState(session);
    const currentId = resolved.instanceId;
    const lines = browsers.map((browser) => {
      const status = !browser.connected
        ? "disconnected"
        : browser.pairing === "pending"
          ? "waiting for Allow in its popup"
          : `${browser.tabs} tab${browser.tabs === 1 ? "" : "s"}${browser.paused ? ", paused" : ""}`;
      const isCurrent =
        browser.instanceId === currentId || browser.id === currentId;
      const isGlobalDefault =
        Boolean(browser.isDefault) ||
        (defRecord?.instanceId != null
          ? defRecord.instanceId === browser.instanceId
          : browser.default);
      const badges = [
        isGlobalDefault ? "★ default" : undefined,
        isCurrent ? "● current" : undefined,
      ].filter(Boolean);
      const badgeStr = badges.length ? ` [${badges.join(", ")}]` : "";
      return `${isCurrent ? "*" : " "} ${browser.instanceId} ${JSON.stringify(browser.label)} — ${status}${badgeStr}`;
    });
    if (
      defRecord?.instanceId &&
      defRecord.online === false &&
      !browsers.some(
        (b) => b.instanceId === defRecord.instanceId && b.connected,
      )
    ) {
      const defName = defRecord.browserName
        ? ` ${JSON.stringify(defRecord.browserName)}`
        : "";
      lines.push(
        `[warning] Default ${defRecord.instanceId}${defName} is offline${currentId ? `; using fallback ${currentId}` : ""}`,
      );
    }
    return lines.join("\n");
  }

  private forget(session: TaskSession, tabId: number) {
    session.ownership.remove(tabId);
    if (session.current === tabId) session.current = null;
    if (!this.inUse(tabId)) {
      this.protectedTabs.delete(tabId);
    }
  }

  private inUse(tabId: number) {
    return [...this.sessions.values()].some((s) => s.ownership.has(tabId));
  }

  private async tabState(
    session: TaskSession,
    effectiveMode: SessionMode,
    tabOverride?: number,
  ): Promise<TabState> {
    if (effectiveMode === "native") {
      throw new StepError(STRICT_NATIVE_CDP_MESSAGE);
    }
    const tabId = this.effectiveTabId(session, tabOverride);
    if (tabId === null) throw new StepError(NO_TAB_MESSAGE);
    this.cancelAutoDetach(tabId);
    this.bumpTabGeneration(tabId);
    this.orphanAttachedSince.delete(tabId);
    const page = await this.backend.page(tabId);
    let state = this.states.get(tabId);
    if (!state || state.page !== page) {
      if (state) {
        hiddenTabs.disposePage(state.page, state.internalCdp);
        state.dispose();
      }
      const nextState = new TabState(tabId, page);
      state = nextState;
      this.states.set(tabId, nextState);
      // Lazily allocate `internalCdp` only when screenshots/focus emulation actually need it,
      // eliminating an eager second CDP session & duplicate `Page.enable` on every claimed tab.
      await hiddenTabs.onClaim(page, async () => {
        if (!nextState.internalCdp) {
          try {
            nextState.internalCdp = await this.backend.cdpSession(tabId);
            nextState.watchCdp(nextState.internalCdp);
          } catch (error) {
            this.log("no internal CDP session", tabId, error);
            return null;
          }
        }
        return nextState.internalCdp;
      });
      this.protectTab(tabId);
    }
    state.lastUsed = Date.now();
    return state;
  }

  private async listWindows(
    session: TaskSession,
    instanceSelector?: string,
  ): Promise<string> {
    const targetBrowser = instanceSelector
      ? this.findBrowser(instanceSelector).instanceId
      : undefined;
    let windows: Array<{
      windowId: number;
      focused: boolean;
      state: string;
      incognito: boolean;
      tabCount: number;
      aiOwned?: boolean;
      browser?: string;
      instanceId?: string;
    }> = [];

    if (typeof this.backend.nativeListWindows === "function") {
      try {
        windows = await this.backend.nativeListWindows(
          targetBrowser ? { instanceId: targetBrowser } : undefined,
        );
      } catch {
        // Fall back to cached `backend.windows()` or tab grouping
      }
    }
    if (!windows.length && typeof this.backend.windows === "function") {
      windows = this.backend
        .windows()
        .filter(
          (w) =>
            !targetBrowser ||
            w.instanceId === targetBrowser ||
            w.browser === targetBrowser,
        );
    }
    if (!windows.length) {
      // Derive window summaries from reported tabs when extension doesn't advertise windowOps yet
      const byWin = new Map<
        string,
        {
          windowId: number;
          tabCount: number;
          instanceId: string;
          browser: string;
        }
      >();
      for (const tab of this.backend.tabs()) {
        if (
          targetBrowser &&
          tab.instanceId !== targetBrowser &&
          tab.browser !== targetBrowser
        ) {
          continue;
        }
        const key = `${tab.browser}:${tab.windowId}`;
        const existing = byWin.get(key);
        if (existing) existing.tabCount++;
        else {
          byWin.set(key, {
            windowId: tab.windowId,
            tabCount: 1,
            instanceId: tab.instanceId,
            browser: tab.browser,
          });
        }
      }
      windows = [...byWin.values()].map((entry) => ({
        ...entry,
        focused: false,
        state: "normal",
        incognito: false,
      }));
    }

    if (!windows.length) return "(no windows)";
    const labels = this.severalBrowsers()
      ? new Map(
          this.backend
            .browsers()
            .flatMap((b) => [
              [b.id, b.label] as const,
              [b.instanceId, b.label] as const,
            ]),
        )
      : null;

    return windows
      .map((win) => {
        const browserLabel = labels
          ? (labels.get(win.instanceId ?? "") ?? labels.get(win.browser ?? ""))
          : undefined;
        const browserTag = browserLabel ? ` [${browserLabel}]` : "";
        const flags = [
          win.focused ? "focused" : undefined,
          win.state && win.state !== "normal" ? win.state : undefined,
          win.incognito ? "incognito" : undefined,
          win.aiOwned ? "ai" : undefined,
        ].filter(Boolean);
        const flagStr = flags.length ? ` (${flags.join(", ")})` : "";
        return `${win.focused ? "*" : " "} win ${win.windowId}${browserTag} — ${win.tabCount} tab${win.tabCount === 1 ? "" : "s"}${flagStr}`;
      })
      .join("\n");
  }

  private async listTabs(
    session: TaskSession,
    filters?: {
      instance?: string;
      windowId?: number;
      sessionId?: string;
      yoursOnly?: boolean;
    },
  ): Promise<string> {
    let tabs = this.backend.tabs();
    if (filters?.instance) {
      const target = this.findBrowser(filters.instance);
      tabs = tabs.filter(
        (t) => t.instanceId === target.instanceId || t.browser === target.id,
      );
    }
    if (filters?.windowId !== undefined) {
      tabs = tabs.filter((t) => t.windowId === filters.windowId);
    }
    if (filters?.sessionId) {
      tabs = tabs.filter((t) => t.sessionId === filters.sessionId);
    }
    if (filters?.yoursOnly) {
      tabs = tabs.filter(
        (t) =>
          session.ownership.has(t.tabId) || t.sessionId === session.group.id,
      );
    }
    if (!tabs.length) return "(no tabs)";
    const current = this.currentTab(session);
    const labels = this.severalBrowsers()
      ? new Map(this.backend.browsers().map((b) => [b.id, b.label]))
      : null;
    const distinctWindows = new Set(
      tabs.map((t) => `${t.browser}:${t.windowId}`),
    );
    const showWindows = distinctWindows.size > 1;
    const distinctSessions = new Set(
      tabs.map((t) => t.sessionId).filter(Boolean),
    );
    const showSessions = distinctSessions.size > 1 || this.sessions.size > 1;

    // Avoid firing N parallel `page.title()` CDP calls across every tab on `tab list`:
    // read live `page.title()` only for the current CDP-attached tab (if any), and reuse
    // synchronous URL/cache + extension-pushed title/url for all other tabs!
    const currentLive =
      current !== null && this.states.has(current)
        ? await this.quickInfo(current)
        : null;
    const lines = tabs.map((reported) => {
      const state = this.states.get(reported.tabId);
      const cached = this.nativeTabCache.get(reported.tabId);
      const live =
        currentLive && reported.tabId === currentLive.tabId
          ? currentLive
          : null;
      const url =
        live?.url ||
        (state && !state.page.isClosed()
          ? state.page.url()
          : cached?.url || reported.url);
      const title = live?.title || reported.title || cached?.title || "";
      const isYours = session.ownership.has(reported.tabId);
      const marks = [
        isYours ? "yours" : undefined,
        showSessions && reported.sessionId && !isYours
          ? reported.sessionId
          : undefined,
        showWindows ? `win=${reported.windowId}` : undefined,
        reported.active ? "active" : undefined,
      ].filter(Boolean);
      const browser = labels ? ` [${labels.get(reported.browser)}]` : "";
      return `${reported.tabId === current ? "*" : " "} ${reported.tabId}${browser} ${JSON.stringify(truncateLine(title, 80))} — ${truncateLine(url, 120)}${marks.length ? ` (${marks.join(", ")})` : ""}`;
    });
    if (labels) {
      const target = this.tabBrowser(session);
      const targetLabel = this.backend
        .browsers()
        .find((b) => b.instanceId === target || b.id === target)?.label;
      lines.push(
        `Several instances are connected${targetLabel ? `; your new tabs open in ${targetLabel}` : ""}. \`instance list\`, \`instance use <id|label>\` and \`tab new --instance <id|label>\` choose where`,
      );
    }
    return lines.join("\n");
  }

  private pruneClosedTabs() {
    for (const session of this.sessions.values()) {
      for (const tabId of session.ownership.tabIds()) {
        if (this.backend.tabClosed(tabId)) this.forget(session, tabId);
      }
    }
    for (const tabId of this.states.keys()) {
      if (this.backend.tabClosed(tabId)) this.dropState(tabId);
    }
    for (const tabId of this.nativeTabCache.keys()) {
      if (this.backend.tabClosed(tabId)) this.nativeTabCache.delete(tabId);
    }
    for (const tabId of this.protectedTabs) {
      if (this.backend.tabClosed(tabId)) this.protectedTabs.delete(tabId);
    }
    for (const tabId of this.tabGenerations.keys()) {
      if (this.backend.tabClosed(tabId)) this.tabGenerations.delete(tabId);
    }
    for (const tabId of this.orphanAttachedSince.keys()) {
      if (this.backend.tabClosed(tabId)) this.orphanAttachedSince.delete(tabId);
    }
    for (const tabId of this.pendingHistoryWarning.keys()) {
      if (this.backend.tabClosed(tabId)) {
        this.pendingHistoryWarning.delete(tabId);
      }
    }
  }

  private dropState(
    tabId: number,
    options?: { keepFocusCleanup?: boolean; keepProtected?: boolean },
  ) {
    this.cancelAutoDetach(tabId);
    if (!options?.keepProtected) {
      this.protectedTabs.delete(tabId);
    }
    const state = this.states.get(tabId);
    if (state) {
      if (!options?.keepFocusCleanup) {
        hiddenTabs.disposePage(state.page, state.internalCdp);
      }
      state.dispose();
      this.states.delete(tabId);
    }
  }

  private async releaseTab(
    tabId: number,
    options?: { skipNativeUnprotect?: boolean },
  ) {
    const state = this.states.get(tabId);
    this.dropState(tabId, { keepFocusCleanup: true, keepProtected: true });
    this.orphanAttachedSince.delete(tabId);
    if (state?.cdp) {
      await this.withBoundedTimeout(
        cleanupCdp(state.cdp),
        CLEANUP_STEP_TIMEOUT_MS,
      );
    }
    if (state) {
      await this.withBoundedTimeout(
        hiddenTabs.onRelease(state.internalCdp, state.page),
        CLEANUP_STEP_TIMEOUT_MS,
      );
      await this.withBoundedTimeout(
        state.internalCdp?.detach().catch(() => {}),
        CLEANUP_STEP_TIMEOUT_MS,
      );
    }
    let detachedViaBackend = false;
    if (this.backend.isClaimed(tabId)) {
      await this.withBoundedTimeout(
        this.backend.release(tabId).catch((error) => {
          this.log("release failed", tabId, error);
        }),
        DETACH_RPC_TIMEOUT_MS,
      );
      detachedViaBackend = true;
    } else if (typeof this.backend.releaseTabDebugger === "function") {
      const tab = this.backend.tabs().find((t) => t.tabId === tabId);
      if (tab?.attached) {
        await this.withBoundedTimeout(
          this.backend
            .releaseTabDebugger(tabId, { reason: "idle-release" })
            .catch((error) => {
              this.log("releaseTabDebugger failed", tabId, error);
            }),
          DETACH_RPC_TIMEOUT_MS,
        );
        detachedViaBackend = true;
      }
    }
    if (detachedViaBackend) {
      // Extension-side detach already safely restores `autoDiscardable`; just drop local tracking
      this.protectedTabs.delete(tabId);
    } else if (!options?.skipNativeUnprotect) {
      await this.unprotectTab(tabId);
    }
  }

  private async releaseIdle() {
    const now = Date.now();
    const toRelease: number[] = [];

    for (const [tabId, state] of this.states) {
      if (
        now - state.lastUsed < this.idleReleaseMs ||
        this.locks.has(`tab:${tabId}`)
      ) {
        continue;
      }
      toRelease.push(tabId);
    }

    // Also reap orphan debugger-attached tabs (e.g. failed mid-claim) not present in `this.states`
    const orphanThresholdMs = Math.min(
      this.idleReleaseMs,
      Math.max(1_000, autoDetachLimits.idleMs),
    );
    const seenOrphans = new Set<number>();
    for (const tab of this.backend.tabs()) {
      const tabId = tab.tabId;
      if (this.states.has(tabId) || this.locks.has(`tab:${tabId}`)) {
        this.orphanAttachedSince.delete(tabId);
        continue;
      }
      if (tab.attached || this.backend.isClaimed(tabId)) {
        seenOrphans.add(tabId);
        const since = this.orphanAttachedSince.get(tabId) ?? now;
        this.orphanAttachedSince.set(tabId, since);
        if (now - since >= orphanThresholdMs) {
          toRelease.push(tabId);
        }
      }
    }
    for (const tabId of this.orphanAttachedSince.keys()) {
      if (!seenOrphans.has(tabId)) {
        this.orphanAttachedSince.delete(tabId);
      }
    }

    if (!toRelease.length) return;
    await this.runWithConcurrency(
      toRelease,
      CLEANUP_CONCURRENCY,
      async (tabId) => {
        if (this.locks.has(`tab:${tabId}`)) return;
        const releaseLock = await this.acquire(`tab:${tabId}`);
        try {
          const curState = this.states.get(tabId);
          if (curState && Date.now() - curState.lastUsed < this.idleReleaseMs) {
            return;
          }
          this.log("releasing idle tab", tabId);
          await this.releaseTab(tabId);
        } finally {
          releaseLock();
        }
      },
    );
  }

  // --- Output ---

  private async pageInfo(
    session: TaskSession,
    tabOverride?: number,
  ): Promise<CliPageInfo | null> {
    const tabId = this.effectiveTabId(session, tabOverride);
    return tabId === null ? null : this.quickInfo(tabId);
  }

  private async quickInfo(tabId: number): Promise<CliPageInfo | null> {
    const state = this.states.get(tabId);
    if (state && !state.page.isClosed()) {
      const title = await Promise.race([
        state.page.title().catch(() => ""),
        new Promise<string>((resolve) => setTimeout(() => resolve(""), 1000)),
      ]);
      return { tabId, url: state.page.url(), title };
    }
    const cached = this.nativeTabCache.get(tabId);
    if (cached) {
      return { tabId: cached.tabId, url: cached.url, title: cached.title };
    }
    const tab = this.backend.tabs().find((t) => t.tabId === tabId);
    return tab ? { tabId, url: tab.url, title: tab.title } : null;
  }

  private async readAgainIfReattached(
    session: TaskSession,
    callCtx: CallContext,
    ctx: StepContext,
    def: CommandDef,
    stepTabOverride: number | undefined,
    clearOutput: () => void,
  ) {
    try {
      await def.run(ctx);
    } catch (error) {
      if (ctx.args.flags["no-retry"] || ctx.signal?.aborted) {
        throw error;
      }
      const tabId = this.effectiveTabId(session, stepTabOverride);
      if (tabId === null) throw error;
      const closedErr = isPageClosedError(error);
      const transientCtxErr = isTransientContextError(error);
      if (!closedErr && !transientCtxErr) {
        throw error;
      }
      if (closedErr && !this.backend.isClaimed(tabId)) {
        // Brief extension SW reconnect grace before giving up on a read-only command
        const targetBrowser = callCtx.instanceId ?? this.tabBrowser(session);
        await this.backend.whenReady?.(tabId, {
          ...(targetBrowser ? { browser: targetBrowser } : {}),
          timeoutMs: 3_000,
        });
        if (this.backend.tabClosed(tabId)) {
          throw error;
        }
      } else if (transientCtxErr) {
        await sleep(150);
      }
      if (ctx.signal?.aborted) throw error;
      this.log(
        "retrying read after transient context/attach change",
        def.name,
        tabId,
      );
      clearOutput();
      await def.run(ctx);
    }
  }

  private async waitForOpenedTabs(state: TabState, unreportedBefore: number) {
    const deadline = Date.now() + openedTabWait.ms;
    while (state.unreportedOpens > unreportedBefore && Date.now() < deadline) {
      await sleep(25);
    }
  }

  /**
   * Event-driven bounded wait for asynchronous `tabOpened` reports after Zero-CDP
   * interactions (`click` on `target=_blank` / `window.open`), waking immediately
   * as soon as the extension delivers `tabOpened`.
   */
  private async waitForNativeOpenedTabs(
    session: TaskSession,
    maxWaitMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (session.openedTabs.length > 0 || maxWaitMs <= 0 || signal?.aborted) {
      return;
    }
    await new Promise<void>((resolve) => {
      let waiters = this.tabOpenedWaiters.get(session.id);
      if (!waiters) {
        waiters = new Set();
        this.tabOpenedWaiters.set(session.id, waiters);
      }
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        waiters!.delete(done);
        if (waiters!.size === 0) this.tabOpenedWaiters.delete(session.id);
        resolve();
      };
      waiters.add(done);
      const timer = setTimeout(done, maxWaitMs);
      timer.unref?.();
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  private async openedNote(tabId: number, url: string) {
    for (let i = 0; i < 8; i++) {
      const tab = this.backend.tabs().find((t) => t.tabId === tabId);
      if (tab?.title) {
        return `opened tab ${tabId} ${JSON.stringify(truncateLine(tab.title, 80))}; switch with \`tab select ${tabId}\``;
      }
      if (tab && tab.url !== "about:blank") url = tab.url;
      await sleep(50);
    }
    return `opened tab ${tabId} (${url || "about:blank"}); switch with \`tab select ${tabId}\``;
  }

  private pausedDebuggers(session: TaskSession): string | null {
    const paused = session.ownership
      .tabIds()
      .filter((tabId) => this.states.get(tabId)?.cdp?.paused);
    if (!paused.length) return null;
    return `⏸ The debugger is paused in tab ${paused.join(", ")}; the page is frozen until \`cdp Debugger.resume\``;
  }
}

function shortUrl(url: string, previous: string) {
  try {
    const next = new URL(url);
    if (next.origin === new URL(previous).origin && next.origin !== "null") {
      return next.pathname + next.search + next.hash;
    }
  } catch {}
  return url;
}

function stepTimeout(def: CommandDef, args: ParsedArgs): number {
  const flag = args.flags.timeout;
  const fromFlag = typeof flag === "string" ? Number(flag) : NaN;
  const own =
    def.timeoutMs?.(args) ??
    (Number.isFinite(fromFlag) && fromFlag >= 0
      ? Math.min(fromFlag, TIMEOUT_MAX_MS)
      : undefined);
  return Math.max(
    stepLimits.defaultMs,
    own === undefined ? 0 : own + stepLimits.headroomMs,
  );
}

function formatSeconds(ms: number) {
  return `${Math.round(ms / 100) / 10} s`;
}

const PERSISTENT_CDP_OVERRIDE_PATTERNS = [
  /^Fetch\./,
  /^Emulation\.set(DeviceMetricsOverride|GeolocationOverride|EmulatedMedia|CPUThrottlingRate|TimezoneOverride|LocaleOverride|TouchEmulationEnabled|ScriptExecutionDisabled|IdleOverride|UserAgentOverride)$/,
  /^Network\.(emulateNetworkConditions|overrideNetworkState|setExtraHTTPHeaders|setBlockedURLs|setCacheDisabled|setBypassServiceWorker)$/,
  /^Page\.(setBypassCSP|setDownloadBehavior|addScriptToEvaluateOnNewDocument)$/,
  /^DOM\.setBreakpoint|^DOMDebugger\./,
  /^Debugger\.set(PauseOnExceptions|Breakpoint)/,
];

function hasActiveCdpState(cdp: TabState["cdp"]): boolean {
  if (!cdp) return false;
  if (cdp.paused || cdp.subscribed.size > 0) return true;
  for (const method of cdp.used) {
    if (PERSISTENT_CDP_OVERRIDE_PATTERNS.some((re) => re.test(method))) {
      return true;
    }
  }
  return false;
}

function dialogLabel(dialog: Dialog) {
  return `${dialog.type()} dialog ${JSON.stringify(truncateLine(dialog.message(), 200))}`;
}
