/**
 * Golden screenshot engine supporting:
 * - Tier 0 zero-CDP fast path (`chrome.tabs.captureVisibleTab`) for active viewports
 * - Tier 1 CDP background compositor wakeup (`Page.setWebLifecycleState`,
 *   execution-scoped `Emulation.setFocusEmulationEnabled`, 16×16 `Page.startScreencast`,
 *   and stepped same-size JPEG nudges)
 * - Four-dimension bounded render stabilization (web fonts, visible `<img>` decode
 *   & `<canvas>` paint check, background-safe DOM mutation quiet, double rAF)
 * - Smart single-shot vs. 6-step tiled scroll-and-stitch routing at `MAX_TILE_PHYS_PX = 8192`
 *   to eliminate Chromium 16,384px GPU texture black blocks and forced 1568px skinny strips
 * - Dynamic timeout budgeting (`clamp(12_000 + tiles * 3_000 + 5_000, 15_000, 90_000)`)
 *   and format overflow protection (WebP > 16,383px -> lossless PNG)
 */
import type { CDPSession, JSHandle, Locator, Page } from "playwright-core";

import { resolveOne, setCursorHidden } from "@/commands/actions";
import {
  type CaptureScreenshotCdpParams,
  HIDDEN_TAB_MESSAGE,
  hiddenTabs,
} from "@/commands/hidden-tabs";
import { sleep, StepError } from "@/commands/output";
import type { ParsedArgs } from "@/commands/parser";
import {
  cropPng,
  MAX_STITCH_PIXELS,
  readImageSize,
  readPngInfo,
  stackPngs,
} from "@/commands/png-stitch";
import { parseTarget, type Target } from "@/commands/targets";
import type { StepContext } from "@/commands/types";
import type { ScreenshotFormat, ScreenshotMetadata } from "@/contracts";

export const MAX_TILE_PHYS_PX = 8_192;
export const WEBP_MAX_SIDE_PX = 16_383;
export const JPEG_MAX_SIDE_PX = 65_535;
export const DEFAULT_INLINE_MAX_SIDE = 1_568;
export const MIN_READABLE_INLINE_WIDTH = 480;

export const SCREENSHOT_TIMEOUT_MIN_MS = 15_000;
export const SCREENSHOT_TIMEOUT_DEFAULT_MAX_MS = 90_000;
export const SCREENSHOT_TIMEOUT_HARD_MAX_MS = 120_000;
export const SCREENSHOT_TILE_TIMEOUT_MS = 12_000;

const MAX_PRE_SCROLL_STEPS = 25;
const MAX_CAPTURE_TILES = 120;
const DOM_QUIET_MS = 150;
const SETTLE_FONTS_MAX_MS = 2_000;
const SETTLE_MEDIA_MAX_MS = 2_500;
const SETTLE_DOM_MAX_MS = 1_200;
const SETTLE_RAF_MAX_MS = 400;

export type ParsedScreenshotArgs = {
  target?: Target;
  full: boolean;
  path?: string;
  requestedFormat: ScreenshotFormat;
  formatExplicit: boolean;
  quality: number;
  scale?: number;
  maxSide?: number;
  fullRes: boolean;
  timeoutMs?: number;
  settle: boolean;
  keepSticky: boolean;
};

type PageMetrics = {
  x: number;
  y: number;
  viewportW: number;
  viewportH: number;
  scrollWidth: number;
  scrollHeight: number;
  dpr: number;
  pageZoom: number;
};

type RectCss = {
  x: number;
  y: number;
  width: number;
  height: number;
};

/** Computes the dynamic total timeout budget for a screenshot capture. */
export function computeScreenshotTimeoutMs(
  estimatedTiles: number,
  explicitTimeoutMs?: number,
): number {
  if (explicitTimeoutMs !== undefined) {
    return Math.max(
      1,
      Math.min(Math.round(explicitTimeoutMs), SCREENSHOT_TIMEOUT_HARD_MAX_MS),
    );
  }
  const tiles = Math.max(1, Math.ceil(estimatedTiles));
  const raw = 12_000 + tiles * 3_000 + 5_000;
  return Math.max(
    SCREENSHOT_TIMEOUT_MIN_MS,
    Math.min(raw, SCREENSHOT_TIMEOUT_DEFAULT_MAX_MS),
  );
}

/** Step-level outer timeout hint for `engine.ts` so long tiled captures are never cut at 30s. */
export function screenshotStepTimeoutMs(args: ParsedArgs): number {
  const flag = args.flags.timeout;
  if (typeof flag === "string") {
    const ms = Number(flag);
    if (Number.isFinite(ms) && ms > 0) {
      return Math.min(Math.round(ms), SCREENSHOT_TIMEOUT_HARD_MAX_MS);
    }
  }
  return args.flags.full ? SCREENSHOT_TIMEOUT_DEFAULT_MAX_MS : 30_000;
}

export function inferFormatFromPath(
  filePath?: string,
): ScreenshotFormat | undefined {
  if (!filePath) return undefined;
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".png")) return "png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "jpeg";
  if (lower.endsWith(".webp")) return "webp";
  return undefined;
}

function mimeTypeForFormat(
  format: ScreenshotFormat,
): "image/png" | "image/jpeg" | "image/webp" {
  if (format === "png") return "image/png";
  if (format === "webp") return "image/webp";
  return "image/jpeg";
}

