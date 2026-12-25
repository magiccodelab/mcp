/**
 * Background tab rendering, execution-scoped focus emulation, and compositor
 * frame wakeup for headless/background/occluded Chrome & Edge tabs.
 *
 * Key design invariants:
 * 1. `Emulation.setFocusEmulationEnabled` is NEVER left permanently enabled on
 *    claim (which would expose `document.hasFocus() === true` across all background
 *    tabs). Instead it is reference-counted during active CDP command execution
 *    and turned off after a short idle delay (`focusReleaseDelayMs = 1500ms`),
 *    re-applying automatically across main-frame navigations while held.
 * 2. Headed Chrome/Edge often stalls `Page.captureScreenshot({ fromSurface: true })`
 *    on background or occluded tabs after the first capture because the compositor
 *    stops producing BeginFrames. Wrapping captures with a tiny 16×16
 *    `Page.startScreencast` (guarded by an absolute 10s watchdog and always stopped
 *    in `finally` with a short timeout) plus strictly serial same-size JPEG nudges
 *    (at most 1 nudge in flight at a time, NEVER stacking 4 concurrent requests and
 *    NEVER using a 1×1 clip) wakes compositor frames without wedging Viz.
 */
import type { CDPSession, Page } from "playwright-core";

import { sleep, StepError } from "@/commands/output";

export const HIDDEN_TAB_MESSAGE =
  "Chrome isn't rendering this background tab, so it can't take clicks, keys or screenshots. Read it with `snapshot` or `get text`, or ask the user to switch to the tab";

export const DEFAULT_FOCUS_RELEASE_DELAY_MS = 1_500;
export const DEFAULT_SCREENSHOT_TILE_TIMEOUT_MS = 12_000;
export const DEFAULT_SCREENSHOT_NUDGE_DELAYS_MS = [1_500, 3_500] as const;
export const DEFAULT_SCREENCAST_MAX_MS = 10_000;
export const DEFAULT_CLEANUP_CDP_TIMEOUT_MS = 1_500;

type FocusState = {
  cdp: CDPSession | null;
  getCdp?: () => Promise<CDPSession | null>;
  refCount: number;
  enabled: boolean;
  disableTimer?: NodeJS.Timeout;
  disposeNav?: () => void;
};

type ScreencastEntry = {
  count: number;
  started: boolean;
  stopped: boolean;
  onFrame?: (params: { sessionId: number }) => void;
  watchdog?: NodeJS.Timeout;
  stopPromise?: Promise<void>;
};

export type CaptureScreenshotCdpParams = {
  format?: "jpeg" | "png" | "webp";
  quality?: number;
  clip?: {
    x: number;
    y: number;
    width: number;
    height: number;
    scale: number;
  };
  fromSurface?: boolean;
  captureBeyondViewport?: boolean;
  optimizeForSpeed?: boolean;
};

const focusStates = new WeakMap<Page, FocusState>();
const activeScreencasts = new WeakMap<CDPSession, ScreencastEntry>();

