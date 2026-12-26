/**
 * Navigation and waiting commands: `goto`, `back`, `forward`, `reload`, `wait`.
 *
 * In `auto` and `native` modes, `goto`, `reload`, `back`, `forward`, and
 * selector/text/URL/load/DOM-quiet `wait` run via zero-CDP native extension ops
 * first, keeping Chrome free of the debugging infobar unless CDP is needed.
 */
import { waitForLoad } from "@/commands/actions";
import {
  evaluateInPage,
  isNativeFallbackError,
  NAVIGATION_STEP_MS,
  normalizeUrl,
  positional,
  timeoutFlag,
  urlGlobToRegexSource,
  urlMatcher,
} from "@/commands/handlers/shared";
import { isPageClosedError, sleep, StepError } from "@/commands/output";
import type { ParsedArgs } from "@/commands/parser";
import { waitForDomQuietInPage } from "@/commands/screenshot-engine";
import { parseTarget, toLocator } from "@/commands/targets";
import {
  type CommandDef,
  type StepContext,
  TIMEOUT_MAX_MS,
} from "@/commands/types";

const WAIT_UNTIL_VALUES = [
  "commit",
  "domcontentloaded",
  "load",
  "networkidle",
] as const;
type WaitUntilValue = (typeof WAIT_UNTIL_VALUES)[number];

function parseWaitUntilFlag(
  value: string | true | undefined,
): WaitUntilValue | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !WAIT_UNTIL_VALUES.includes(value as WaitUntilValue)
  ) {
    throw new StepError(`--wait-until takes ${WAIT_UNTIL_VALUES.join(", ")}`);
  }
  return value as WaitUntilValue;
}

function isSleep(args: ParsedArgs) {
  const first = args.positional[0];
  return (
    !!first &&
    !first.quoted &&
    /^\d+$/.test(first.text) &&
    !args.flags.network &&
    !args.flags.load &&
    args.flags.fn === undefined &&
    args.flags.text === undefined &&
    args.flags.gone === undefined &&
    args.flags["gone-target"] === undefined &&
    args.flags.response === undefined &&
    args.flags.url === undefined &&
    args.flags.quiet === undefined
  );
}

function parseQuietMs(flag: string | true): number {
  if (flag === true) throw new StepError("--quiet takes milliseconds (> 0)");
  const ms = Number(flag);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new StepError("--quiet takes milliseconds (> 0)");
  }
  return Math.min(Math.round(ms), TIMEOUT_MAX_MS);
}

async function waitNativeDomQuiet(
  ctx: StepContext,
  tabId: number,
  quietMs: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let sinceEpoch: number | undefined;

  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const result = await ctx.native.wait(tabId, {
      domQuiet:
        sinceEpoch !== undefined ? { quietMs, sinceEpoch } : { quietMs },
      timeoutMs: remaining,
    });
    const dq = result.domQuiet;
    if (result.matched || dq?.settled) return true;
    if (dq?.hidden) {
      // Background tab: sleep unthrottled in the Node host process, then re-poll epoch
      if (sinceEpoch !== undefined && dq.epoch === sinceEpoch) {
        return true;
      }
      sinceEpoch = dq.epoch;
      const waitSlice = Math.min(quietMs, Math.max(10, deadline - Date.now()));
      if (waitSlice <= 0) break;
      await sleep(waitSlice);
      continue;
    }
    break;
  }
  return false;
}