function formatLabel(format: ScreenshotFormat): string {
  return format.toUpperCase();
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Parses and validates all `screenshot` command arguments and flags. */
export function parseScreenshotArgs(args: ParsedArgs): ParsedScreenshotArgs {
  const target = args.positional[0]
    ? parseTarget(args.positional[0].text)
    : undefined;
  const full = Boolean(args.flags.full);
  if (target && full) {
    throw new StepError("screenshot takes either <target> or --full, not both");
  }

  const pathFlag = args.flags.path;
  if (pathFlag === true) throw new StepError("--path takes a file path");
  const path = typeof pathFlag === "string" ? pathFlag : undefined;

  let requestedFormat: ScreenshotFormat | undefined;
  let formatExplicit = false;
  if (args.flags.format !== undefined) {
    if (args.flags.format === true) {
      throw new StepError("--format takes png, jpeg or webp");
    }
    const raw = args.flags.format.trim().toLowerCase();
    if (raw === "png") requestedFormat = "png";
    else if (raw === "jpeg" || raw === "jpg") requestedFormat = "jpeg";
    else if (raw === "webp") requestedFormat = "webp";
    else throw new StepError("--format takes png, jpeg or webp");
    formatExplicit = true;
  }

  let quality = path ? 90 : 80;
  if (args.flags.quality !== undefined) {
    if (args.flags.quality === true) {
      throw new StepError("--quality takes a number from 1 to 100");
    }
    const parsed = Number(args.flags.quality);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 100) {
      throw new StepError("--quality takes a number from 1 to 100");
    }
    quality = Math.round(parsed);
  }

  let scale: number | undefined;
  if (args.flags.scale !== undefined) {
    if (args.flags.scale === true) {
      throw new StepError("--scale takes a number between 0.1 and 2");
    }
    const parsed = Number(args.flags.scale);
    if (!Number.isFinite(parsed) || parsed < 0.1 || parsed > 2) {
      throw new StepError("--scale takes a number between 0.1 and 2");
    }
    scale = parsed;
  }

  let maxSide: number | undefined;
  if (args.flags["max-side"] !== undefined) {
    if (args.flags["max-side"] === true) {
      throw new StepError("--max-side takes a positive pixel count");
    }
    const parsed = Number(args.flags["max-side"]);
    if (!Number.isFinite(parsed) || parsed < 1) {
      throw new StepError("--max-side takes a positive pixel count");
    }
    maxSide = Math.round(parsed);
  }

  const fullRes = Boolean(args.flags["full-res"]);

  let timeoutMs: number | undefined;
  if (args.flags.timeout !== undefined) {
    if (args.flags.timeout === true) {
      throw new StepError(
        `--timeout takes milliseconds (1–${SCREENSHOT_TIMEOUT_HARD_MAX_MS})`,
      );
    }
    const parsed = Number(args.flags.timeout);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new StepError(
        `--timeout takes milliseconds (1–${SCREENSHOT_TIMEOUT_HARD_MAX_MS})`,
      );
    }
    timeoutMs = Math.min(Math.round(parsed), SCREENSHOT_TIMEOUT_HARD_MAX_MS);
  }

  const settle = !args.flags["no-settle"];
  const keepSticky = Boolean(args.flags["keep-sticky"]);

  // Default format: infer from --path extension; otherwise PNG for --path (lossless) or JPEG for inline
  const finalFormat: ScreenshotFormat =
    requestedFormat ?? inferFormatFromPath(path) ?? (path ? "png" : "jpeg");

  return {
    target,
    full,
    path,
    requestedFormat: finalFormat,
    formatExplicit,
    quality,
    scale,
    maxSide: fullRes ? undefined : maxSide,
    fullRes,
    timeoutMs,
    settle,
    keepSticky,
  };
}

/**
 * Four-dimension bounded render stabilization:
 * 1. `document.fonts.ready` (<= 2s)
 * 2. Visible `<img>` decode + `<canvas>` paint check (<= 2.5s)
 * 3. Short DOM mutation quiet window (host-side unthrottled epoch polling when `document.hidden`)
 * 4. Double `requestAnimationFrame` (<= 400ms deadlock guard)
 */
async function settleBeforeScreenshot(
  page: Page,
  budgetMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (budgetMs <= 50 || signal?.aborted) return;
  const deadline = Date.now() + budgetMs;
  const remaining = () => Math.max(0, deadline - Date.now());

  // 1. Web fonts ready (<= 2000ms)
  const fontsBudget = Math.min(SETTLE_FONTS_MAX_MS, remaining());
  if (fontsBudget > 50 && !signal?.aborted) {
    await page
      .evaluate(async (maxMs) => {
        if (!document.fonts?.ready) return;
        await Promise.race([
          document.fonts.ready.catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, maxMs)),
        ]);
      }, fontsBudget)
      .catch(() => {});
  }

  // 2. In-viewport <img> decode + <canvas> paint readiness (<= 2500ms)
  const mediaBudget = Math.min(SETTLE_MEDIA_MAX_MS, remaining());
  if (mediaBudget > 50 && !signal?.aborted) {
    await page
      .evaluate(async (maxMs) => {
        const start = Date.now();
        const deadlineMs = start + maxMs;
        const inView = (rect: DOMRect) =>
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom >= -50 &&
          rect.top <= window.innerHeight + 50 &&
          rect.right >= -50 &&
          rect.left <= window.innerWidth + 50;

        // Promote lazy images in viewport and decode them
        const imgs = Array.from(document.querySelectorAll("img"));
        const imgPromises: Promise<unknown>[] = [];
        for (const img of imgs) {
          const rect = img.getBoundingClientRect();
          if (!inView(rect)) continue;
          if (img.loading === "lazy") {
            img.loading = "eager";
          }
          if (!img.complete) {
            imgPromises.push(
              new Promise<void>((resolve) => {
                const done = () => {
                  img.removeEventListener("load", done);
                  img.removeEventListener("error", done);
                  resolve();
                };
                img.addEventListener("load", done, { once: true });
                img.addEventListener("error", done, { once: true });
              }).then(() => img.decode?.().catch(() => {})),
            );
          } else if (typeof img.decode === "function") {
            imgPromises.push(img.decode().catch(() => {}));
          }
        }
        if (imgPromises.length > 0) {
          await Promise.race([
            Promise.allSettled(imgPromises),
            new Promise<void>((resolve) =>
              setTimeout(resolve, Math.max(10, deadlineMs - Date.now())),
            ),
          ]);
        }

        // Check visible <canvas> elements: give blank 2D/WebGL canvases a bounded
        // chance to finish initial paint frames
        const canvases = Array.from(document.querySelectorAll("canvas")).filter(
          (c) =>
            c.width > 0 && c.height > 0 && inView(c.getBoundingClientRect()),
        );
        if (canvases.length > 0 && Date.now() < deadlineMs) {
          const hasPaintedPixels = (
            canvas: HTMLCanvasElement,
          ): boolean | null => {
            try {
              const ctx2d = canvas.getContext("2d");
              if (!ctx2d) return null; // WebGL / bitmaprenderer — cannot sample via 2D
              const w = canvas.width;
              const h = canvas.height;
              const sampleCols = 4;
              const sampleRows = 4;
              for (let r = 0; r < sampleRows; r++) {
                for (let c = 0; c < sampleCols; c++) {
                  const sx = Math.min(
                    w - 1,
                    Math.floor(((c + 0.5) * w) / sampleCols),
                  );
                  const sy = Math.min(
                    h - 1,
                    Math.floor(((r + 0.5) * h) / sampleRows),
                  );
                  const px = ctx2d.getImageData(sx, sy, 1, 1).data;
                  if (px[3]! > 0) return true;
                }
              }
              return false;
            } catch {
              return null; // SecurityError (tainted) or WebGL context
            }
          };

          const canvasCap = Math.min(deadlineMs, Date.now() + 600);
          let attempts = 0;
          while (Date.now() < canvasCap && attempts < 6) {
            const anyBlank = canvases.some(
              (c) => hasPaintedPixels(c) === false,
            );
            if (!anyBlank && attempts >= 1) break;
            attempts++;
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 100);
              requestAnimationFrame(() => {
                clearTimeout(t);
                resolve();
              });
            });
          }
        }
      }, mediaBudget)
      .catch(() => {});
  }

  // 3. Short DOM mutation quiet (defeats background 1Hz timer throttling via host-side polling)
  const domBudget = Math.min(SETTLE_DOM_MAX_MS, remaining());
  if (domBudget > DOM_QUIET_MS && !signal?.aborted) {
    await waitForDomQuietInPage(
      page,
      DOM_QUIET_MS,
      domBudget,
      undefined,
      signal,
    );
  }

  // 4. Double requestAnimationFrame (<= 400ms deadlock guard)
  const rafBudget = Math.min(SETTLE_RAF_MAX_MS, remaining());
  if (rafBudget > 20 && !signal?.aborted) {
    await page
      .evaluate(async (maxMs) => {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, maxMs);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              clearTimeout(timer);
              resolve();
            });
          });
        });
      }, rafBudget)
      .catch(() => {});
  }
}

