/**
 * Idle session cleanup scheduler: monitors each connected browser's
 * `cleanupPolicy.idleTimeoutMinutes` and reclaims inactive task sessions
 * via `closeSession(id, { reason: "idle" })` (for persistent CLI/API sessions)
 * or `reclaimIdleTabs(id)` (for live connected non-persistent MCP sessions so
 * active IDE connections are never silently invalidated).
 */
import type { TaskSession } from "@/commands/session-state";
import type {
  BrowserBackend,
  BrowserSummary,
  CleanupReason,
} from "@/contracts";

export type CleanupSchedulerOptions = {
  backend: BrowserBackend;
  sessions: ReadonlyMap<string, TaskSession>;
  isSessionBusy: (sessionId: string) => boolean;
  closeSession: (
    sessionId: string,
    options: { reason: CleanupReason },
  ) => Promise<unknown>;
  /**
   * Optional hook for live non-persistent client sessions (e.g. connected MCP clients):
   * reclaims idle tabs/debuggers without destroying the session binding itself.
   */
  reclaimIdleTabs?: (sessionId: string) => Promise<unknown>;
  /** Identifies sessions backed by a live connected client that must not be silently destroyed */
  isLiveClientSession?: (session: TaskSession) => boolean;
  resolveBrowser?: (selector: string) => BrowserSummary | undefined;
  pollIntervalMs?: number;
  /** Hard timeout per session cleanup action so a wedged tab never stalls `sweeping` forever */
  closeTimeoutMs?: number;
  log?: (...args: unknown[]) => void;
};

const DEFAULT_POLL_INTERVAL_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 15_000;

function withTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
  label: string,
): Promise<unknown> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
        timeoutMs,
      );
      timer.unref?.();
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export class CleanupScheduler {
  private timer: NodeJS.Timeout | null = null;
  private sweeping = false;
  private closing = new Set<string>();

  constructor(private readonly options: CleanupSchedulerOptions) {
    const interval = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    if (interval > 0) {
      this.timer = setInterval(() => void this.sweepNow(), interval);
      this.timer.unref?.();
    }
  }

  /** Computes the effective idle timeout in minutes for a session, or `null` if disabled/unconfigured. */
  idleTimeoutMinutesFor(session: TaskSession): number | null {
    const browsers = this.options.backend.browsers();
    if (!browsers.length) return null;

    const tabs = this.options.backend.tabs();
    const holdingBrowsers = new Set<string>();
    for (const tab of tabs) {
      if (
        tab.sessionId === session.group.id ||
        session.ownership.has(tab.tabId) ||
        session.pending === tab.tabId
      ) {
        holdingBrowsers.add(tab.browser);
      }
    }

    const candidates: BrowserSummary[] = [];
    if (holdingBrowsers.size > 0) {
      for (const browserId of holdingBrowsers) {
        const match = browsers.find(
          (b) => b.id === browserId || b.instanceId === browserId,
        );
        if (match) candidates.push(match);
      }
    } else if (session.browser || session.instanceId) {
      const selector = session.browser ?? session.instanceId!;
      const resolved =
        this.options.resolveBrowser?.(selector) ??
        browsers.find(
          (b) =>
            b.instanceId === selector ||
            b.id === selector ||
            b.label.toLowerCase() === selector.toLowerCase(),
        );
      if (resolved) candidates.push(resolved);
    } else {
      const def = browsers.find((b) => b.default) ?? browsers[0];
      if (def) candidates.push(def);
    }

    const timeouts = candidates
      .map((b) => b.cleanupPolicy?.idleTimeoutMinutes)
      .filter(
        (minutes): minutes is number =>
          typeof minutes === "number" &&
          Number.isFinite(minutes) &&
          minutes > 0,
      );

    return timeouts.length ? Math.min(...timeouts) : null;
  }

  /**
   * Checks all sessions and reclaims those past their idle timeout with no call in flight.
   * Live connected non-persistent MCP sessions keep their session entry intact (only reclaiming
   * idle tabs/debuggers when `reclaimIdleTabs` is provided), and every cleanup call is bounded
   * by `closeTimeoutMs` so `this.sweeping` can never hang indefinitely.
   */
  async sweepNow(now = Date.now()): Promise<string[]> {
    if (this.sweeping) return [];
    this.sweeping = true;
    const closed: string[] = [];
    const closeTimeoutMs =
      this.options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
    const isLiveClient =
      this.options.isLiveClientSession ??
      ((s: TaskSession) => !s.persistent && s.kind === "mcp");

    try {
      const eligible: Array<{
        session: TaskSession;
        timeoutMinutes: number;
        liveClient: boolean;
      }> = [];

      for (const session of Array.from(this.options.sessions.values())) {
        if (this.closing.has(session.id)) continue;
        if (this.options.isSessionBusy(session.id)) continue;
        const timeoutMinutes = this.idleTimeoutMinutesFor(session);
        if (timeoutMinutes === null) continue;
        if (now - session.lastCall < timeoutMinutes * 60_000) continue;
        eligible.push({
          session,
          timeoutMinutes,
          liveClient: isLiveClient(session),
        });
      }

      const processOne = async (item: (typeof eligible)[number]) => {
        const { session, timeoutMinutes, liveClient } = item;
        this.closing.add(session.id);
        try {
          if (liveClient) {
            if (
              this.options.reclaimIdleTabs &&
              (session.ownership.size > 0 || session.pending !== null)
            ) {
              this.options.log?.(
                "reclaiming idle tabs for live client session",
                session.id,
                `(${timeoutMinutes}m)`,
              );
              await withTimeout(
                this.options.reclaimIdleTabs(session.id),
                closeTimeoutMs,
                `reclaimIdleTabs(${session.id})`,
              );
            }
            return;
          }

          this.options.log?.(
            "reclaiming idle session",
            session.id,
            `(${timeoutMinutes}m)`,
          );
          await withTimeout(
            this.options.closeSession(session.id, { reason: "idle" }),
            closeTimeoutMs,
            `closeSession(${session.id})`,
          );
          closed.push(session.id);
        } catch (error) {
          this.options.log?.("idle session cleanup failed", session.id, error);
        } finally {
          this.closing.delete(session.id);
        }
      };

      // Bounded concurrency (2) prevents a single wedged session from starving all others
      const CONCURRENCY = 2;
      for (let i = 0; i < eligible.length; i += CONCURRENCY) {
        const batch = eligible.slice(i, i + CONCURRENCY);
        await Promise.allSettled(batch.map(processOne));
      }
    } finally {
      this.sweeping = false;
    }
    return closed;
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