async function tryNativeHistoryMove(
  ctx: StepContext,
  direction: "back" | "forward",
): Promise<boolean> {
  if (!ctx.native.preferred || !ctx.native.available) return false;
  const tabId = ctx.native.requireTabId();
  try {
    const before = await ctx.native.getTab(tabId);
    const { value } = await ctx.native.executeScript(tabId, {
      world: "MAIN",
      code: `() => {
        if (history.length <= 1 && location.href === "about:blank") {
          return { empty: true };
        }
        history.${direction}();
        return { empty: false };
      }`,
      timeoutMs: 5_000,
    });
    if ((value as { empty?: boolean })?.empty) {
      throw new StepError(`There's no page to go ${direction} to`);
    }
    // Wait briefly for the history navigation to commit and settle
    const pollUntil = Date.now() + 400;
    let current = await ctx.native.getTab(tabId);
    while (
      current.url === before.url &&
      current.status !== "loading" &&
      Date.now() < pollUntil
    ) {
      await sleep(40);
      current = await ctx.native.getTab(tabId);
    }
    if (current.status === "loading") {
      try {
        await ctx.native.wait(tabId, { timeoutMs: 10_000 });
      } catch {
        ctx.note("the page is still loading");
      }
    } else {
      await ctx.native.getTab(tabId).catch(() => {});
    }
    return true;
  } catch (error) {
    if (error instanceof StepError) throw error;
    if (!ctx.native.strict && isNativeFallbackError(error)) {
      return false;
    }
    throw error;
  }
}