/**
 * Waits until the DOM has no structural/text mutations for `quietMs` (up to `maxWaitMs`).
 * When `document.hidden` is true (in-page timers throttled to 1Hz), holds the observer
 * solely inside an opaque Playwright `JSHandle` (zero properties or Symbols on `window`/`document`),
 * guarded by an in-page hard self-destruct timer so it can never leak if the tab detaches,
 * and omits `attributes: true` to avoid CSS animation/hover mutation storms.
 */
export async function waitForDomQuietInPage(
  page: Page,
  quietMs: number,
  maxWaitMs: number,
  selector?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  const deadline = Date.now() + maxWaitMs;
  const canUseHandle = typeof page.evaluateHandle === "function";

  if (!canUseHandle) {
    // Minimal fallback for test fakes without `evaluateHandle` (single self-contained closure, zero globals)
    const res = await page
      .evaluate(
        async ({ qMs, maxMs, sel }) => {
          const root = sel
            ? document.querySelector(sel)
            : (document.body ?? document.documentElement);
          if (!root || typeof MutationObserver === "undefined") return true;
          return await new Promise<boolean>((resolve) => {
            let finished = false;
            const finish = (settled: boolean) => {
              if (finished) return;
              finished = true;
              clearTimeout(quietTimer);
              clearTimeout(maxTimer);
              obs.disconnect();
              resolve(settled);
            };
            let quietTimer = setTimeout(() => finish(true), qMs);
            const maxTimer = setTimeout(() => finish(false), maxMs);
            const obs = new MutationObserver(() => {
              clearTimeout(quietTimer);
              quietTimer = setTimeout(() => finish(true), qMs);
            });
            obs.observe(root, {
              childList: true,
              subtree: true,
              characterData: true,
            });
          });
        },
        { qMs: quietMs, maxMs: maxWaitMs, sel: selector ?? null },
      )
      .catch(() => true);
    return Boolean(res);
  }

  let handle: JSHandle<{
    hidden: boolean;
    settled: boolean;
    epoch: number;
    cleanup?: () => void;
  }> | null = null;
  try {
    handle = await page
      .evaluateHandle(
        async ({ qMs, maxMs, sel }) => {
          const root = sel
            ? document.querySelector(sel)
            : (document.body ?? document.documentElement);
          if (!root || typeof MutationObserver === "undefined") {
            return { hidden: false, settled: true, epoch: 0 };
          }
          const observeOpts = {
            childList: true,
            subtree: true,
            characterData: true,
          };
          if (document.hidden) {
            const state = {
              hidden: true,
              settled: false,
              epoch: 0,
              cleanup: () => {},
            };
            const obs = new MutationObserver(() => {
              state.epoch++;
            });
            obs.observe(root, observeOpts);
            const hardMaxMs = Math.max(250, Math.min(maxMs + 1_000, 65_000));
            const selfDestruct = setTimeout(() => state.cleanup(), hardMaxMs);
            state.cleanup = () => {
              clearTimeout(selfDestruct);
              obs.disconnect();
            };
            return state;
          }
          return await new Promise<{
            hidden: boolean;
            settled: boolean;
            epoch: number;
          }>((resolve) => {
            let epoch = 0;
            let finished = false;
            const finish = (settled: boolean) => {
              if (finished) return;
              finished = true;
              clearTimeout(quietTimer);
              clearTimeout(maxTimer);
              obs.disconnect();
              resolve({ hidden: false, settled, epoch });
            };
            let quietTimer = setTimeout(() => finish(true), qMs);
            const maxTimer = setTimeout(() => finish(false), maxMs);
            const obs = new MutationObserver(() => {
              epoch++;
              clearTimeout(quietTimer);
              quietTimer = setTimeout(() => finish(true), qMs);
            });
            obs.observe(root, observeOpts);
          });
        },
        { qMs: quietMs, maxMs: maxWaitMs, sel: selector ?? null },
      )
      .catch(() => null);

    if (!handle) return true;
    const initial = await handle
      .evaluate((st) => ({
        hidden: Boolean(st?.hidden),
        settled: Boolean(st?.settled),
        epoch: typeof st?.epoch === "number" ? st.epoch : 0,
      }))
      .catch(() => ({ hidden: false, settled: true, epoch: 0 }));

    if (!initial.hidden) {
      return initial.settled;
    }

    // Host-side unthrottled polling loop when document.hidden is true
    let lastEpoch = initial.epoch;
    while (Date.now() < deadline && !signal?.aborted) {
      const waitSlice = Math.min(quietMs, Math.max(10, deadline - Date.now()));
      await sleep(waitSlice);
      if (signal?.aborted) return false;
      const nextEpoch = await handle
        .evaluate((st) => (typeof st?.epoch === "number" ? st.epoch : -1))
        .catch(() => -1);
      if (nextEpoch < 0) return false;
      if (nextEpoch === lastEpoch) return true;
      lastEpoch = nextEpoch;
    }
    return false;
  } finally {
    if (handle) {
      await handle
        .evaluate((st) => {
          st?.cleanup?.();
        })
        .catch(() => {});
      await handle.dispose().catch(() => {});
    }
  }
}

async function readPageMetrics(
  page: Page,
  cdp: CDPSession,
): Promise<PageMetrics> {
  const [layoutResult, domMetrics] = await Promise.all([
    cdp.send("Page.getLayoutMetrics").catch(() => null),
    page.evaluate(() => ({
      x: window.visualViewport?.pageLeft ?? window.scrollX,
      y: window.visualViewport?.pageTop ?? window.scrollY,
      viewportW: window.innerWidth,
      viewportH: window.innerHeight,
      scrollWidth: Math.max(
        document.documentElement?.scrollWidth ?? 0,
        document.body?.scrollWidth ?? 0,
        window.innerWidth,
      ),
      scrollHeight: Math.max(
        document.documentElement?.scrollHeight ?? 0,
        document.body?.scrollHeight ?? 0,
        window.innerHeight,
      ),
      dpr: window.devicePixelRatio || 1,
    })),
  ]);

  const cssContent = layoutResult?.cssContentSize;
  const cssViewport = layoutResult?.cssVisualViewport;
  const rawViewport = layoutResult?.layoutViewport;
  const cssLayout = layoutResult?.cssLayoutViewport;
  const pageZoom =
    rawViewport?.clientWidth &&
    cssLayout?.clientWidth &&
    cssLayout.clientWidth > 0
      ? rawViewport.clientWidth / cssLayout.clientWidth
      : (cssViewport?.zoom ?? 1);

  return {
    x: cssViewport?.pageX ?? domMetrics.x,
    y: cssViewport?.pageY ?? domMetrics.y,
    viewportW: Math.max(
      1,
      Math.round(cssViewport?.clientWidth ?? domMetrics.viewportW),
    ),
    viewportH: Math.max(
      1,
      Math.round(cssViewport?.clientHeight ?? domMetrics.viewportH),
    ),
    scrollWidth: Math.max(
      domMetrics.scrollWidth,
      Math.ceil(cssContent?.width ?? 0),
    ),
    scrollHeight: Math.max(
      domMetrics.scrollHeight,
      Math.ceil(cssContent?.height ?? 0),
    ),
    dpr: domMetrics.dpr,
    pageZoom: Number.isFinite(pageZoom) && pageZoom > 0 ? pageZoom : 1,
  };
}