async function sendWithTimeout(
  cdp: CDPSession | null | undefined,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = DEFAULT_CLEANUP_CDP_TIMEOUT_MS,
): Promise<void> {
  if (!cdp) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      cdp.send(method as "Runtime.evaluate", params as never).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function resolveFocusCdp(state: FocusState): Promise<CDPSession | null> {
  if (state.cdp) return state.cdp;
  if (!state.getCdp) return null;
  const resolved = await state.getCdp().catch(() => null);
  if (resolved) state.cdp = resolved;
  return resolved;
}

function clearDisableTimer(state: FocusState): void {
  if (state.disableTimer) {
    clearTimeout(state.disableTimer);
    state.disableTimer = undefined;
  }
}

function scheduleDisable(state: FocusState, delayMs: number): void {
  clearDisableTimer(state);
  if (!state.enabled) return;
  if (delayMs <= 0) {
    state.enabled = false;
    void sendWithTimeout(state.cdp, "Emulation.setFocusEmulationEnabled", {
      enabled: false,
    });
    return;
  }
  state.disableTimer = setTimeout(() => {
    state.disableTimer = undefined;
    if (state.refCount === 0 && state.enabled) {
      state.enabled = false;
      void sendWithTimeout(state.cdp, "Emulation.setFocusEmulationEnabled", {
        enabled: false,
      });
    }
  }, delayMs);
  state.disableTimer.unref();
}

function detachScreencastLocally(
  cdp: CDPSession,
  entry: ScreencastEntry,
): void {
  if (entry.watchdog) {
    clearTimeout(entry.watchdog);
    entry.watchdog = undefined;
  }
  if (entry.onFrame) {
    cdp.off("Page.screencastFrame", entry.onFrame as never);
    entry.onFrame = undefined;
  }
}

function stopScreencastEntry(
  cdp: CDPSession,
  entry: ScreencastEntry,
  timeoutMs = DEFAULT_CLEANUP_CDP_TIMEOUT_MS,
): Promise<void> {
  detachScreencastLocally(cdp, entry);
  if (activeScreencasts.get(cdp) === entry) {
    activeScreencasts.delete(cdp);
  }
  if (!entry.started || entry.stopped) {
    return entry.stopPromise ?? Promise.resolve();
  }
  entry.started = false;
  entry.stopped = true;
  entry.stopPromise = sendWithTimeout(
    cdp,
    "Page.stopScreencast",
    undefined,
    timeoutMs,
  );
  return entry.stopPromise;
}

export const hiddenTabs = {
  /** Tests set this to make tabs look hidden whatever emulation does */
  forceHidden: false,

  /** Delay before turning off `Emulation.setFocusEmulationEnabled` once refCount hits 0 */
  focusReleaseDelayMs: DEFAULT_FOCUS_RELEASE_DELAY_MS,

  /** Per-tile CDP `Page.captureScreenshot` timeout (ms) */
  tileTimeoutMs: DEFAULT_SCREENSHOT_TILE_TIMEOUT_MS,

  /** Stepped serial nudge delays (ms) when a background screenshot stalls */
  nudgeDelaysMs: [...DEFAULT_SCREENSHOT_NUDGE_DELAYS_MS] as number[],

  /** Absolute ceiling (ms) for a `Page.startScreencast` wakeup before automatic stop */
  screencastMaxMs: DEFAULT_SCREENCAST_MAX_MS,

  /** Bounded timeout (ms) for teardown CDP calls (`stopScreencast`, `setFocusEmulationEnabled(false)`) */
  cleanupTimeoutMs: DEFAULT_CLEANUP_CDP_TIMEOUT_MS,

  /** Legacy alias kept for tests; superseded by dynamic timeout budget in screenshot-engine */
  screenshotTimeoutMs: DEFAULT_SCREENSHOT_TILE_TIMEOUT_MS,

  /**
   * Registers the engine's internal CDP session (or lazy getter) for a claimed page
   * without permanently enabling focus emulation (stealth-safe). Re-applies focus
   * emulation after main-frame navigations while an execution scope holds it.
   */
  async onClaim(
    page: Page,
    cdpOrGetter: CDPSession | null | (() => Promise<CDPSession | null>),
  ): Promise<void> {
    const previous = focusStates.get(page);
    if (previous) {
      clearDisableTimer(previous);
      previous.disposeNav?.();
    }
    const state: FocusState = {
      cdp: typeof cdpOrGetter === "function" ? null : cdpOrGetter,
      getCdp: typeof cdpOrGetter === "function" ? cdpOrGetter : undefined,
      refCount: 0,
      enabled: false,
    };
    const onNav = (frame: unknown) => {
      if (frame === page.mainFrame() && state.refCount > 0 && state.cdp) {
        state.enabled = true;
        void sendWithTimeout(
          state.cdp,
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          this.cleanupTimeoutMs,
        );
      }
    };
    page.on("framenavigated", onNav);
    state.disposeNav = () => page.off("framenavigated", onNav);
    focusStates.set(page, state);
  },

  /**
   * Synchronously cleans up timers, listeners, and local screencast bookkeeping
   * when a page is dropped/detached externally (e.g. `dropState`).
   */
  disposePage(page: Page, cdp?: CDPSession | null): void {
    const state = focusStates.get(page);
    const resolvedCdp = cdp ?? state?.cdp ?? null;
    if (state) {
      clearDisableTimer(state);
      state.disposeNav?.();
      state.refCount = 0;
      state.enabled = false;
      focusStates.delete(page);
    }
    if (resolvedCdp) {
      const entry = activeScreencasts.get(resolvedCdp);
      if (entry) {
        detachScreencastLocally(resolvedCdp, entry);
        entry.started = false;
        entry.stopped = true;
        activeScreencasts.delete(resolvedCdp);
      }
    }
  },

  /** Stops any active screencast on `cdp` with a bounded timeout. */
  async stopScreencast(
    cdp: CDPSession | null | undefined,
    timeoutMs?: number,
  ): Promise<void> {
    if (!cdp) return;
    const entry = activeScreencasts.get(cdp);
    if (!entry) return;
    await stopScreencastEntry(cdp, entry, timeoutMs ?? this.cleanupTimeoutMs);
  },

  /**
   * Immediately stops any active screencast, turns off focus emulation with a
   * bounded timeout, and cleans up timers/listeners before detaching `chrome.debugger`.
   */
  async onRelease(
    cdp: CDPSession | null,
    page?: Page,
    timeoutMs?: number,
  ): Promise<void> {
    const effectiveTimeout = timeoutMs ?? this.cleanupTimeoutMs;
    let resolvedCdp = cdp;
    if (page) {
      const state = focusStates.get(page);
      if (state) {
        resolvedCdp ??= state.cdp;
        clearDisableTimer(state);
        state.disposeNav?.();
        state.refCount = 0;
        state.enabled = false;
        focusStates.delete(page);
      }
    }
    if (!resolvedCdp) return;
    await Promise.all([
      this.stopScreencast(resolvedCdp, effectiveTimeout),
      sendWithTimeout(
        resolvedCdp,
        "Emulation.setFocusEmulationEnabled",
        { enabled: false },
        effectiveTimeout,
      ),
    ]);
  },

  /** Acquires a reference-counted focus-emulation lease on `page`. */
  async acquireFocusEmulation(page: Page): Promise<void> {
    const state = focusStates.get(page);
    if (!state) return;
    clearDisableTimer(state);
    state.refCount++;
    if (!state.enabled) {
      const cdp = await resolveFocusCdp(state);
      if (cdp && state.refCount > 0 && !state.enabled) {
        state.enabled = true;
        await sendWithTimeout(
          cdp,
          "Emulation.setFocusEmulationEnabled",
          { enabled: true },
          this.cleanupTimeoutMs,
        );
      }
    }
  },

  /** Releases one focus-emulation reference; turns emulation off after `focusReleaseDelayMs` when refCount reaches 0. */
  releaseFocusEmulation(page: Page, options?: { immediate?: boolean }): void {
    const state = focusStates.get(page);
    if (!state) return;
    state.refCount = Math.max(0, state.refCount - 1);
    if (state.refCount > 0) return;
    scheduleDisable(state, options?.immediate ? 0 : this.focusReleaseDelayMs);
  },

  /** Runs `fn` with focus emulation enabled for the duration of the call, releasing with a short grace delay. */
  async withFocusEmulation<T>(page: Page, fn: () => Promise<T>): Promise<T> {
    await this.acquireFocusEmulation(page);
    try {
      return await fn();
    } finally {
      this.releaseFocusEmulation(page);
    }
  },

  /** Inspection helper for tests */
  getFocusState(page: Page): { refCount: number; enabled: boolean } {
    const state = focusStates.get(page);
    return state
      ? { refCount: state.refCount, enabled: state.enabled }
      : { refCount: 0, enabled: false };
  },

  /** Turns focus emulation on immediately (auto-disables after `focusReleaseDelayMs` if no active ref holds it). */
  async emulateFocus(page: Page): Promise<void> {
    const state = focusStates.get(page);
    if (!state) return;
    const cdp = await resolveFocusCdp(state);
    if (!cdp) return;
    clearDisableTimer(state);
    state.enabled = true;
    await sendWithTimeout(
      cdp,
      "Emulation.setFocusEmulationEnabled",
      { enabled: true },
      this.cleanupTimeoutMs,
    );
    if (state.refCount === 0) {
      scheduleDisable(state, this.focusReleaseDelayMs);
    }
  },

  /** `document.visibilityState`, which a hidden tab still answers */
  async isVisible(page: Page): Promise<boolean> {
    if (this.forceHidden) return false;
    return await page
      .evaluate(() => document.visibilityState === "visible")
      .catch(() => true);
  },

  /** Before mouse/keyboard input and screenshots: ensures the tab is visible under focus emulation, else fails cleanly */
  async ensureVisible(page: Page): Promise<void> {
    if (await this.isVisible(page)) return;
    await this.emulateFocus(page);
    for (let i = 0; i < 10; i++) {
      if (await this.isVisible(page)) return;
      await sleep(50);
    }
    throw new StepError(HIDDEN_TAB_MESSAGE);
  },

  /**
   * Unfreezes a frozen Chrome/Edge background tab (`Page.setWebLifecycleState`)
   * without stealing focus. Silently ignored on older Chromium builds.
   */
  async wakeLifecycle(cdp: CDPSession): Promise<void> {
    await sendWithTimeout(
      cdp,
      "Page.setWebLifecycleState",
      { state: "active" },
      this.cleanupTimeoutMs,
    );
  },

  /**
   * Wraps a capture operation in a tiny 16×16 `Page.startScreencast` stream so
   * Chromium's compositor keeps producing frames on background/occluded tabs.
   * Guarded by an absolute ceiling watchdog (`screencastMaxMs`, default 10s),
   * optional `AbortSignal`, and bounded `Page.stopScreencast` in `finally`.
   */
  async withScreencastWakeup<T>(
    cdp: CDPSession,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new StepError("Screenshot aborted");
    }

    let entry = activeScreencasts.get(cdp);
    if (!entry) {
      entry = { count: 0, started: false, stopped: false };
      activeScreencasts.set(cdp, entry);
    }
    entry.count++;

    const currentEntry = entry;
    if (currentEntry.count === 1) {
      const onFrame = (params: { sessionId: number }) => {
        if (!currentEntry.started || currentEntry.stopped) return;
        void cdp
          .send("Page.screencastFrameAck", { sessionId: params.sessionId })
          .catch(() => {});
      };
      currentEntry.onFrame = onFrame;
      cdp.on("Page.screencastFrame", onFrame as never);
      try {
        await cdp.send("Page.startScreencast", {
          format: "jpeg",
          quality: 1,
          maxWidth: 16,
          maxHeight: 16,
          everyNthFrame: 1,
        });
        currentEntry.started = true;
        if (this.screencastMaxMs > 0) {
          currentEntry.watchdog = setTimeout(() => {
            currentEntry.watchdog = undefined;
            void stopScreencastEntry(cdp, currentEntry, this.cleanupTimeoutMs);
          }, this.screencastMaxMs);
          currentEntry.watchdog.unref?.();
        }
      } catch {
        detachScreencastLocally(cdp, currentEntry);
      }
    }

    const onAbort = () => {
      void stopScreencastEntry(cdp, currentEntry, this.cleanupTimeoutMs);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return await fn();
    } finally {
      signal?.removeEventListener("abort", onAbort);
      currentEntry.count = Math.max(0, currentEntry.count - 1);
      if (currentEntry.count === 0) {
        await stopScreencastEntry(cdp, currentEntry, this.cleanupTimeoutMs);
      }
    }
  },

  /**
   * Sends `Page.captureScreenshot` with a bounded per-tile timeout and strictly
   * SERIAL same-size low-quality JPEG nudges (at most ONE nudge in flight at a time,
   * never stacking 4 concurrent `CopyOutputRequest`s and never using a 1×1 clip).
   * If a nudge itself hangs or `signal` aborts, no further nudges are queued.
   */
  async captureScreenshotNudged(
    cdp: CDPSession,
    params: CaptureScreenshotCdpParams,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    if (signal?.aborted) {
      throw new StepError("screenshot-aborted");
    }

    const effectiveTimeout = Math.max(
      100,
      Math.round(timeoutMs ?? this.tileTimeoutMs),
    );
    const startedAt = Date.now();
    let done = false;
    let nudgeInFlight = false;
    let nudgeTimer: NodeJS.Timeout | undefined;
    let mainTimer: NodeJS.Timeout | undefined;

    const mainPromise = cdp.send("Page.captureScreenshot", params);
    // Avoid unhandled rejection if timeout/abort wins the race
    mainPromise.catch(() => {});

    const delays = this.nudgeDelaysMs.filter(
      (delay) => delay > 0 && delay < effectiveTimeout,
    );

    const scheduleNudgeAt = (index: number) => {
      if (done || signal?.aborted || index >= delays.length) return;
      const targetAt = startedAt + delays[index]!;
      const waitMs = Math.max(0, targetAt - Date.now());
      nudgeTimer = setTimeout(() => {
        nudgeTimer = undefined;
        if (done || signal?.aborted || nudgeInFlight) return;
        nudgeInFlight = true;
        const nudgeParams: CaptureScreenshotCdpParams = {
          format: "jpeg",
          quality: 1,
          fromSurface: true,
          optimizeForSpeed: true,
        };
        if (params.clip) {
          nudgeParams.clip = { ...params.clip };
        } else {
          nudgeParams.captureBeyondViewport = false;
        }
        // Only schedule the next nudge AFTER this single nudge settles, preventing CopyOutputRequest pile-up
        void cdp
          .send("Page.captureScreenshot", nudgeParams)
          .catch(() => {})
          .finally(() => {
            nudgeInFlight = false;
            if (!done && !signal?.aborted) {
              scheduleNudgeAt(index + 1);
            }
          });
      }, waitMs);
      nudgeTimer.unref?.();
    };

    if (delays.length > 0) {
      scheduleNudgeAt(0);
    }

    let onAbort: (() => void) | undefined;
    const guardPromise = new Promise<never>((_, reject) => {
      mainTimer = setTimeout(() => {
        reject(new StepError(`screenshot-tile-timeout:${effectiveTimeout}`));
      }, effectiveTimeout);
      mainTimer.unref?.();

      if (signal) {
        onAbort = () => reject(new StepError("screenshot-aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });

    try {
      const response = await Promise.race([mainPromise, guardPromise]);
      return Buffer.from(response.data, "base64");
    } finally {
      done = true;
      if (mainTimer) clearTimeout(mainTimer);
      if (nudgeTimer) clearTimeout(nudgeTimer);
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  },
};