export const navigationCommands: CommandDef[] = [
  {
    name: "goto",
    usage:
      "goto <url> [--wait-until commit|domcontentloaded|load|networkidle] [--timeout <ms>]   # the first goto opens a background tab of your own",
    help: "Opens a URL in the current tab (the first time, in a new background tab of your own). Waits for the load event (up to 10 s) by default, or the requested --wait-until state (commit, domcontentloaded, load, networkidle) with optional --timeout <ms> (up to 60000). Uses zero-CDP native navigation first in auto/native mode when waiting for load.",
    flags: { "wait-until": true, timeout: true },
    navigates: true,
    noPage: true,
    maxArgs: 1,
    timeoutMs: (args) =>
      args.flags.timeout !== undefined
        ? Math.max(NAVIGATION_STEP_MS, timeoutFlag(args) + 5_000)
        : NAVIGATION_STEP_MS,
    async run(ctx) {
      const url = normalizeUrl(positional(ctx.args, 0, "<url>"));
      const waitUntil = parseWaitUntilFlag(ctx.args.flags["wait-until"]);
      const hasExplicitTimeout = ctx.args.flags.timeout !== undefined;
      const navTimeout = timeoutFlag(ctx.args, 30_000);
      const loadTimeout = hasExplicitTimeout ? navTimeout : 10_000;
      const needsCdpWaitUntil = waitUntil === "networkidle";
      const nativeWaitUntil =
        waitUntil === "commit"
          ? "none"
          : waitUntil === "domcontentloaded"
            ? "loading"
            : "complete";

      if (needsCdpWaitUntil && ctx.native?.strict) {
        throw new StepError(
          `--wait-until ${waitUntil} requires CDP (omit --mode native or use --wait-until load|domcontentloaded|commit)`,
        );
      }

      if (
        !needsCdpWaitUntil &&
        ctx.native?.preferred &&
        ctx.native?.available
      ) {
        try {
          const existing = ctx.currentTabId();
          let targetTabId = existing;
          let finalUrl = url;
          let status = "complete";
          if (existing === null) {
            const created = await ctx.native.ensureTabForGoto(
              url,
              navTimeout,
              nativeWaitUntil,
            );
            targetTabId = created.tabId;
            finalUrl = created.tab?.url || url;
            status = created.tab?.status ?? "complete";
          } else {
            const nav = await ctx.native.navigate(
              existing,
              url,
              navTimeout,
              nativeWaitUntil,
            );
            finalUrl = nav.tab.url || url;
            status = nav.tab.status ?? "complete";
          }
          if (
            nativeWaitUntil === "complete" &&
            status !== "complete" &&
            targetTabId !== null &&
            hasExplicitTimeout
          ) {
            const waited = await ctx.native
              .wait(targetTabId, { timeoutMs: loadTimeout })
              .catch(() => null);
            if (waited?.matched) status = "complete";
          }
          if (nativeWaitUntil === "complete" && status !== "complete") {
            ctx.note("the page is still loading");
          }
          if (finalUrl && finalUrl !== url && finalUrl !== `${url}/`) {
            ctx.note(`→ ${finalUrl}`);
          }
          return;
        } catch (error) {
          if (error instanceof StepError) throw error;
          if (ctx.native.strict || !isNativeFallbackError(error)) {
            throw error;
          }
        }
      }

      const page = await ctx.pageForGoto();
      await page.goto(url, {
        waitUntil: waitUntil ?? "commit",
        timeout: navTimeout,
      });
      if (!waitUntil && !(await waitForLoad(page, loadTimeout, ctx.signal))) {
        ctx.note("the page is still loading");
      }
      if (page.url() !== url && page.url() !== `${url}/`) {
        ctx.note(`→ ${page.url()}`);
      }
    },
  },
  ...(["back", "forward", "reload"] as const).map((name): CommandDef => ({
    name,
    usage: name === "back" ? "back | forward | reload" : name,
    listed: name === "back",
    help: `${name === "reload" ? "Reloads the page" : `Goes ${name} in the tab's history`}, waiting for the load event (up to 10 s).`,
    navigates: name === "reload",
    maxArgs: 0,
    async run(ctx) {
      if (ctx.native.preferred && ctx.native.available) {
        if (name === "reload") {
          const tabId = ctx.native.requireTabId();
          try {
            const res = await ctx.native.reload(tabId, 10_000);
            if (res.tab.status !== "complete") {
              ctx.note("the page is still loading");
            }
            return;
          } catch (error) {
            if (error instanceof StepError) throw error;
            if (ctx.native.strict || !isNativeFallbackError(error)) {
              throw error;
            }
          }
        } else if (await tryNativeHistoryMove(ctx, name)) {
          return;
        }
      }

      const page = await ctx.page();
      const options = { waitUntil: "commit" as const, timeout: 10_000 };
      const response =
        name === "back"
          ? await page.goBack(options)
          : name === "forward"
            ? await page.goForward(options)
            : await page.reload(options);
      if (!response && name !== "reload" && page.url() === "about:blank") {
        throw new StepError(`There's no page to go ${name} to`);
      }
      if (!(await waitForLoad(page))) ctx.note("the page is still loading");
    },
  })),
  {
    name: "wait",
    usage:
      'wait <ms> | wait --text "<text>" | wait --gone "<text>" | wait --gone-target <target> | wait --url <glob> | wait --response <url-glob> | wait --quiet <ms> | wait --network | wait --load | wait --fn "<js>" | wait <target>',
    help: 'Waits a number of ms (up to 60000), or until text appears/disappears, a target element disappears (--gone-target <target>), the URL matches (glob with * and **, or substring), a network response matching a URL glob/substring arrives (--response <url-glob>, uses CDP), DOM mutations quiet down (--quiet <ms>), network is idle (--network), load finishes (--load), a JS expression returns truthy (--fn "<js>"), or the target is visible. Times out after 10 s; change it with --timeout <ms>.',
    flags: {
      text: true,
      gone: true,
      "gone-target": true,
      url: true,
      response: true,
      quiet: true,
      network: false,
      load: false,
      fn: true,
      timeout: true,
    },
    noPage: true,
    maxArgs: 1,
    whileDialog: (args) => isSleep(args),
    timeoutMs: (args) =>
      isSleep(args)
        ? Math.min(Number(args.positional[0].text), TIMEOUT_MAX_MS)
        : timeoutFlag(args),
    async run(ctx) {
      const { flags } = ctx.args;
      const first = ctx.args.positional[0];
      const modes = [
        typeof flags.text === "string",
        typeof flags.gone === "string",
        typeof flags["gone-target"] === "string",
        typeof flags.url === "string",
        typeof flags.response === "string",
        flags.quiet !== undefined,
        !!flags.network,
        !!flags.load,
        typeof flags.fn === "string",
        !!first,
      ].filter(Boolean).length;

      if (modes > 1) {
        throw new StepError("wait takes one condition at a time");
      }
      if (flags.response === "") {
        throw new StepError("--response takes a URL glob or substring");
      }
      if (flags["gone-target"] === "") {
        throw new StepError("--gone-target takes a target selector or ref");
      }
      if (first && isSleep(ctx.args)) {
        await sleep(Math.min(Number(first.text), TIMEOUT_MAX_MS));
        return;
      }

      const timeout = timeoutFlag(ctx.args);

      // Zero-CDP native wait fast paths in auto/native modes
      if (ctx.native?.preferred && ctx.native?.available && !flags.network) {
        if (typeof flags.response === "string") {
          const useNativeResponse =
            (ctx.native.strict || !ctx.isCdpAttached?.()) &&
            typeof ctx.native.netArm === "function";
          if (useNativeResponse) {
            const tabId = ctx.native.requireTabId();
            const pattern = flags.response;
            try {
              await ctx.native.netArm!(tabId, {
                urlPatterns: [pattern],
              });
              const res = await ctx.native.wait(tabId, {
                netCaptureMatch: pattern,
                timeoutMs: timeout,
              });
              if (!res.matched) {
                throw new StepError(
                  `Timed out after ${timeout} ms waiting for a response matching ${JSON.stringify(pattern)}`,
                );
              }
              if (res.capture) {
                ctx.note(
                  `${res.capture.status ?? ""} ${res.capture.url}`.trim(),
                );
              }
              return;
            } catch (error) {
              if (error instanceof StepError) throw error;
              if (ctx.native.strict || !isNativeFallbackError(error)) {
                throw error;
              }
            }
          }
        } else {
          const parsedTarget = first ? parseTarget(first.text) : undefined;
          const parsedGoneTarget =
            typeof flags["gone-target"] === "string"
              ? parseTarget(flags["gone-target"])
              : undefined;
          const targetSupportsNative =
            (!parsedTarget || parsedTarget.kind === "css") &&
            (!parsedGoneTarget || parsedGoneTarget.kind === "css");
          if (targetSupportsNative) {
            const tabId = ctx.native.requireTabId();
            try {
              if (flags.load) {
                const res = await ctx.native.wait(tabId, {
                  timeoutMs: timeout,
                });
                if (!res.matched) {
                  throw new StepError(
                    `Timed out after ${timeout} ms waiting for page load`,
                  );
                }
                return;
              }
              if (typeof flags.text === "string") {
                const res = await ctx.native.wait(tabId, {
                  text: flags.text,
                  timeoutMs: timeout,
                });
                if (!res.matched) {
                  throw new StepError(
                    `Timed out after ${timeout} ms waiting for the text ${JSON.stringify(flags.text)}`,
                  );
                }
                return;
              }
              if (typeof flags.gone === "string") {
                const res = await ctx.native.wait(tabId, {
                  goneText: flags.gone,
                  timeoutMs: timeout,
                });
                if (!res.matched) {
                  throw new StepError(
                    `Timed out after ${timeout} ms waiting for ${JSON.stringify(flags.gone)} to go away`,
                  );
                }
                return;
              }
              if (parsedGoneTarget && parsedGoneTarget.kind === "css") {
                const deadline = Date.now() + timeout;
                const selector = parsedGoneTarget.selector;
                for (;;) {
                  if (ctx.signal?.aborted) throw new StepError("Wait aborted");
                  const sliceBudget = Math.min(
                    1_500,
                    Math.max(100, deadline - Date.now()),
                  );
                  const { value } = await ctx.native.executeScript(tabId, {
                    world: "ISOLATED",
                    args: [selector, sliceBudget],
                    code: `async (sel, maxWaitMs) => {
                      const isVisible = (el) => {
                        if (!(el instanceof Element)) return false;
                        const r = el.getBoundingClientRect();
                        if (r.width === 0 && r.height === 0) return false;
                        let cur = el;
                        while (cur) {
                          if (cur.hasAttribute("hidden")) return false;
                          if (cur.getAttribute("aria-hidden") === "true") return false;
                          const st = getComputedStyle(cur);
                          if (
                            st.display === "none" ||
                            Number(st.opacity) === 0 ||
                            (cur === el && (st.visibility === "hidden" || st.visibility === "collapse"))
                          ) {
                            return false;
                          }
                          const root = cur.getRootNode();
                          cur = cur.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
                        }
                        return true;
                      };
                      const isGone = () => {
                        for (const el of document.querySelectorAll(sel)) {
                          if (isVisible(el)) return false;
                        }
                        return true;
                      };
                      if (isGone()) return true;
                      if (document.hidden || typeof MutationObserver === "undefined") return false;
                      return await new Promise((resolve) => {
                        let done = false;
                        const finish = (ok) => {
                          if (done) return;
                          done = true;
                          clearTimeout(t);
                          obs.disconnect();
                          resolve(ok);
                        };
                        const obs = new MutationObserver(() => { if (isGone()) finish(true); });
                        obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class", "hidden", "aria-hidden"] });
                        const t = setTimeout(() => finish(isGone()), maxWaitMs);
                      });
                    }`,
                    timeoutMs: Math.max(500, sliceBudget + 500),
                  });
                  if (value) return;
                  if (Date.now() >= deadline) {
                    throw new StepError(
                      `Timed out after ${timeout} ms waiting for ${parsedGoneTarget.source} to go away`,
                    );
                  }
                  await sleep(200);
                }
              }
              if (typeof flags.url === "string") {
                const urlOpt = flags.url.includes("*")
                  ? { urlRegex: urlGlobToRegexSource(flags.url) }
                  : { urlIncludes: flags.url };
                const res = await ctx.native.wait(tabId, {
                  ...urlOpt,
                  timeoutMs: timeout,
                });
                if (!res.matched) {
                  throw new StepError(
                    `Timed out after ${timeout} ms waiting for a URL matching ${flags.url}`,
                  );
                }
                return;
              }
              if (flags.quiet !== undefined) {
                const quietMs = parseQuietMs(flags.quiet);
                const settled = await waitNativeDomQuiet(
                  ctx,
                  tabId,
                  quietMs,
                  timeout,
                );
                if (!settled) {
                  throw new StepError(
                    `Timed out after ${timeout} ms waiting for DOM quiet (${quietMs} ms)`,
                  );
                }
                return;
              }
              if (parsedTarget && parsedTarget.kind === "css") {
                const res = await ctx.native.wait(tabId, {
                  selector: parsedTarget.selector,
                  timeoutMs: timeout,
                });
                if (!res.matched) {
                  throw new StepError(
                    `Timed out after ${timeout} ms waiting for ${parsedTarget.source}`,
                  );
                }
                return;
              }
              if (typeof flags.fn === "string") {
                const fnSrc = flags.fn;
                const deadline = Date.now() + timeout;
                for (;;) {
                  if (ctx.signal?.aborted) throw new StepError("Wait aborted");
                  let value: unknown;
                  try {
                    const res = await ctx.native.executeScript(tabId, {
                      code: fnSrc,
                      world: "MAIN",
                      timeoutMs: Math.max(200, deadline - Date.now()),
                    });
                    value = res.value;
                  } catch (error) {
                    if (isPageClosedError(error)) throw error;
                    const msg =
                      error instanceof Error ? error.message : String(error);
                    if (/SyntaxError/.test(msg)) {
                      throw new StepError(msg.split("\n")[0]);
                    }
                    if (!ctx.native.strict && isNativeFallbackError(error)) {
                      throw error;
                    }
                    // Transient runtime error while the DOM is updating; keep polling until timeout
                    value = false;
                  }
                  if (value) return;
                  if (Date.now() >= deadline) {
                    throw new StepError(
                      `Timed out after ${timeout} ms waiting for condition`,
                    );
                  }
                  await sleep(200);
                }
              }
            } catch (error) {
              if (error instanceof StepError) throw error;
              if (ctx.native.strict || !isNativeFallbackError(error)) {
                const msg =
                  error instanceof Error ? error.message : String(error);
                if (/timed?\s*out/i.test(msg)) {
                  throw new StepError(`Timed out after ${timeout} ms`);
                }
                throw error;
              }
              // Fall through to CDP on CSP/unsupported native errors in `auto` mode
            }
          }
        }
      }

      if (typeof flags.response === "string" && ctx.native.strict) {
        throw new StepError(
          "wait --response requires CDP (omit --mode native or use `wait <selector>` / `wait --text`)",
        );
      }

      const page = await ctx.page();

      if (flags.network) {
        try {
          await page.waitForLoadState("networkidle", { timeout });
        } catch {
          throw new StepError(
            `Timed out after ${timeout} ms waiting for network idle. Pages with polling, SSE, or WebSockets rarely go idle; try \`wait <selector>\`, \`wait --text "<text>"\`, \`wait --response <url-glob>\`, or \`wait --quiet <ms>\``,
          );
        }
        return;
      }

      if (typeof flags.response === "string") {
        const pattern = flags.response;
        const matches = urlMatcher(pattern);
        try {
          const response = await page.waitForResponse(
            (res) => matches(res.url()),
            { timeout },
          );
          ctx.note(`${response.status()} ${response.url()}`);
        } catch {
          throw new StepError(
            `Timed out after ${timeout} ms waiting for a response matching ${JSON.stringify(pattern)}. Make sure the request fires while waiting (e.g. start \`wait --response\` before/when triggering it), verify the URL pattern with \`requests\`, or raise --timeout <ms>`,
          );
        }
        return;
      }

      if (flags.load) {
        if (!(await waitForLoad(page, timeout))) {
          throw new StepError(
            `Timed out after ${timeout} ms waiting for page load`,
          );
        }
        return;
      }

      if (flags.quiet !== undefined) {
        const quietMs = parseQuietMs(flags.quiet);
        const settled = await waitForDomQuietInPage(
          page,
          quietMs,
          timeout,
          undefined,
          ctx.signal,
        );
        if (!settled) {
          throw new StepError(
            `Timed out after ${timeout} ms waiting for DOM quiet (${quietMs} ms)`,
          );
        }
        return;
      }

      let check: () => Promise<boolean>;
      let what: string;
      if (typeof flags.text === "string") {
        const locator = page.getByText(flags.text);
        check = () =>
          locator
            .filter({ visible: true })
            .count()
            .then((n) => n > 0);
        what = `the text ${JSON.stringify(flags.text)}`;
      } else if (typeof flags.gone === "string") {
        const locator = page.getByText(flags.gone);
        check = () =>
          locator
            .filter({ visible: true })
            .count()
            .then((n) => n === 0);
        what = `${JSON.stringify(flags.gone)} to go away`;
      } else if (typeof flags["gone-target"] === "string") {
        const t = parseTarget(flags["gone-target"]);
        const locator = toLocator(page, t);
        check = () =>
          locator
            .filter({ visible: true })
            .count()
            .then((n) => n === 0);
        what = `${t.source} to go away`;
      } else if (typeof flags.url === "string") {
        const matches = urlMatcher(flags.url);
        check = async () => matches(page.url());
        what = `a URL matching ${flags.url}`;
      } else if (typeof flags.fn === "string") {
        const fnSrc = flags.fn;
        check = async () => {
          try {
            return Boolean(await evaluateInPage(page, fnSrc));
          } catch (error) {
            if (isPageClosedError(error)) throw error;
            if (error instanceof Error && /SyntaxError/.test(error.message)) {
              throw new StepError(error.message.split("\n")[0]);
            }
            return false;
          }
        };
        what = "condition";
      } else if (first) {
        const t = parseTarget(first.text);
        const locator = toLocator(page, t);
        check = () =>
          locator
            .filter({ visible: true })
            .count()
            .then((n) => n > 0);
        what = t.source;
      } else {
        throw new StepError(
          "wait takes <ms>, --text, --gone, --gone-target, --url, --response, --quiet, --network, --load, --fn or a <target>",
        );
      }

      const deadline = Date.now() + timeout;
      // A check can hang (e.g. while a dialog blocks the page), so each gets only the time that's left
      const checkInTime = () =>
        Promise.race([
          check().catch((error) => {
            if (error instanceof StepError || isPageClosedError(error)) {
              throw error;
            }
            return false;
          }),
          sleep(Math.max(0, deadline - Date.now())).then(() => false),
        ]);
      while (!(await checkInTime())) {
        if (ctx.signal?.aborted) {
          throw new StepError("Wait aborted");
        }
        if (Date.now() >= deadline) {
          throw new StepError(
            `Timed out after ${timeout} ms waiting for ${what}`,
          );
        }
        await sleep(100);
      }
    },
  },
];