function classifyCaptureError(
  error: unknown,
  isVisible: boolean,
  fallbackTimeoutMs: number,
): StepError {
  if (error instanceof StepError) {
    if (error.message === "screenshot-aborted") {
      return new StepError("The screenshot was aborted");
    }
    const match = /^screenshot-tile-timeout:(\d+)$/.exec(error.message);
    if (match) {
      if (!isVisible) return new StepError(HIDDEN_TAB_MESSAGE);
      const sec = Math.round((Number(match[1]) / 1000) * 10) / 10;
      return new StepError(
        `The screenshot timed out after ${sec} s (compositor did not produce a frame). Retry with --timeout <ms> or --no-settle`,
      );
    }
    return error;
  }
  if (!isVisible) return new StepError(HIDDEN_TAB_MESSAGE);
  const raw = error instanceof Error ? error.message : String(error);
  if (/timed?\s*out/i.test(raw)) {
    const sec = Math.round((fallbackTimeoutMs / 1000) * 10) / 10;
    return new StepError(`The screenshot timed out after ${sec} s`);
  }
  return new StepError(raw.split("\n")[0] || "Screenshot failed");
}

/**
 * Six-step scroll-and-stitch lossless PNG pipeline for tall pages/elements
 * (>8,192 physical px) or single-shot fallback.
 */
