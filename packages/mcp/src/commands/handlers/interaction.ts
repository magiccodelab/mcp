/**
 * Page interaction commands: `click`, `hover`, `drag`, `scroll`, `fill`,
 * `type`, `press`, `select`, `check`, `uncheck`, `upload`, `dialog`.
 */
import {
  ACTION_TIMEOUT_MS,
  click,
  drag,
  FIND_TIMEOUT_MS,
  hover,
  moveCursor,
  resolveOne,
  withPointer,
} from "@/commands/actions";
import {
  fillLike,
  isNativeFallbackError,
  positional,
  setChecked,
  settled,
  target,
  TYPE_KEYS_MAX_CHARS,
  withCommandPointer,
} from "@/commands/handlers/shared";
import { hiddenTabs } from "@/commands/hidden-tabs";
import { sleep, StepError } from "@/commands/output";
import { parseTarget } from "@/commands/targets";
import type { CommandDef } from "@/commands/types";

const MODIFIERS = ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"] as const;
const SCROLL_DIRECTIONS = ["down", "up", "top", "bottom"] as const;

export const interactionCommands: CommandDef[] = [
  {
    name: "click",
    usage:
      "click <target> [--double] [--button right|middle] [--modifiers Shift,Control] [--force] [--no-settle] [--wait-nav [<ms>]]",
    help: "Clicks the element's center after scrolling it into view. Fails if it's hidden, disabled or covered (naming what covers it); --force skips those actionability checks. Uses zero-CDP native click for plain CSS targets in auto/native mode. Observes briefly for navigation (--no-settle to skip, --wait-nav [ms] to extend).",
    flags: {
      double: false,
      button: true,
      modifiers: true,
      force: false,
      "no-settle": false,
      "wait-nav": true,
    },
    maxArgs: 1,
    async run(ctx) {
      const t = target(ctx.args);
      const button = ctx.args.flags.button;
      if (
        button !== undefined &&
        !["left", "right", "middle"].includes(String(button))
      ) {
        throw new StepError("--button is left, right or middle");
      }
      const modifiers =
        typeof ctx.args.flags.modifiers === "string"
          ? ctx.args.flags.modifiers.split(",").map((key) => {
              const name = key.trim();
              if (!MODIFIERS.includes(name as (typeof MODIFIERS)[number])) {
                throw new StepError(
                  `--modifiers takes ${MODIFIERS.join(", ")}`,
                );
              }
              return name as (typeof MODIFIERS)[number];
            })
          : undefined;

      // Zero-CDP native click fast path for plain CSS targets when CDP is not already attached
      // (in `auto` mode, an already-attached tab reuses its CDP session + `settled()` so console/network
      // observers and SPA event ticks settle consistently without extra debugger overhead).
      const alreadyAttached = Boolean(ctx.isCdpAttached?.());
      const canUseNative =
        Boolean(ctx.native?.preferred && ctx.native?.available) &&
        (Boolean(ctx.native?.strict) || !alreadyAttached) &&
        t.kind === "css" &&
        !ctx.args.flags.double &&
        (button === undefined || button === "left") &&
        !modifiers;
      if (canUseNative) {
        const tabId = ctx.native.requireTabId();
        try {
          const queryRes = (
            await ctx.native.interact(tabId, {
              action: "query",
              params: { selector: t.selector },
            })
          ).value as { count?: number; visible?: boolean } | undefined;
          const count = queryRes?.count ?? 0;
          if (count > 1) {
            throw new StepError(
              `${t.source} matched ${count} elements. Use a ref from \`snapshot -i\`, add { exact: true }, or pick one with .first() or .nth(i)`,
            );
          }
          if (
            count === 1 &&
            (queryRes?.visible !== false || ctx.args.flags.force)
          ) {
            const beforeTab = !ctx.args.flags["no-settle"]
              ? await ctx.native.getTab(tabId).catch(() => null)
              : null;
            await ctx.native.interact(tabId, {
              action: "click",
              params: { selector: t.selector },
            });
            if (!ctx.args.flags["no-settle"] && !ctx.signal?.aborted) {
              const waitNavFlag = ctx.args.flags["wait-nav"];
              let observeMs = 80;
              if (waitNavFlag !== undefined) {
                if (waitNavFlag === true) {
                  observeMs = 500;
                } else {
                  const parsed = Number(waitNavFlag);
                  if (!Number.isFinite(parsed) || parsed < 0) {
                    throw new StepError("--wait-nav takes milliseconds (>= 0)");
                  }
                  observeMs = Math.min(parsed, 10_000);
                }
              }
              if (observeMs > 0) {
                await sleep(observeMs);
              }
              if (!ctx.signal?.aborted) {
                const afterTab = await ctx.native
                  .getTab(tabId)
                  .catch(() => null);
                if (
                  afterTab &&
                  (afterTab.status === "loading" ||
                    (beforeTab &&
                      afterTab.url !== beforeTab.url &&
                      afterTab.status !== "complete"))
                ) {
                  await ctx.native
                    .wait(tabId, { timeoutMs: 10_000 })
                    .catch(() => {
                      ctx.note("the page is still loading");
                    });
                }
              }
            }
            return;
          }
          if (ctx.native.strict) {
            throw new StepError(
              count === 0
                ? `Nothing matches ${t.source}. Run \`find "<text>"\` or \`snapshot -i\` to see what's on the page`
                : `${t.source} isn't visible`,
            );
          }
        } catch (error) {
          if (error instanceof StepError) throw error;
          if (ctx.native.strict || !isNativeFallbackError(error)) {
            throw error;
          }
        }
      }

      const page = await ctx.page();
      const locator = await resolveOne(page, t, undefined, ctx.signal);
      await withPointer(
        locator,
        t.source,
        async (point) => {
          await settled(ctx, page, () =>
            click(page, point, {
              button: button as "left" | undefined,
              clickCount: ctx.args.flags.double ? 2 : 1,
              modifiers,
            }),
          );
        },
        { force: Boolean(ctx.args.flags.force) },
      );
    },
  },
  {
    name: "hover",
    usage: "hover <target>",
    help: "Moves the mouse over the element.",
    maxArgs: 1,
    async run(ctx) {
      await withCommandPointer(ctx, hover);
    },
  },
  {
    name: "drag",
    usage: "drag <source> <target>",
    help: "Drags the source element onto the target with mouse input.",
    maxArgs: 2,
    async run(ctx) {
      const page = await ctx.page();
      const from = target(ctx.args, 0, "<source>");
      const to = target(ctx.args, 1, "<target>");
      await withPointer(
        await resolveOne(page, from),
        from.source,
        async (fromPoint) => {
          const toLocator = await resolveOne(page, to);
          const toBox = await toLocator.boundingBox();
          if (!toBox) throw new StepError(`${to.source} isn't visible`);
          await drag(page, fromPoint, {
            x: toBox.x + toBox.width / 2,
            y: toBox.y + toBox.height / 2,
          });
        },
      );
    },
  },
  {
    name: "scroll",
    usage:
      "scroll down|up [<px>] | scroll top|bottom | scroll <target>   # --in <target>: its scroll area",
    help: "Scrolls the page by <px> (most of a screen without it), to its top or bottom, or scrolls the target into view. When the page itself doesn't scroll (an app whose content scrolls in a pane), it scrolls the page's largest scroll area. --in scrolls the scroll area holding that element instead. down, up, top and bottom note where they ended, so for a list that loads more as you scroll, repeat `scroll bottom` with a `wait` until it stays at the bottom.",
    flags: { in: true },
    maxArgs: 2,
    async run(ctx) {
      const first = ctx.args.positional[0];
      if (!first) {
        throw new StepError("Missing down, up, top, bottom or <target>");
      }
      const direction = first.quoted
        ? undefined
        : SCROLL_DIRECTIONS.find((name) => name === first.text.toLowerCase());
      if (!direction) {
        if (ctx.args.positional[1] || ctx.args.flags.in !== undefined) {
          throw new StepError(
            "scroll <target> takes no <px> or --in. Use scroll down|up [<px>] --in <target>",
          );
        }
        const parsedTarget = parseTarget(first.text);
        if (
          ctx.native?.preferred &&
          ctx.native?.available &&
          parsedTarget.kind === "css"
        ) {
          const tabId = ctx.native.requireTabId();
          try {
            const { value } = await ctx.native.executeScript(tabId, {
              world: "ISOLATED",
              args: [parsedTarget.selector],
              code: `(sel) => {
                const els = document.querySelectorAll(sel);
                if (els.length === 0) return { status: "missing" };
                if (els.length > 1) return { status: "multiple", count: els.length };
                els[0].scrollIntoView({ block: "center", behavior: "instant" });
                return { status: "ok" };
              }`,
            });
            const outcome = value as { status?: string; count?: number };
            if (outcome?.status === "ok") return;
            if (outcome?.status === "multiple") {
              throw new StepError(
                `${parsedTarget.source} matched ${outcome.count} elements. Narrow the selector or use a ref`,
              );
            }
            if (ctx.native.strict) {
              throw new StepError(`Nothing matches ${parsedTarget.source}`);
            }
          } catch (error) {
            if (error instanceof StepError) throw error;
            if (ctx.native.strict || !isNativeFallbackError(error)) {
              throw error;
            }
          }
        }
        const page = await ctx.page();
        const locator = await resolveOne(
          page,
          parsedTarget,
          undefined,
          ctx.signal,
        );
        await hiddenTabs.ensureVisible(page);
        await locator.evaluate(
          (el) => el.scrollIntoView({ block: "center", behavior: "instant" }),
          undefined,
          { timeout: ACTION_TIMEOUT_MS },
        );
        return;
      }
      const pxToken = ctx.args.positional[1];
      const px = pxToken ? Number(pxToken.text) : null;
      if (pxToken && (direction === "top" || direction === "bottom")) {
        throw new StepError(`scroll ${direction} takes no <px>`);
      }
      if (px !== null && (!Number.isFinite(px) || px <= 0)) {
        throw new StepError("<px> is a number of pixels, more than 0");
      }
      const inFlag = ctx.args.flags.in;
      const inTarget =
        typeof inFlag === "string" ? parseTarget(inFlag) : undefined;

      // Zero-CDP native scroll fast path
      if (
        ctx.native?.preferred &&
        ctx.native?.available &&
        (!inTarget || inTarget.kind === "css")
      ) {
        const tabId = ctx.native.requireTabId();
        try {
          const { value } = await ctx.native.interact(tabId, {
            action: "scroll",
            params: {
              direction,
              ...(px !== null ? { distance: px } : {}),
              ...(inTarget ? { selector: inTarget.selector } : {}),
              steps: 1,
              minStepDelayMs: 0,
              maxStepDelayMs: 0,
            },
          });
          const res = value as
            | {
                scrollTop?: number;
                scrollHeight?: number;
                clientHeight?: number;
              }
            | undefined;
          const max = Math.max(
            0,
            Math.round((res?.scrollHeight ?? 0) - (res?.clientHeight ?? 0)),
          );
          const top = Math.round(res?.scrollTop ?? 0);
          // If the root didn't scroll at all and user didn't pass `--in`, an inner pane may scroll:
          // allow CDP fallback in `auto` mode only if needed, or report cleanly in `native` mode.
          if (max > 0 || inTarget || ctx.native.strict) {
            const what = inTarget ? "the scroll area" : "the page";
            if (max <= 0) ctx.note(`${what} doesn't scroll`);
            else if (top >= max - 1)
              ctx.note(`at the bottom of ${what}, ${max} px`);
            else if (top <= 0) ctx.note(`at the top of ${what}`);
            else ctx.note(`at ${top} of ${max} px`);
            return;
          }
        } catch (error) {
          if (error instanceof StepError) throw error;
          if (ctx.native.strict || !isNativeFallbackError(error)) {
            throw error;
          }
        }
      }

      const page = await ctx.page();
      const area = inTarget
        ? await resolveOne(page, inTarget, undefined, ctx.signal)
        : page.locator(":root");
      await hiddenTabs.ensureVisible(page);
      const { top, max, inner } = await area.evaluate(
        (el, [dir, stepPx, isPage]) => {
          const root = document.scrollingElement ?? document.documentElement;
          const scrolls = (node: Element) =>
            /auto|scroll|overlay/.test(getComputedStyle(node).overflowY) &&
            node.scrollHeight > node.clientHeight;
          let box: Element = root;
          for (
            let node: Element | null = el;
            node && node !== root;
            node =
              node.parentElement ??
              ((node.getRootNode() as ShadowRoot).host || null)
          ) {
            if (scrolls(node)) {
              box = node;
              break;
            }
          }
          if (
            isPage &&
            root.scrollHeight <= root.clientHeight &&
            document.body
          ) {
            const SKIP_TAGS = new Set([
              "SCRIPT",
              "STYLE",
              "NOSCRIPT",
              "TEMPLATE",
              "SVG",
              "PATH",
              "IMG",
              "BR",
              "WBR",
              "SPAN",
              "A",
              "B",
              "I",
              "STRONG",
              "EM",
              "SMALL",
              "CODE",
            ]);
            const MAX_NODES = 2_500;
            const MAX_SCAN_MS = 30;
            const scanStart = performance.now();
            const walker = document.createTreeWalker(
              document.body,
              NodeFilter.SHOW_ELEMENT,
              {
                acceptNode(node) {
                  const tag = (node as Element).tagName;
                  if (SKIP_TAGS.has(tag)) return NodeFilter.FILTER_REJECT;
                  return NodeFilter.FILTER_ACCEPT;
                },
              },
            );
            let largest = 0;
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
                node.scrollHeight > node.clientHeight &&
                /auto|scroll|overlay/.test(getComputedStyle(node).overflowY)
              ) {
                const rect = node.getBoundingClientRect();
                const visible =
                  Math.max(
                    0,
                    Math.min(rect.bottom, innerHeight) - Math.max(rect.top, 0),
                  ) *
                  Math.max(
                    0,
                    Math.min(rect.right, innerWidth) - Math.max(rect.left, 0),
                  );
                if (visible > largest) {
                  largest = visible;
                  box = node;
                }
              }
              node = walker.nextNode() as Element | null;
            }
          }
          const end = box.scrollHeight - box.clientHeight;
          const step =
            stepPx ??
            Math.round((box === root ? innerHeight : box.clientHeight) * 0.8);
          box.scrollTo({
            top:
              dir === "top"
                ? 0
                : dir === "bottom"
                  ? end
                  : box.scrollTop + (dir === "up" ? -step : step),
            behavior: "instant",
          });
          return {
            top: Math.round(box.scrollTop),
            max: Math.round(box.scrollHeight - box.clientHeight),
            inner: box !== root,
          };
        },
        [direction, px, typeof inFlag !== "string"] as const,
        { timeout: ACTION_TIMEOUT_MS },
      );
      const what = inner ? "the scroll area" : "the page";
      if (max <= 0) ctx.note(`${what} doesn't scroll`);
      else if (top >= max - 1) ctx.note(`at the bottom of ${what}, ${max} px`);
      else if (top <= 0) ctx.note(`at the top of ${what}`);
      else ctx.note(`at ${top} of ${max} px`);
    },
  },
  {
    name: "fill",
    usage:
      'fill <target> "<text>" [--submit] [--no-settle] [--wait-nav [<ms>]]',
    help: "Replaces the field's value (input, textarea, contenteditable) at once, without key presses. Uses zero-CDP native input for CSS targets in auto/native mode. For a field that reacts to typing (autocomplete, search as you type), click it and use type. --submit presses Enter after. The text isn't echoed back.",
    flags: { submit: false, "no-settle": false, "wait-nav": true },
    maxArgs: 2,
    echo: (args) =>
      `fill${args.positional.length >= 2 ? ` ${args.positional[0].text}` : ""}${args.flags.submit ? " --submit" : ""}`,
    async run(ctx) {
      if (ctx.args.positional.length < 2) {
        throw new StepError(
          'fill takes a target and the text: fill <target> "<text>"',
        );
      }
      const t = target(ctx.args);
      const text = positional(ctx.args, 1, '"<text>"');

      // Zero-CDP native input fast path for plain CSS targets when CDP is not already attached
      const alreadyAttached = Boolean(ctx.isCdpAttached?.());
      if (
        ctx.native?.preferred &&
        ctx.native?.available &&
        (ctx.native.strict || !alreadyAttached) &&
        t.kind === "css"
      ) {
        const tabId = ctx.native.requireTabId();
        try {
          const queryRes = (
            await ctx.native.interact(tabId, {
              action: "query",
              params: { selector: t.selector },
            })
          ).value as { count?: number } | undefined;
          const count = queryRes?.count ?? 0;
          if (count > 1) {
            throw new StepError(
              `${t.source} matched ${count} elements. Use a ref from \`snapshot -i\` or pick one with .first() or .nth(i)`,
            );
          }
          if (count === 1) {
            await ctx.native.interact(tabId, {
              action: "input",
              params: {
                selector: t.selector,
                value: text,
                clear: true,
                submit: Boolean(ctx.args.flags.submit),
              },
            });
            return;
          }
          if (ctx.native.strict) {
            throw new StepError(
              `Nothing matches ${t.source}. Run \`find "<text>"\` or \`snapshot -i\` to see what's on the page`,
            );
          }
        } catch (error) {
          if (error instanceof StepError) throw error;
          if (ctx.native.strict || !isNativeFallbackError(error)) {
            throw error;
          }
        }
      }

      const page = await ctx.page();
      const locator = await resolveOne(page, t, undefined, ctx.signal);
      const box = await locator.boundingBox().catch(() => null);
      if (box) {
        await moveCursor(page, box.x + box.width / 2, box.y + box.height / 2);
      }
      await locator.fill(text, { force: true, timeout: ACTION_TIMEOUT_MS });
      await fillLike(ctx, page, !!ctx.args.flags.submit);
    },
  },
  {
    name: "type",
    usage:
      'type "<text>" [--submit] [--slowly] [--paste]   # key by key, into the focused element',
    help: `Types into the focused element key by key, as a person would, so fields that react to keys (autocomplete, search as you type) respond. Text over ${TYPE_KEYS_MAX_CHARS} characters is inserted at once instead. --slowly waits between keys (for fields that drop fast keys), --paste inserts the text at once without key presses, --submit presses Enter after. The text isn't echoed back.`,
    flags: { submit: false, slowly: false, paste: false },
    maxArgs: 1,
    echo: (args) =>
      `type${args.flags.submit ? " --submit" : ""}${args.flags.slowly ? " --slowly" : ""}${args.flags.paste ? " --paste" : ""}`,
    async run(ctx) {
      const page = await ctx.page();
      const text = positional(ctx.args, 0, '"<text>"');
      const focused = await page.evaluate(() => {
        let el = document.activeElement;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        return !!el && el !== document.body;
      });
      if (!focused) {
        throw new StepError(
          'Nothing is focused. Click a field first, or use `fill <target> "<text>"`',
        );
      }
      await hiddenTabs.ensureVisible(page);
      if (ctx.args.flags.slowly && ctx.args.flags.paste) {
        throw new StepError("type takes --slowly or --paste, not both");
      }
      if (ctx.args.flags.slowly) await page.keyboard.type(text, { delay: 30 });
      else if (ctx.args.flags.paste || text.length > TYPE_KEYS_MAX_CHARS) {
        await page.keyboard.insertText(text);
      } else {
        await page.keyboard.type(text);
      }
      await fillLike(ctx, page, !!ctx.args.flags.submit);
    },
  },
  {
    name: "press",
    usage:
      "press <key> [--no-settle] [--wait-nav [<ms>]]   # Enter, Escape, ArrowDown, Control+a",
    help: "Presses a key or combination on the focused element: Enter, Tab, Escape, ArrowDown, Control+a, Meta+Shift+K. Observes briefly for navigation (--no-settle to skip, --wait-nav [ms] to extend).",
    flags: { "no-settle": false, "wait-nav": true },
    maxArgs: 1,
    async run(ctx) {
      const page = await ctx.page();
      const key = positional(ctx.args, 0, "<key>");
      await hiddenTabs.ensureVisible(page);
      await settled(ctx, page, () => page.keyboard.press(key));
    },
  },
  {
    name: "select",
    usage: 'select <target> "<value>"...   # by value or label',
    help: "Selects options of a <select> by value or label (several for a multiple select).",
    maxArgs: Infinity,
    async run(ctx) {
      const page = await ctx.page();
      const t = target(ctx.args);
      const values = ctx.args.positional.slice(1).map((token) => token.text);
      if (!values.length) throw new StepError('Missing "<value>"');
      const locator = await resolveOne(page, t);
      await settled(ctx, page, async () => {
        const selected = await locator.selectOption(values, {
          force: true,
          timeout: ACTION_TIMEOUT_MS,
        });
        if (!selected.length) {
          throw new StepError(`No option of ${t.source} matches`);
        }
      });
    },
  },
  {
    name: "check",
    usage: "check <target>",
    help: "Checks a checkbox, radio or switch (nothing if already checked).",
    maxArgs: 1,
    run: (ctx) => setChecked(ctx, true),
  },
  {
    name: "uncheck",
    usage: "uncheck <target>",
    help: "Unchecks a checkbox or switch (nothing if already unchecked).",
    maxArgs: 1,
    run: (ctx) => setChecked(ctx, false),
  },
  {
    name: "upload",
    usage: "upload <target> <path>...   # local files",
    help: "Sets files on a file input, or on the file chooser that clicking the target opens. Paths are on your machine: absolute, under ~, or relative to your MCP root (or working directory).",
    maxArgs: Infinity,
    echo: (args) =>
      `upload ${args.positional.map((token) => token.text).join(" ")}`,
    async run(ctx) {
      const page = await ctx.page();
      const t = target(ctx.args);
      const paths = ctx.args.positional.slice(1).map((token) => token.text);
      if (!paths.length) throw new StepError("Missing <path>");
      const files = [];
      for (const filePath of paths) {
        try {
          files.push(await ctx.io.readFile(filePath));
        } catch (error) {
          throw new StepError((error as Error).message);
        }
      }
      const locator = await resolveOne(page, t);
      const isFileInput = await locator.evaluate(
        (el) => el instanceof HTMLInputElement && el.type === "file",
        undefined,
        { timeout: ACTION_TIMEOUT_MS },
      );
      if (isFileInput) {
        await locator.setInputFiles(files, { timeout: ACTION_TIMEOUT_MS });
        return;
      }
      const chooser = page.waitForEvent("filechooser", {
        timeout: FIND_TIMEOUT_MS,
      });
      chooser.catch(() => {});
      await withPointer(locator, t.source, (point) => click(page, point));
      try {
        await (await chooser).setFiles(files);
      } catch {
        throw new StepError(
          `Clicking ${t.source} didn't open a file chooser. Target the <input type=file>`,
        );
      }
    },
  },
  {
    name: "dialog",
    usage:
      'dialog accept ["<text>"] | dialog dismiss   # a dialog ends the batch it opens in',
    help: 'Answers the open alert, confirm, prompt or beforeunload dialog. A dialog ends the batch it opens in. accept "<text>" fills a prompt.',
    maxArgs: 2,
    whileDialog: true,
    echo: (args) => {
      const action = args.positional[0]?.text;
      return action === "accept" || action === "dismiss"
        ? `dialog ${action}`
        : "dialog";
    },
    async run(ctx) {
      const tab = await ctx.tab();
      const action = positional(ctx.args, 0, "accept or dismiss");
      if (action !== "accept" && action !== "dismiss") {
        throw new StepError("dialog takes accept or dismiss");
      }
      const dialog = tab.dialog;
      if (!dialog) throw new StepError("No dialog is open");
      tab.dialog = null;
      await settled(ctx, tab.page, () =>
        action === "accept"
          ? dialog.accept(ctx.args.positional[1]?.text)
          : dialog.dismiss(),
      );
      await tab.finishAbandoned();
    },
  },
];
