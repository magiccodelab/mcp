/**
 * Shared helpers for command handlers (argument parsing, URL normalization,
 * pointer actions, page evaluation, and navigation settling).
 */
import type { CDPSession, Page } from "playwright-core";

import {
  ACTION_TIMEOUT_MS,
  click,
  type PointerTarget,
  resolveOne,
  withPointer,
  withSettle,
} from "@/commands/actions";
import { hiddenTabs } from "@/commands/hidden-tabs";
import { StepError } from "@/commands/output";
import type { ParsedArgs } from "@/commands/parser";
import { parseTarget, type Target } from "@/commands/targets";
import { type StepContext, TIMEOUT_MAX_MS } from "@/commands/types";

export const NAVIGATION_STEP_MS = 45_000;
export const TYPE_KEYS_MAX_CHARS = 200;
export const BODY_TIMEOUT_MS = 10_000;

export function positional(
  args: ParsedArgs,
  index: number,
  what: string,
): string {
  const token = args.positional[index];
  if (!token) throw new StepError(`Missing ${what}`);
  return token.text;
}

export function target(args: ParsedArgs, index = 0, what = "<target>"): Target {
  return parseTarget(positional(args, index, what));
}

export function timeoutFlag(args: ParsedArgs, fallback = 10_000): number {
  const value = args.flags.timeout;
  if (value === undefined) return fallback;
  if (value === true) throw new StepError("--timeout takes milliseconds");
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new StepError("--timeout takes milliseconds");
  }
  return Math.min(ms, TIMEOUT_MAX_MS);
}

export async function settled(
  ctx: StepContext,
  page: Page,
  action: () => Promise<unknown>,
  options?: { settle?: boolean; waitNavMs?: number },
) {
  const noSettle =
    options?.settle === false || Boolean(ctx.args.flags["no-settle"]);
  const waitNavFlag = ctx.args.flags["wait-nav"];
  let waitNavMs = options?.waitNavMs;
  if (waitNavMs === undefined && waitNavFlag !== undefined) {
    if (waitNavFlag === true) {
      waitNavMs = 500;
    } else {
      const parsed = Number(waitNavFlag);
      if (!Number.isFinite(parsed) || parsed < 0) {
        throw new StepError("--wait-nav takes milliseconds (>= 0)");
      }
      waitNavMs = Math.min(parsed, 10_000);
    }
  }
  const { loadTimedOut } = await withSettle(page, action, {
    settle: !noSettle,
    waitNavMs,
    signal: ctx.signal,
  });
  if (loadTimedOut) ctx.note("the page is still loading");
}

export function normalizeUrl(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (/^(localhost|127\.|\[::1\])/.test(url)) return `http://${url}`;
  return `https://${url}`;
}

/** Converts a glob pattern (`*.example.com/**`) to a regex source string. */
export function urlGlobToRegexSource(pattern: string): string {
  const source = pattern
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return `^${source}$`;
}

/** Turns `*.example.com/**` into a regex; without `*`, matches a substring. */
export function urlMatcher(pattern: string): (url: string) => boolean {
  if (!pattern.includes("*")) return (url) => url.includes(pattern);
  const regex = new RegExp(urlGlobToRegexSource(pattern));
  return (url) => regex.test(url);
}

/** Whether a native extension error reflects CSP or capability limits and should fall back to CDP in `auto` mode. */
export function isNativeFallbackError(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "EXTENSION_CAPABILITY_MISSING"
  ) {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error);
  return /EXTENSION_CAPABILITY_MISSING|MV3 extension CSP|Page CSP blocked|unsafe-eval|Content Security Policy|Refused to evaluate|nativeTabOps|nativeCapture|does not advertise|does not support|Unknown method|not supported|Cannot access contents of url|Cannot access a chrome:\/\/|extensions gallery cannot be scripted/i.test(
    msg,
  );
}

export async function withCommandPointer<T>(
  ctx: StepContext,
  action: (page: Page, point: PointerTarget) => Promise<T>,
): Promise<T> {
  const page = await ctx.page();
  const t = target(ctx.args);
  const locator = await resolveOne(page, t);
  return withPointer(locator, t.source, (point) => action(page, point));
}

export async function setChecked(ctx: StepContext, checked: boolean) {
  const page = await ctx.page();
  const t = target(ctx.args);
  const locator = await resolveOne(page, t);
  let current: boolean;
  try {
    current = await locator.isChecked({ timeout: ACTION_TIMEOUT_MS });
  } catch {
    throw new StepError(`${t.source} isn't a checkbox, radio or switch`);
  }
  if (current === checked) {
    ctx.note(`already ${checked ? "checked" : "unchecked"}`);
    return;
  }
  await withPointer(locator, t.source, (point) =>
    settled(ctx, page, () => click(page, point)),
  );
  if ((await locator.isChecked().catch(() => !checked)) !== checked) {
    throw new StepError(
      `Clicking ${t.source} didn't ${checked ? "check" : "uncheck"} it`,
    );
  }
}

export async function fillLike(ctx: StepContext, page: Page, submit: boolean) {
  if (!submit) return;
  await hiddenTabs.ensureVisible(page);
  await settled(ctx, page, () => page.keyboard.press("Enter"));
}