async function captureTiledPng(options: {
  page: Page;
  cdp: CDPSession;
  rect: RectCss;
  metrics: PageMetrics;
  locator?: Locator;
  settle: boolean;
  keepSticky: boolean;
  deadline: number;
  totalBudgetMs: number;
  signal?: AbortSignal;
}): Promise<{ data: Buffer; tiles: number; dpr: number }> {
  const {
    page,
    cdp,
    locator,
    settle,
    keepSticky,
    deadline,
    totalBudgetMs,
    signal,
  } = options;
  let { rect, metrics } = options;
  if (signal?.aborted) {
    throw new StepError("screenshot-aborted");
  }

  const estPhysW = Math.ceil(rect.width * metrics.dpr);
  const estPhysH = Math.ceil(rect.height * metrics.dpr);
  if (estPhysW * estPhysH > MAX_STITCH_PIXELS) {
    throw new StepError(
      `Target area (${estPhysW}×${estPhysH} px) exceeds the 256 MP safety limit. Target a smaller element or lower zoom`,
    );
  }

  // Step 1: Save original scroll position, force instant scroll, and hide scrollbars
  // Store all temporary state inside an opaque Playwright JSHandle (zero data-* attributes,
  // zero window/document globals, zero tool-branded fingerprints).
  const canUseHandle = typeof page.evaluateHandle === "function";
  type TiledCaptureRestoreState = {
    origScroll: { x: number; y: number };
    styleEl: HTMLStyleElement | null;
    hiddenEls: Array<{ el: HTMLElement; prevVis: string; prevPri: string }>;
  };
  let restoreHandle: JSHandle<TiledCaptureRestoreState> | null = null;
  let fallbackOrigScroll: { x: number; y: number } = { x: 0, y: 0 };

  if (canUseHandle) {
    restoreHandle = await page.evaluateHandle(() => {
      const origScroll = { x: window.scrollX, y: window.scrollY };
      const styleEl = document.createElement("style");
      styleEl.textContent = [
        "html, body { scroll-behavior: auto !important; scrollbar-width: none !important; }",
        "html::-webkit-scrollbar, body::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }",
      ].join("\n");
      (document.head ?? document.documentElement).appendChild(styleEl);
      return {
        origScroll,
        styleEl,
        hiddenEls: [] as Array<{
          el: HTMLElement;
          prevVis: string;
          prevPri: string;
        }>,
      };
    });
  } else {
    fallbackOrigScroll = await page.evaluate(() => ({
      x: window.scrollX,
      y: window.scrollY,
    }));
  }

  try {
    // Re-read metrics after scrollbar removal
    metrics = await readPageMetrics(page, cdp);
    if (!locator) {
      rect = {
        x: 0,
        y: 0,
        width: metrics.scrollWidth,
        height: metrics.scrollHeight,
      };
    }

    // Step 2: Pre-scroll warmup to trigger lazy-loaded images & IntersectionObserver
    if (settle) {
      const preScrollBudget = Math.min(
        10_000,
        Math.max(0, (deadline - Date.now()) * 0.25),
      );
      const preDeadline = Date.now() + preScrollBudget;
      const stepPx = Math.max(200, Math.floor(metrics.viewportH * 0.85));
      const targetStartY = Math.max(0, Math.floor(rect.y));
      const targetEndY = Math.ceil(rect.y + rect.height);
      let steps = 0;

      for (
        let y = targetStartY;
        y < targetEndY &&
        steps < MAX_PRE_SCROLL_STEPS &&
        Date.now() < preDeadline &&
        !signal?.aborted;
        y += stepPx
      ) {
        steps++;
        await page
          .evaluate(async (scrollY) => {
            window.scrollTo({
              left: window.scrollX,
              top: scrollY,
              behavior: "instant",
            });
            for (const img of Array.from(
              document.querySelectorAll<HTMLImageElement>(
                'img[loading="lazy"]',
              ),
            )) {
              const r = img.getBoundingClientRect();
              if (r.bottom >= -200 && r.top <= window.innerHeight + 200) {
                img.loading = "eager";
                void img.decode?.().catch(() => {});
              }
            }
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 80);
              requestAnimationFrame(() => {
                clearTimeout(t);
                resolve();
              });
            });
          }, y)
          .catch(() => {});
      }

      // Scroll back to start and re-measure in case lazy content expanded height
      await page.evaluate(
        ({ x, y }) => window.scrollTo({ left: x, top: y, behavior: "instant" }),
        { x: locator ? Math.max(0, Math.floor(rect.x)) : 0, y: targetStartY },
      );

      metrics = await readPageMetrics(page, cdp);
      if (locator) {
        const refreshedBox = await locator.boundingBox().catch(() => null);
        if (refreshedBox && refreshedBox.width > 0 && refreshedBox.height > 0) {
          const s = await page.evaluate(() => ({
            x: window.scrollX,
            y: window.scrollY,
          }));
          rect = {
            x: refreshedBox.x + s.x,
            y: refreshedBox.y + s.y,
            width: refreshedBox.width,
            height: refreshedBox.height,
          };
        }
      } else {
        rect = {
          x: 0,
          y: 0,
          width: metrics.scrollWidth,
          height: metrics.scrollHeight,
        };
      }

      const settleBudget = Math.min(
        2_500,
        Math.max(0, deadline - Date.now() - 4_000),
      );
      await settleBeforeScreenshot(page, settleBudget, signal);
    }

    if (signal?.aborted) {
      throw new StepError("screenshot-aborted");
    }

    // Re-check 256MP safety cap after potential lazy height expansion
    const finalEstW = Math.ceil(rect.width * metrics.dpr);
    const finalEstH = Math.ceil(rect.height * metrics.dpr);
    if (finalEstW * finalEstH > MAX_STITCH_PIXELS) {
      throw new StepError(
        `Target area (${finalEstW}×${finalEstH} px) exceeds the 256 MP safety limit after lazy load`,
      );
    }

    const targetTop = Math.max(0, rect.y);
    const targetBottom = rect.y + rect.height;
    const targetLeft = Math.max(0, rect.x);
    const targetWidth = rect.width;
    const scrollTargetX = locator ? Math.max(0, Math.floor(targetLeft)) : 0;

    let capturedBottomCss = targetTop;
    let stickyHidden = false;
    let lockedWidthPx: number | null = null;
    let lastDpr = metrics.dpr;
    const tiles: Buffer[] = [];

    // Step 3 & Step 4: Scroll tile by tile, hiding fixed/sticky from Tile 2 onward
    while (
      capturedBottomCss < targetBottom - 0.5 &&
      tiles.length < MAX_CAPTURE_TILES
    ) {
      if (signal?.aborted) {
        throw new StepError("screenshot-aborted");
      }
      const remaining = deadline - Date.now();
      if (remaining <= 200) {
        throw new StepError(
          `The tiled screenshot exceeded its ${Math.round(totalBudgetMs / 1000)} s timeout after ${tiles.length} tiles`,
        );
      }

      // Starting on tile index 1 (second screen), temporarily hide fixed/sticky overlays
      // via inline visibility restoration tracked in `restoreHandle` (never `display: none`,
      // and zero `data-*` attribute fingerprints).
      if (tiles.length === 1 && !keepSticky && !stickyHidden && restoreHandle) {
        stickyHidden = true;
        const hideOverlays = (
          elOrNull: Element | null,
          state: TiledCaptureRestoreState,
        ) => {
          const protectedSet = new Set<Element>();
          if (elOrNull) {
            for (
              let cur: Element | null = elOrNull;
              cur;
              cur = cur.parentElement
            ) {
              protectedSet.add(cur);
            }
          }
          const vw = window.innerWidth;
          const vh = window.innerHeight;
          const root = document.body ?? document.documentElement;
          if (!root) return;
          const SKIP_TAGS = new Set([
            "SCRIPT",
            "STYLE",
            "NOSCRIPT",
            "TEMPLATE",
            "LINK",
            "META",
            "BR",
            "WBR",
            "SVG",
            "PATH",
          ]);
          const MAX_NODES = 3_000;
          const MAX_SCAN_MS = 40;
          const scanStart = performance.now();
          const toHide: HTMLElement[] = [];

          // Read phase: walk DOM with node & time budgets, zero DOM writes inside loop
          const walker = document.createTreeWalker(
            root,
            NodeFilter.SHOW_ELEMENT,
            {
              acceptNode(node) {
                const el = node as Element;
                if (SKIP_TAGS.has(el.tagName)) return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
              },
            },
          );
          let visited = 0;
          let node = walker.nextNode() as Element | null;
          while (node && visited < MAX_NODES) {
            visited++;
            if (
              (visited & 0x3f) === 0 &&
              performance.now() - scanStart >= MAX_SCAN_MS
            ) {
              break;
            }
            if (
              node instanceof HTMLElement &&
              node !== document.documentElement &&
              node !== document.body &&
              !protectedSet.has(node) &&
              !(elOrNull && node.contains(elOrNull))
            ) {
              const style = window.getComputedStyle(node);
              if (
                (style.position === "fixed" || style.position === "sticky") &&
                style.display !== "none" &&
                style.visibility !== "hidden" &&
                style.opacity !== "0"
              ) {
                const r = node.getBoundingClientRect();
                if (
                  r.width > 0 &&
                  r.height > 0 &&
                  node.scrollHeight <= vh * 1.5 &&
                  !(r.width >= vw * 0.9 && r.height >= vh * 0.85)
                ) {
                  toHide.push(node);
                }
              }
            }
            node = walker.nextNode() as Element | null;
          }

          // Write phase: mutate inline visibility once after all reads complete (no data-* attributes)
          for (const el of toHide) {
            state.hiddenEls.push({
              el,
              prevVis: el.style.getPropertyValue("visibility"),
              prevPri: el.style.getPropertyPriority("visibility"),
            });
            el.style.setProperty("visibility", "hidden", "important");
          }
        };

        if (locator) {
          await locator.evaluate(hideOverlays, restoreHandle).catch(() => {});
        } else {
          await page
            .evaluate((state) => {
              const vw = window.innerWidth;
              const vh = window.innerHeight;
              const root = document.body ?? document.documentElement;
              if (!root) return;
              const SKIP_TAGS = new Set([
                "SCRIPT",
                "STYLE",
                "NOSCRIPT",
                "TEMPLATE",
                "LINK",
                "META",
                "BR",
                "WBR",
                "SVG",
                "PATH",
              ]);
              const MAX_NODES = 3_000;
              const MAX_SCAN_MS = 40;
              const scanStart = performance.now();
              const toHide: HTMLElement[] = [];
              const walker = document.createTreeWalker(
                root,
                NodeFilter.SHOW_ELEMENT,
                {
                  acceptNode(node) {
                    const el = node as Element;
                    if (SKIP_TAGS.has(el.tagName)) {
                      return NodeFilter.FILTER_REJECT;
                    }
                    return NodeFilter.FILTER_ACCEPT;
                  },
                },
              );
              let visited = 0;
              let node = walker.nextNode() as Element | null;
              while (node && visited < MAX_NODES) {
                visited++;
                if (
                  (visited & 0x3f) === 0 &&
                  performance.now() - scanStart >= MAX_SCAN_MS
                ) {
                  break;
                }
                if (
                  node instanceof HTMLElement &&
                  node !== document.documentElement &&
                  node !== document.body
                ) {
                  const style = window.getComputedStyle(node);
                  if (
                    (style.position === "fixed" ||
                      style.position === "sticky") &&
                    style.display !== "none" &&
                    style.visibility !== "hidden" &&
                    style.opacity !== "0"
                  ) {
                    const r = node.getBoundingClientRect();
                    if (
                      r.width > 0 &&
                      r.height > 0 &&
                      node.scrollHeight <= vh * 1.5 &&
                      !(r.width >= vw * 0.9 && r.height >= vh * 0.85)
                    ) {
                      toHide.push(node);
                    }
                  }
                }
                node = walker.nextNode() as Element | null;
              }
              for (const el of toHide) {
                state.hiddenEls.push({
                  el,
                  prevVis: el.style.getPropertyValue("visibility"),
                  prevPri: el.style.getPropertyPriority("visibility"),
                });
                el.style.setProperty("visibility", "hidden", "important");
              }
            }, restoreHandle)
            .catch(() => {});
        }
      }

      const desiredY = Math.max(0, Math.floor(capturedBottomCss));
      const actual = await page.evaluate(
        async ({ left, top, doSettle }) => {
          window.scrollTo({ left, top, behavior: "instant" });
          if (doSettle) {
            const decodeJobs: Promise<unknown>[] = [];
            for (const img of Array.from(document.querySelectorAll("img"))) {
              const r = img.getBoundingClientRect();
              if (r.bottom >= 0 && r.top <= window.innerHeight) {
                if (img.loading === "lazy") img.loading = "eager";
                if (typeof img.decode === "function") {
                  decodeJobs.push(img.decode().catch(() => {}));
                }
              }
            }
            if (decodeJobs.length > 0) {
              await Promise.race([
                Promise.allSettled(decodeJobs),
                new Promise<void>((resolve) => setTimeout(resolve, 400)),
              ]);
            }
          }
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 150);
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                clearTimeout(t);
                resolve();
              });
            });
          });
          return {
            scrollX: window.scrollX,
            scrollY: window.scrollY,
            viewportW: window.innerWidth,
            viewportH: window.innerHeight,
            dpr: window.devicePixelRatio || 1,
          };
        },
        { left: scrollTargetX, top: desiredY, doSettle: settle },
      );

      lastDpr = actual.dpr;

      // Capture viewport as lossless PNG (NO clip -> avoids Retina scaling bug)
      const tileTimeout = Math.min(
        hiddenTabs.tileTimeoutMs,
        Math.max(1_000, deadline - Date.now()),
      );
      const rawTile = await hiddenTabs.captureScreenshotNudged(
        cdp,
        {
          format: "png",
          fromSurface: true,
          captureBeyondViewport: false,
          optimizeForSpeed: true,
        },
        tileTimeout,
        signal,
      );

      const tileInfo = readPngInfo(rawTile);
      const scaleY = tileInfo.height / Math.max(1, actual.viewportH);
      const scaleX = tileInfo.width / Math.max(1, actual.viewportW);

      // Step 5: Compute exact overlap crop from real `window.scrollY`
      const overlapTopCss = Math.max(0, capturedBottomCss - actual.scrollY);
      const cropTopPx = Math.min(
        tileInfo.height,
        Math.round(overlapTopCss * scaleY),
      );
      const tileBottomCss = actual.scrollY + actual.viewportH;
      const keepBottomCss = Math.min(tileBottomCss, targetBottom);
      const cropBottomPx = Math.min(
        tileInfo.height,
        Math.round((keepBottomCss - actual.scrollY) * scaleY),
      );
      const cropHeightPx = cropBottomPx - cropTopPx;

      if (cropHeightPx <= 0 || keepBottomCss <= capturedBottomCss + 0.5) {
        break;
      }

      let cropLeftPx = 0;
      let cropWidthPx = tileInfo.width;
      if (locator) {
        cropLeftPx = Math.max(
          0,
          Math.min(
            tileInfo.width - 1,
            Math.round((targetLeft - actual.scrollX) * scaleX),
          ),
        );
        cropWidthPx = Math.max(
          1,
          Math.min(
            tileInfo.width - cropLeftPx,
            Math.round(targetWidth * scaleX),
          ),
        );
      }
      if (lockedWidthPx === null) {
        lockedWidthPx = cropWidthPx;
      } else {
        cropWidthPx = Math.min(lockedWidthPx, tileInfo.width - cropLeftPx);
        if (cropWidthPx < lockedWidthPx) {
          cropLeftPx = Math.max(0, tileInfo.width - lockedWidthPx);
          cropWidthPx = Math.min(lockedWidthPx, tileInfo.width - cropLeftPx);
        }
      }

      const trimmed =
        cropLeftPx === 0 &&
        cropTopPx === 0 &&
        cropWidthPx === tileInfo.width &&
        cropHeightPx === tileInfo.height
          ? rawTile
          : await cropPng(
              rawTile,
              {
                x: cropLeftPx,
                y: cropTopPx,
                width: cropWidthPx,
                height: cropHeightPx,
              },
              { signal },
            );
      tiles.push(trimmed);
      capturedBottomCss = keepBottomCss;
    }

    if (!tiles.length) {
      throw new StepError("Tiled screenshot captured zero visible tiles");
    }

    const stitched = await stackPngs(tiles, {
      maxPixels: MAX_STITCH_PIXELS,
      signal,
    });
    return { data: stitched, tiles: tiles.length, dpr: lastDpr };
  } finally {
    // Step 6: 100% restore original scroll position, inline visibilities, and remove temporary style
    if (restoreHandle) {
      await page
        .evaluate((state) => {
          for (const item of state.hiddenEls) {
            if (item.prevVis) {
              item.el.style.setProperty(
                "visibility",
                item.prevVis,
                item.prevPri,
              );
            } else {
              item.el.style.removeProperty("visibility");
            }
          }
          state.styleEl?.remove();
          window.scrollTo({
            left: state.origScroll.x,
            top: state.origScroll.y,
            behavior: "instant",
          });
        }, restoreHandle)
        .catch(() => {});
      await restoreHandle.dispose().catch(() => {});
    } else {
      await page
        .evaluate((pos) => {
          window.scrollTo({
            left: pos.x,
            top: pos.y,
            behavior: "instant",
          });
        }, fallbackOrigScroll)
        .catch(() => {});
    }
  }
}

function buildScreenshotNote(
  meta: ScreenshotMetadata,
  elapsedMs: number,
): string {
  const dims =
    meta.width > 0 && meta.height > 0
      ? `${meta.width}×${meta.height} ${formatLabel(meta.format)}`
      : formatLabel(meta.format);
  const details: string[] = [];
  if (meta.strategy === "native") details.push("native");
  if (meta.dpr !== undefined) {
    const roundedDpr = Math.round(meta.dpr * 100) / 100;
    details.push(`dpr ${roundedDpr}`);
  }
  if (meta.tiles !== undefined && meta.tiles > 1) {
    details.push(`${meta.tiles} tiles`);
  }
  if (meta.downgradedFrom) {
    details.push(`png instead of ${meta.downgradedFrom}`);
  }
  details.push(formatDuration(elapsedMs));
  return `${dims} (${details.join(", ")})`;
}

/** Main entry point for the `screenshot` command handler. */
export async function runScreenshotCommand(ctx: StepContext): Promise<void> {
  const startedAt = Date.now();
  const parsed = parseScreenshotArgs(ctx.args);
  const {
    target,
    full,
    path: pathArg,
    requestedFormat,
    quality,
    scale: explicitScale,
    maxSide,
    fullRes,
    timeoutMs: explicitTimeout,
    settle,
    keepSticky,
  } = parsed;

  // --- Tier 0: Zero-CDP fast path (`chrome.tabs.captureVisibleTab`) ---
  const isPlainViewport = !full && !target;
  const canTryTier0 =
    ctx.native.preferred &&
    ctx.native.captureAvailable &&
    isPlainViewport &&
    requestedFormat !== "webp" &&
    (explicitScale === undefined || explicitScale === 1) &&
    maxSide === undefined &&
    !hiddenTabs.forceHidden;

  let tier0BackgroundFallback = false;
  if (canTryTier0) {
    const tabId = ctx.native.requireTabId();
    const nativeCall = ctx.native.captureVisibleTab(tabId, {
      format: requestedFormat,
      ...(requestedFormat === "jpeg" ? { quality } : {}),
    });
    if (nativeCall) {
      const nativeResult = await nativeCall;
      if (nativeResult.ok) {
        const data = Buffer.from(nativeResult.data, "base64");
        const parsedSize = readImageSize(data);
        const actualFormat: ScreenshotFormat =
          nativeResult.mimeType === "image/png" ? "png" : "jpeg";
        const meta: ScreenshotMetadata = {
          format: actualFormat,
          mimeType: nativeResult.mimeType,
          width: parsedSize?.width ?? nativeResult.width ?? 0,
          height: parsedSize?.height ?? nativeResult.height ?? 0,
          dpr: nativeResult.dpr,
          tiles: 1,
          strategy: "native",
        };
        ctx.note(buildScreenshotNote(meta, Date.now() - startedAt));
        let savedPath: string | undefined;
        if (pathArg) {
          savedPath = await ctx.io.writeFile(pathArg, data);
          ctx.note(`saved to ${savedPath}`);
        }
        ctx.image(data, meta.mimeType, savedPath);
        return;
      }
      if (ctx.native.strict) {
        throw new StepError(
          `Native viewport screenshot unavailable (${nativeResult.fallbackReason}): ${nativeResult.message ?? "keep the tab active in a visible window, or switch to --mode auto / --mode debugger"}`,
        );
      }
      if (
        nativeResult.fallbackReason === "tab-not-active" ||
        nativeResult.fallbackReason === "window-not-visible"
      ) {
        tier0BackgroundFallback = true;
      }
      // In `auto` mode, transparently fall through to Tier 1 CDP capture.
    }
  } else if (
    ctx.native.strict &&
    (ctx.native.available || ctx.native.captureAvailable)
  ) {
    throw new StepError(
      "Strict `native` mode only supports active-tab PNG/JPEG viewport screenshots. Use `--mode auto` or `--mode debugger` for --full, element targets, WebP, or scaling",
    );
  }

  // --- Tier 1: CDP capture (foreground active tabs skip unnecessary focus emulation & screencast) ---
  const page = await ctx.page();
  const cdp = await ctx.internalCdp();
  const tabIsActive = ctx.isTabActive?.() ?? false;
  const foregroundVisible =
    tabIsActive &&
    !tier0BackgroundFallback &&
    (await hiddenTabs.isVisible(page));
  if (!foregroundVisible) {
    await hiddenTabs.ensureVisible(page);
    await hiddenTabs.wakeLifecycle(cdp);
  }
  await setCursorHidden(page, true);

  let data: Buffer;
  let meta: ScreenshotMetadata;

  try {
    const runCapture = async () => {
      // Plain viewport capture (NO CDP `clip` by default to avoid Retina corner-shrink bug!)
      if (isPlainViewport) {
        const totalBudgetMs = computeScreenshotTimeoutMs(1, explicitTimeout);
        const deadline = startedAt + totalBudgetMs;
        if (settle) {
          const settleBudget = Math.min(
            5_000,
            Math.max(0, (deadline - Date.now()) * 0.4),
          );
          await settleBeforeScreenshot(page, settleBudget, ctx.signal);
        }
        const metrics = await readPageMetrics(page, cdp);
        const needsViewportScale =
          (explicitScale !== undefined && explicitScale !== 1) ||
          (maxSide !== undefined &&
            Math.max(metrics.viewportW, metrics.viewportH) > maxSide);

        let format = requestedFormat;
        let downgradedFrom: ScreenshotFormat | undefined;
        const physW = Math.ceil(metrics.viewportW * metrics.dpr);
        const physH = Math.ceil(metrics.viewportH * metrics.dpr);
        if (
          format === "webp" &&
          (physW > WEBP_MAX_SIDE_PX || physH > WEBP_MAX_SIDE_PX)
        ) {
          downgradedFrom = "webp";
          format = "png";
        }

        const params: CaptureScreenshotCdpParams = {
          format,
          ...(format !== "png" ? { quality } : {}),
          fromSurface: true,
          captureBeyondViewport: false,
          optimizeForSpeed: true,
        };
        if (needsViewportScale) {
          const scale =
            explicitScale ??
            Math.min(
              1,
              maxSide! / Math.max(metrics.viewportW, metrics.viewportH),
            );
          params.clip = {
            x: Math.max(0, Math.round(metrics.x)),
            y: Math.max(0, Math.round(metrics.y)),
            width: Math.max(1, Math.round(metrics.viewportW)),
            height: Math.max(1, Math.round(metrics.viewportH)),
            scale,
          };
        }

        const tileTimeout = Math.min(
          hiddenTabs.tileTimeoutMs,
          Math.max(1_000, deadline - Date.now()),
        );
        try {
          const buf = await hiddenTabs.captureScreenshotNudged(
            cdp,
            params,
            tileTimeout,
            ctx.signal,
          );
          const size = readImageSize(buf);
          return {
            data: buf,
            meta: {
              format,
              mimeType: mimeTypeForFormat(format),
              width: size?.width ?? physW,
              height: size?.height ?? physH,
              dpr: metrics.dpr,
              tiles: 1,
              strategy: "cdp-single" as const,
              ...(downgradedFrom ? { downgradedFrom } : {}),
            },
          };
        } catch (error) {
          const visible = await hiddenTabs.isVisible(page);
          throw classifyCaptureError(error, visible, tileTimeout);
        }
      }

      // Target element or --full capture
      let locator: Locator | undefined;
      let rect: RectCss;
      const initialMetrics = await readPageMetrics(page, cdp);

      if (target) {
        locator = await resolveOne(page, target);
        await locator.evaluate((el) => {
          const box = el.getBoundingClientRect();
          if (box.bottom < 0 || box.top > window.innerHeight) {
            el.scrollIntoView({ block: "start", behavior: "instant" });
          }
        });
        const box = await locator.boundingBox();
        if (!box || box.width <= 0 || box.height <= 0) {
          throw new StepError(`${target.source} isn't visible`);
        }
        const scroll = await page.evaluate(() => ({
          x: window.scrollX,
          y: window.scrollY,
        }));
        rect = {
          x: box.x + scroll.x,
          y: box.y + scroll.y,
          width: box.width,
          height: box.height,
        };
      } else {
        rect = {
          x: 0,
          y: 0,
          width: initialMetrics.scrollWidth,
          height: initialMetrics.scrollHeight,
        };
      }

      const estimatedTiles = Math.max(
        1,
        Math.ceil(rect.height / Math.max(1, initialMetrics.viewportH)),
      );
      const totalBudgetMs = computeScreenshotTimeoutMs(
        estimatedTiles,
        explicitTimeout,
      );
      const deadline = startedAt + totalBudgetMs;

      const physW = Math.ceil(rect.width * initialMetrics.dpr);
      const physH = Math.ceil(rect.height * initialMetrics.dpr);
      const canSingleShot =
        physH <= MAX_TILE_PHYS_PX && physW <= MAX_TILE_PHYS_PX;

      if (canSingleShot) {
        if (settle) {
          const settleBudget = Math.min(
            5_000,
            Math.max(0, (deadline - Date.now()) * 0.35),
          );
          await settleBeforeScreenshot(page, settleBudget, ctx.signal);
        }

        // Re-read rect after settle if target may have shifted
        if (locator) {
          const box = await locator.boundingBox().catch(() => null);
          if (box && box.width > 0 && box.height > 0) {
            const scroll = await page.evaluate(() => ({
              x: window.scrollX,
              y: window.scrollY,
            }));
            rect = {
              x: box.x + scroll.x,
              y: box.y + scroll.y,
              width: box.width,
              height: box.height,
            };
          }
        }

        // Determine single-shot scale:
        // - `--path` without `--max-side`/`--scale` preserves full native resolution!
        // - `--full-res` preserves full native resolution even inline!
        // - Explicit `--scale` or `--max-side` is always honored.
        // - Inline without `--path`/`--full-res`/`--max-side`/`--scale` uses a readable cap.
        let scale = 1;
        if (explicitScale !== undefined) {
          scale = explicitScale;
        } else if (fullRes || (pathArg && maxSide === undefined)) {
          scale = 1;
        } else if (maxSide !== undefined) {
          scale = Math.min(1, maxSide / Math.max(rect.width, rect.height));
        } else {
          const longest = Math.max(rect.width, rect.height);
          if (longest > DEFAULT_INLINE_MAX_SIDE) {
            const rawScale = DEFAULT_INLINE_MAX_SIDE / longest;
            const minReadableScale = Math.min(
              1,
              MIN_READABLE_INLINE_WIDTH / Math.max(1, rect.width),
            );
            scale = Math.max(rawScale, minReadableScale);
          }
        }

        let format = requestedFormat;
        let downgradedFrom: ScreenshotFormat | undefined;
        const outW = Math.ceil(rect.width * initialMetrics.dpr * scale);
        const outH = Math.ceil(rect.height * initialMetrics.dpr * scale);
        if (
          format === "webp" &&
          (outW > WEBP_MAX_SIDE_PX || outH > WEBP_MAX_SIDE_PX)
        ) {
          downgradedFrom = "webp";
          format = "png";
        } else if (
          format === "jpeg" &&
          (outW > JPEG_MAX_SIDE_PX || outH > JPEG_MAX_SIDE_PX)
        ) {
          downgradedFrom = "jpeg";
          format = "png";
        }

        const singleParams: CaptureScreenshotCdpParams = {
          format,
          ...(format !== "png" ? { quality } : {}),
          clip: {
            x: Math.max(0, Math.round(rect.x)),
            y: Math.max(0, Math.round(rect.y)),
            width: Math.max(1, Math.round(rect.width)),
            height: Math.max(1, Math.round(rect.height)),
            scale,
          },
          captureBeyondViewport: true,
          fromSurface: true,
          optimizeForSpeed: true,
        };

        const singleTimeout = Math.min(
          hiddenTabs.tileTimeoutMs,
          Math.max(1_000, deadline - Date.now()),
        );

        try {
          const buf = await hiddenTabs.captureScreenshotNudged(
            cdp,
            singleParams,
            singleTimeout,
            ctx.signal,
          );
          const size = readImageSize(buf);
          return {
            data: buf,
            meta: {
              format,
              mimeType: mimeTypeForFormat(format),
              width: size?.width ?? outW,
              height: size?.height ?? outH,
              dpr: initialMetrics.dpr,
              tiles: 1,
              strategy: "cdp-single" as const,
              ...(downgradedFrom ? { downgradedFrom } : {}),
            },
          };
        } catch (singleError) {
          // If hidden tab or overall budget already expired, report immediately;
          // otherwise seamlessly fall back to the 6-step tiled capture pipeline.
          const visible = await hiddenTabs.isVisible(page);
          if (!visible || deadline - Date.now() < 2_000) {
            throw classifyCaptureError(singleError, visible, singleTimeout);
          }
        }
      }

      // Six-step tiled scroll-and-stitch lossless PNG path (physH > 8192 or single-shot fallback)
      try {
        const tiled = await captureTiledPng({
          page,
          cdp,
          rect,
          metrics: initialMetrics,
          locator,
          settle,
          keepSticky,
          deadline,
          totalBudgetMs,
          signal: ctx.signal,
        });
        const size = readImageSize(tiled.data);
        const downgradedFrom =
          requestedFormat !== "png" ? requestedFormat : undefined;
        return {
          data: tiled.data,
          meta: {
            format: "png" as const,
            mimeType: "image/png" as const,
            width: size?.width ?? physW,
            height: size?.height ?? physH,
            dpr: tiled.dpr,
            tiles: tiled.tiles,
            strategy: "cdp-tiled" as const,
            ...(downgradedFrom ? { downgradedFrom } : {}),
          },
        };
      } catch (tiledError) {
        const visible = await hiddenTabs.isVisible(page);
        throw classifyCaptureError(tiledError, visible, totalBudgetMs);
      }
    };

    const captured = foregroundVisible
      ? await runCapture()
      : await hiddenTabs.withFocusEmulation(page, () =>
          hiddenTabs.withScreencastWakeup(cdp, runCapture, ctx.signal),
        );

    data = captured.data;
    meta = captured.meta;
  } finally {
    await setCursorHidden(page, false);
  }

  ctx.note(buildScreenshotNote(meta, Date.now() - startedAt));
  let savedPath: string | undefined;
  if (pathArg) {
    savedPath = await ctx.io.writeFile(pathArg, data);
    ctx.note(`saved to ${savedPath}`);
  }
  ctx.image(data, meta.mimeType, savedPath);
}