type CachedIsolatedWorld = {
  cdp: CDPSession;
  frameId: string;
  contextId: number;
  dispose: () => void;
};

const isolatedWorldCache = new WeakMap<Page, CachedIsolatedWorld>();

function clearIsolatedWorldCache(page: Page): void {
  const existing = isolatedWorldCache.get(page);
  if (existing) {
    existing.dispose();
    isolatedWorldCache.delete(page);
  }
}

async function getOrCreateIsolatedWorld(
  page: Page,
  cdp: CDPSession,
): Promise<number> {
  const cached = isolatedWorldCache.get(page);
  if (cached && cached.cdp === cdp) {
    return cached.contextId;
  }
  clearIsolatedWorldCache(page);
  const tree = await cdp.send("Page.getFrameTree");
  const frameId = tree.frameTree.frame.id;
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
    frameId,
    worldName: "",
    grantUniveralAccess: true,
  });
  const onNav = (frame: unknown) => {
    if (frame === page.mainFrame()) {
      clearIsolatedWorldCache(page);
    }
  };
  const onClose = () => {
    clearIsolatedWorldCache(page);
  };
  page.on("framenavigated", onNav);
  page.on("close", onClose);
  isolatedWorldCache.set(page, {
    cdp,
    frameId,
    contextId: executionContextId,
    dispose: () => {
      page.off("framenavigated", onNav);
      page.off("close", onClose);
    },
  });
  return executionContextId;
}

function isStaleContextError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return /Cannot find context with specified id|Execution context was destroyed|No execution context/i.test(
    msg,
  );
}

/**
 * Runs `src` (a function or an expression) in the page, with the element as the
 * function's argument when `element` is given.
 *
 * Passes the resolved Element directly via `locator.evaluate` (using a synthetic
 * function object whose `toString()` wraps `src` so Playwright invokes CDP
 * `Runtime.callFunctionOn` with `isFunction: true`), avoiding any `window.__browsermcp_*`
 * global property leak, surviving strict page CSP, and working inside iframes.
 */
export async function evaluateInPage(
  page: Page,
  src: string,
  element?: Target,
  options?: { world?: "ISOLATED" | "MAIN"; cdp?: CDPSession },
) {
  const callExpression = `(async () => { const __fn = (${src}\n); return typeof __fn === "function" ? await __fn() : __fn; })()`;
  const runInIsolated = async (cdp: CDPSession, expression: string) => {
    const evalOnce = async () => {
      const contextId = await getOrCreateIsolatedWorld(page, cdp);
      return await cdp.send("Runtime.evaluate", {
        expression,
        contextId,
        awaitPromise: true,
        returnByValue: true,
      });
    };
    let evaluated;
    try {
      evaluated = await evalOnce();
    } catch (error) {
      if (!isStaleContextError(error)) throw error;
      clearIsolatedWorldCache(page);
      evaluated = await evalOnce();
    }
    if (evaluated.exceptionDetails) {
      const msg =
        evaluated.exceptionDetails.exception?.description ??
        evaluated.exceptionDetails.text ??
        "Evaluation failed";
      throw new StepError(msg.split("\n")[0]!);
    }
    return evaluated.result.value;
  };

  if (!element) {
    if (options?.world === "ISOLATED" && options.cdp) {
      return runInIsolated(options.cdp, callExpression);
    }
    return page.evaluate(callExpression);
  }

  if (options?.world === "ISOLATED") {
    if (!options.cdp) {
      throw new StepError(
        "Isolated-world eval requires a CDP session. Retry without --mode native",
      );
    }
    if (element.kind !== "css") {
      throw new StepError(
        "eval --world isolated with a ref or Playwright locator isn't supported over CDP (refusing to silently run in MAIN world). Pass a CSS selector or omit --world isolated",
      );
    }
    const selectorExpr = `(async () => {
      const __els = document.querySelectorAll(${JSON.stringify(element.selector)});
      if (__els.length === 0) return { __bmcpStatus: "missing" };
      if (__els.length > 1) return { __bmcpStatus: "multiple", count: __els.length };
      const __fn = (${src}\n);
      const __val = typeof __fn === "function" ? await __fn(__els[0]) : __fn;
      return { __bmcpStatus: "ok", value: __val };
    })()`;
    const outcome = (await runInIsolated(options.cdp, selectorExpr)) as {
      __bmcpStatus?: string;
      count?: number;
      value?: unknown;
    };
    if (outcome?.__bmcpStatus === "multiple") {
      throw new StepError(
        `${element.source} matched ${outcome.count} elements. Narrow the CSS selector`,
      );
    }
    if (outcome?.__bmcpStatus !== "ok") {
      throw new StepError(`Nothing matches ${element.source}`);
    }
    return outcome.value;
  }

  const locator = await resolveOne(page, element);
  const fn = Object.assign(() => {}, {
    toString: () =>
      `async (el) => { const __fn = (${src}\n); return typeof __fn === "function" ? await __fn(el) : __fn; }`,
  });
  return locator.evaluate(
    fn as unknown as (el: Element) => unknown,
    undefined,
    { timeout: ACTION_TIMEOUT_MS },
  );
}
